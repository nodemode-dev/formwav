//! v2.39.0, issue #34: a plug-in hosted live in a helper process (fwhost for CLAP instruments, VST3 and Audio Units;
//! fwlv2 for LV2), spoken to block by block over its standard input and output (the protocol is in HASHOUT_LOG.md,
//! #live-helper). An insert plays on a bus as a CLAP insert does in process; an instrument plays live notes. A helper
//! that fails or ends leaves an insert passing its signal and an instrument silent; it never takes the engine with it.

use std::io::{BufRead, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

/// The longest block sent at once; a longer one is sent in pieces.
pub const MAX_BLOCK: usize = 4096;
/// The most events one block carries.
const MAX_EVENTS: usize = 1024;

/// The helper's process and its pipes, with the buffers a block needs made once.
pub struct Helper {
    child: Child,
    input: ChildStdin,
    output: ChildStdout,
    latency: usize,
    key: String,
    out: Vec<u8>,
    back: Vec<u8>,
    events: Vec<[u8; 8]>,
    dead: bool,
}

impl Helper {
    /// Starts `argv` (the program, then its arguments) and reads the latency it reports.
    pub fn spawn(argv: &[String], key: String) -> Result<Helper, String> {
        let (program, args) = argv.split_first().ok_or("no helper program")?;
        let mut child = Command::new(program).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("could not start {program}: {e}"))?;
        let input = child.stdin.take().ok_or("no helper input")?;
        let mut output = child.stdout.take().ok_or("no helper output")?;
        let mut errors = child.stderr.take().ok_or("no helper errors")?;
        let mut head = [0u8; 4];
        if output.read_exact(&mut head).is_err() || i32::from_le_bytes(head) < 0 {
            let mut why = String::new();
            let _ = errors.read_to_string(&mut why);
            let _ = child.kill();
            let _ = child.wait();
            let why = why.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("the plug-in would not start").trim().to_string();
            return Err(why);
        }
        // what the helper says later goes to the engine's log
        std::thread::Builder::new()
            .name("formwav-helper-log".into())
            .spawn(move || {
                for line in std::io::BufReader::new(errors).lines().map_while(Result::ok) {
                    eprintln!("formwav plug-in helper: {line}");
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Helper {
            child,
            input,
            output,
            latency: i32::from_le_bytes(head).max(0) as usize,
            key,
            out: Vec::with_capacity(8 + MAX_EVENTS * 8 + MAX_BLOCK * 8),
            back: vec![0u8; MAX_BLOCK * 8],
            events: Vec::with_capacity(MAX_EVENTS),
            dead: false,
        })
    }

    pub fn latency(&self) -> usize {
        self.latency
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    /// An event for the next block, at its start: three MIDI bytes.
    pub fn event(&mut self, status: u8, d1: u8, d2: u8) {
        if self.events.len() < MAX_EVENTS {
            self.events.push([0, 0, 0, 0, status, d1 & 0x7F, d2 & 0x7F, 0]);
        }
    }

    /// The block through the helper, in place; false when the helper has failed (the block is then untouched).
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) -> bool {
        let n = left.len().min(right.len());
        let mut at = 0;
        while at < n && !self.dead {
            let m = (n - at).min(MAX_BLOCK);
            if self.piece(&mut left[at..at + m], &mut right[at..at + m]).is_err() {
                self.dead = true;
                eprintln!("formwav: the plug-in helper for {} stopped answering", self.key);
            }
            at += m;
        }
        !self.dead
    }

    fn piece(&mut self, left: &mut [f32], right: &mut [f32]) -> std::io::Result<()> {
        let m = left.len();
        self.out.clear();
        self.out.extend_from_slice(&(m as u32).to_le_bytes());
        self.out.extend_from_slice(&(self.events.len() as u32).to_le_bytes());
        for e in self.events.drain(..) {
            self.out.extend_from_slice(&e);
        }
        for x in left.iter().chain(right.iter()) {
            self.out.extend_from_slice(&x.to_le_bytes());
        }
        self.input.write_all(&self.out)?;
        self.input.flush()?;
        self.output.read_exact(&mut self.back[..m * 8])?;
        for i in 0..m {
            let b = &self.back;
            left[i] = f32::from_le_bytes([b[4 * i], b[4 * i + 1], b[4 * i + 2], b[4 * i + 3]]);
            let j = 4 * (m + i);
            right[i] = f32::from_le_bytes([b[j], b[j + 1], b[j + 2], b[j + 3]]);
        }
        Ok(())
    }

    /// Asks the helper for the plug-in's state and lets it end; None when it gives none.
    pub fn finish(mut self) -> Option<Vec<u8>> {
        if self.dead {
            return None;
        }
        self.input.write_all(&[0u8; 8]).ok()?;
        self.input.flush().ok()?;
        let mut len = [0u8; 4];
        self.output.read_exact(&mut len).ok()?;
        let mut state = vec![0u8; u32::from_le_bytes(len) as usize];
        self.output.read_exact(&mut state).ok()?;
        (!state.is_empty()).then_some(state)
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl std::fmt::Debug for Helper {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Helper({})", self.key)
    }
}

/// A helper as a bus insert: its signal passes through when the helper has failed.
pub struct HelperInsert(pub Helper);

impl crate::fx::Insert for HelperInsert {
    fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        self.0.process(left, right);
    }

    fn latency(&self) -> usize {
        self.0.latency()
    }

    /// A seek: the helper is not told, so a plug-in's tails run on (they are quiet by the time a seek is heard).
    fn reset(&mut self) {}

    fn key(&self) -> &str {
        self.0.key()
    }
}

/// A helper as the live instrument: notes, bend and the mod wheel go to it as MIDI; its stereo output is added in.
#[derive(Debug)]
pub struct HelperInstrument {
    helper: Helper,
    left: Vec<f32>,
    right: Vec<f32>,
    held: [bool; 128],
}

impl HelperInstrument {
    pub fn new(helper: Helper) -> HelperInstrument {
        HelperInstrument { helper, left: vec![0f32; MAX_BLOCK], right: vec![0f32; MAX_BLOCK], held: [false; 128] }
    }

    pub fn note_on(&mut self, pitch: u8, velocity: u8) {
        let pitch = pitch.min(127);
        if velocity == 0 {
            return self.note_off(pitch);
        }
        self.held[pitch as usize] = true;
        self.helper.event(0x90, pitch, velocity);
    }

    pub fn note_off(&mut self, pitch: u8) {
        let pitch = pitch.min(127);
        self.held[pitch as usize] = false;
        self.helper.event(0x80, pitch, 0);
    }

    pub fn all_off(&mut self) {
        self.held = [false; 128];
        self.helper.event(0xB0, 123, 0);
    }

    /// The bend in semitones, over MIDI's default range of two either way.
    pub fn set_bend(&mut self, semitones: f32) {
        let v = ((semitones.clamp(-2.0, 2.0) / 2.0 * 8192.0).round() as i32 + 8192).clamp(0, 16383);
        self.helper.event(0xE0, (v & 0x7F) as u8, (v >> 7) as u8);
    }

    pub fn set_modulation(&mut self, depth: f32) {
        self.helper.event(0xB0, 1, (depth.clamp(0.0, 1.0) * 127.0).round() as u8);
    }

    /// Keys held; a plug-in's tails are not known here, so the player keeps running it while it is the instrument.
    pub fn sounding(&self) -> usize {
        self.held.iter().filter(|h| **h).count()
    }

    /// Adds the instrument's output into `left` and `right`.
    pub fn render_add(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(right.len());
        let mut at = 0;
        while at < n {
            let m = (n - at).min(MAX_BLOCK);
            self.left[..m].fill(0.0);
            self.right[..m].fill(0.0);
            let (l, r) = (&mut self.left[..m], &mut self.right[..m]);
            if !self.helper.process(l, r) {
                return;
            }
            for i in 0..m {
                left[at + i] += self.left[i];
                right[at + i] += self.right[i];
            }
            at += m;
        }
    }

    /// v2.42.0: what the helper was started for (the plug-in and its state), so a note source can keep it.
    pub fn key(&self) -> &str {
        self.helper.key()
    }

    /// The plug-in's state as it ends (its sound, should it be kept).
    pub fn finish(self) -> Option<Vec<u8>> {
        self.helper.finish()
    }
}

/// An insert from a mix's plug-in entry: `helper:` and a JSON list of the program and its arguments (`{rate}` in
/// one replaced by the rate) for a helper, else a CLAP path hosted in process.
pub fn open_insert(path: &str, rate: f32, state: Option<&[u8]>, values: &[(u32, f64)]) -> Result<Box<dyn crate::fx::Insert>, String> {
    match path.strip_prefix("helper:") {
        Some(json) => {
            let argv = helper_argv(json, rate)?;
            Ok(Box::new(HelperInsert(Helper::spawn(&argv, crate::plugin::key(path, state, values))?)))
        }
        None => Ok(Box::new(crate::plugin::ClapInsert::open(path, rate, state, values)?)),
    }
}

/// The helper's command line from its JSON list, `{rate}` filled in.
pub fn helper_argv(json: &str, rate: f32) -> Result<Vec<String>, String> {
    let argv: Vec<String> = serde_json::from_str(json).map_err(|e| format!("not a helper command: {e}"))?;
    Ok(argv.into_iter().map(|a| a.replace("{rate}", &format!("{}", rate.round() as u32))).collect())
}
