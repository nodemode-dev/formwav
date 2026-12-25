//! v2.39.0, issue #34: a plug-in hosted live in a helper process (fwhost for CLAP instruments, VST3 and Audio Units;
//! fwlv2 for LV2), spoken to block by block over its standard input and output (the protocol is in HASHOUT_LOG.md,
//! #live-helper). An insert plays on a bus as a CLAP insert does in process; an instrument plays live notes. A helper
//! that fails or ends leaves an insert passing its signal and an instrument silent; it never takes the engine with it.

use std::io::{BufRead, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{Duration, Instant};

/// The longest block sent at once; a longer one is sent in pieces.
pub const MAX_BLOCK: usize = 4096;
/// The most events one block carries.
const MAX_EVENTS: usize = 1024;
/// v2.48.0: a message that is not a block has a frame count of CONTROL plus its code (live.rs, fwlv2.c).
pub const CONTROL: u32 = 0xFFFF_FF00;
pub const OPEN_EDITOR: u32 = 1;
pub const CLOSE_EDITOR: u32 = 2;
pub const EDITOR_STATUS: u32 = 3;
pub const STATE_NOW: u32 = 4;
/// The line a helper writes to its error output when the person closes the plug-in's editor (live.rs, fwlv2.c).
pub const EDITOR_CLOSED_LINE: &str = "formwav-editor-closed";
/// v2.48.0: how long the audio thread waits for a live helper's answer to a block; a later answer is read and dropped
/// before the next block, the block meanwhile passing dry (an instrument silent), so a helper held by its editor (a
/// modal dialog) never stalls the mix.
const REPLY_WAIT: Duration = Duration::from_millis(20);
/// v2.49.2: how long a render waits for a helper's answer to a block before the helper counts as stopped.
const RENDER_WAIT: Duration = Duration::from_secs(60);
/// How long a live helper may owe an answer before it counts as stopped; far longer while its editor is open.
const STALL_DEAD: Duration = Duration::from_secs(5);
const STALL_DEAD_EDITING: Duration = Duration::from_secs(600);
/// How long a control message waits for its answer; opening an editor may first show the plug-in's own dialog.
const CONTROL_WAIT: Duration = Duration::from_secs(10);
const OPEN_WAIT: Duration = Duration::from_secs(300);

/// The helper's process and its pipes, with the buffers a block needs made once; v2.48.0: behind a lock of their own,
/// so a control message talks to the helper without the mixer's lock and the audio thread never waits for it.
struct Io {
    child: Child,
    input: ChildStdin,
    output: ChildStdout,
    out: Vec<u8>,
    back: Vec<u8>,
    /// bytes of block answers the helper still owes (answered late), and since when
    owed: usize,
    since: Option<Instant>,
}

/// A helper as the mix holds it.
pub struct Helper {
    io: Arc<Mutex<Io>>,
    latency: usize,
    key: String,
    events: Vec<[u8; 8]>,
    dead: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    /// played live (a late answer is passed over), not in a render, which waits up to RENDER_WAIT for each
    live: bool,
}

/// v2.48.0: a helper's pipes as a control message takes them, outside the mixer's lock.
#[derive(Clone)]
pub struct HelperLink {
    io: Arc<Mutex<Io>>,
    dead: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

/// Whether the helper's output has bytes to read (or has ended) within `wait`.
fn readable(output: &ChildStdout, wait: Duration) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        #[repr(C)]
        struct PollFd {
            fd: i32,
            events: i16,
            revents: i16,
        }
        #[cfg(target_os = "linux")]
        type Nfds = std::ffi::c_ulong;
        #[cfg(not(target_os = "linux"))]
        type Nfds = std::ffi::c_uint;
        extern "C" {
            fn poll(fds: *mut PollFd, n: Nfds, timeout: i32) -> i32;
        }
        let mut p = PollFd { fd: output.as_raw_fd(), events: 1, revents: 0 };
        unsafe { poll(&mut p, 1, wait.as_millis().min(i32::MAX as u128) as i32) > 0 }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        extern "system" {
            fn PeekNamedPipe(pipe: *mut std::ffi::c_void, buf: *mut std::ffi::c_void, size: u32, read: *mut u32, avail: *mut u32, left: *mut u32) -> i32;
        }
        let until = Instant::now() + wait;
        loop {
            let mut avail = 0u32;
            let ok = unsafe { PeekNamedPipe(output.as_raw_handle() as *mut std::ffi::c_void, std::ptr::null_mut(), 0, std::ptr::null_mut(), &mut avail, std::ptr::null_mut()) };
            if ok == 0 || avail > 0 {
                return true;
            }
            if Instant::now() >= until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (output, wait);
        true
    }
}

impl Io {
    /// Reads into `buf` until it is full or `until` has passed (None: however long it takes); how much was read.
    fn read_by(&mut self, buf: &mut [u8], until: Option<Instant>) -> std::io::Result<usize> {
        let mut got = 0;
        while got < buf.len() {
            if let Some(t) = until {
                if !readable(&self.output, t.saturating_duration_since(Instant::now())) {
                    return Ok(got);
                }
            }
            match self.output.read(&mut buf[got..]) {
                Ok(0) => return Err(std::io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => got += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(got)
    }

    /// The late answers the helper owes read and dropped, waiting for them until `until` (at once: only what is there).
    fn settle(&mut self, until: Instant) -> std::io::Result<()> {
        let mut scratch = [0u8; 4096];
        while self.owed > 0 {
            let n = self.owed.min(scratch.len());
            let got = self.read_by(&mut scratch[..n], Some(until))?;
            self.owed -= got;
            if got < n {
                break;
            }
        }
        if self.owed == 0 {
            self.since = None;
        }
        Ok(())
    }

    /// One piece of a block through the helper, in place; live, an answer not there in time leaves it as it was and
    /// is owed, and while one is owed nothing is sent (the events wait for the next block).
    fn piece(&mut self, events: &mut Vec<[u8; 8]>, left: &mut [f32], right: &mut [f32], live: bool) -> std::io::Result<()> {
        let m = left.len();
        if live {
            self.settle(Instant::now())?;
            if self.owed > 0 {
                return Ok(());
            }
        }
        self.out.clear();
        self.out.extend_from_slice(&(m as u32).to_le_bytes());
        self.out.extend_from_slice(&(events.len() as u32).to_le_bytes());
        for e in events.drain(..) {
            self.out.extend_from_slice(&e);
        }
        for x in left.iter().chain(right.iter()) {
            self.out.extend_from_slice(&x.to_le_bytes());
        }
        self.input.write_all(&self.out)?;
        self.input.flush()?;
        let mut back = std::mem::take(&mut self.back);
        let got = self.read_by(&mut back[..m * 8], Some(Instant::now() + if live { REPLY_WAIT } else { RENDER_WAIT }));
        self.back = back;
        let got = got?;
        if got < m * 8 && !live {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        if got < m * 8 {
            self.owed = m * 8 - got;
            self.since = Some(Instant::now());
            return Ok(());
        }
        for i in 0..m {
            let b = &self.back;
            left[i] = f32::from_le_bytes([b[4 * i], b[4 * i + 1], b[4 * i + 2], b[4 * i + 3]]);
            let j = 4 * (m + i);
            right[i] = f32::from_le_bytes([b[j], b[j + 1], b[j + 2], b[j + 3]]);
        }
        Ok(())
    }

    /// A control message and its answer (a code and bytes), by `until`.
    fn ask(&mut self, code: u32, until: Instant) -> std::io::Result<(i32, Vec<u8>)> {
        let late = || std::io::Error::new(std::io::ErrorKind::TimedOut, "no answer in time");
        self.settle(until)?;
        if self.owed > 0 {
            return Err(late());
        }
        self.input.write_all(&(CONTROL + code).to_le_bytes())?;
        self.input.write_all(&0u32.to_le_bytes())?;
        self.input.flush()?;
        let mut head = [0u8; 8];
        if self.read_by(&mut head, Some(until))? < 8 {
            return Err(late());
        }
        let mut bytes = vec![0u8; u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize];
        if self.read_by(&mut bytes, Some(until))? < bytes.len() {
            return Err(late());
        }
        Ok((i32::from_le_bytes([head[0], head[1], head[2], head[3]]), bytes))
    }
}

impl Drop for Io {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl HelperLink {
    /// v2.48.0, issue #59: a control message between blocks (`CONTROL + code`: 1 open the plug-in's editor on this
    /// instance, 2 close it, 3 whether it is open, 4 the state as it is now) and the helper's answer, a code and bytes.
    /// It waits for the helper's own lock, never the mixer's; the audio thread passes the helper's blocks dry meanwhile.
    pub fn control(&self, code: u32) -> Result<(i32, Vec<u8>), String> {
        if self.dead.load(Ordering::SeqCst) {
            return Err("the plug-in's helper has stopped".into());
        }
        let mut io = self.io.lock().unwrap_or_else(|p| p.into_inner());
        if code == OPEN_EDITOR {
            self.closed.store(false, Ordering::SeqCst);
        }
        let until = Instant::now() + if code == OPEN_EDITOR { OPEN_WAIT } else { CONTROL_WAIT };
        match io.ask(code, until) {
            Ok(answer) => {
                if (code == OPEN_EDITOR && answer.0 < 1) || code == CLOSE_EDITOR {
                    self.closed.store(true, Ordering::SeqCst);
                }
                Ok(answer)
            }
            Err(e) => {
                self.dead.store(true, Ordering::SeqCst);
                self.closed.store(true, Ordering::SeqCst);
                Err(format!("the plug-in's helper stopped answering: {e}"))
            }
        }
    }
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
        // what the helper says later goes to the engine's log; v2.48.0: its line saying the person closed the
        // plug-in's editor sets `closed`, so asking whether the editor is open needs no message through the block pipe
        let closed = Arc::new(AtomicBool::new(true));
        let seen = closed.clone();
        std::thread::Builder::new()
            .name("formwav-helper-log".into())
            .spawn(move || {
                for line in std::io::BufReader::new(errors).lines().map_while(Result::ok) {
                    if line.trim() == EDITOR_CLOSED_LINE {
                        seen.store(true, Ordering::SeqCst);
                        continue;
                    }
                    eprintln!("formwav plug-in helper: {line}");
                }
                seen.store(true, Ordering::SeqCst);
            })
            .map_err(|e| e.to_string())?;
        let io = Io { child, input, output, out: Vec::with_capacity(8 + MAX_EVENTS * 8 + MAX_BLOCK * 8), back: vec![0u8; MAX_BLOCK * 8], owed: 0, since: None };
        Ok(Helper {
            io: Arc::new(Mutex::new(io)),
            latency: i32::from_le_bytes(head).max(0) as usize,
            key,
            events: Vec::with_capacity(MAX_EVENTS),
            dead: Arc::new(AtomicBool::new(false)),
            closed,
            live: false,
        })
    }

    /// v2.48.0: the helper as the native output plays it: a block it does not answer in time passes dry.
    pub fn live(mut self) -> Helper {
        self.live = true;
        self
    }

    /// v2.48.0: the helper's pipes for a control message sent outside the mixer's lock.
    pub fn link(&self) -> HelperLink {
        HelperLink { io: self.io.clone(), dead: self.dead.clone(), closed: self.closed.clone() }
    }

    /// v2.48.0: whether the editor opened on this helper has been closed (or never opened, or the helper ended).
    pub fn editor_closed(&self) -> bool {
        self.dead.load(Ordering::SeqCst) || self.closed.load(Ordering::SeqCst)
    }

    pub fn latency(&self) -> usize {
        self.latency
    }

    /// v2.48.0: whether the helper has stopped answering (it is then never kept for a new mix or keyboard plug-in).
    pub fn is_dead(&self) -> bool {
        self.dead.load(Ordering::SeqCst)
    }

    pub fn key(&self) -> &str {
        &self.key
    }

    /// v2.48.0: what the next mix will ask this helper by, once its plug-in's state was changed in its own editor.
    pub fn set_key(&mut self, key: String) {
        self.key = key;
    }

    /// An event for the next block, at its start: three MIDI bytes.
    pub fn event(&mut self, status: u8, d1: u8, d2: u8) {
        if self.events.len() < MAX_EVENTS {
            self.events.push([0, 0, 0, 0, status, d1 & 0x7F, d2 & 0x7F, 0]);
        }
    }

    /// The block through the helper, in place; false when the helper has failed (the block is then untouched). v2.48.0:
    /// live, the block is also left untouched (dry) while a control message holds the helper or an answer is late.
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) -> bool {
        if self.dead.load(Ordering::SeqCst) {
            return false;
        }
        let mut io = if self.live {
            match self.io.try_lock() {
                Ok(io) => io,
                Err(TryLockError::Poisoned(p)) => p.into_inner(),
                Err(TryLockError::WouldBlock) => return true,
            }
        } else {
            self.io.lock().unwrap_or_else(|p| p.into_inner())
        };
        let n = left.len().min(right.len());
        let mut at = 0;
        while at < n {
            let m = (n - at).min(MAX_BLOCK);
            if io.piece(&mut self.events, &mut left[at..at + m], &mut right[at..at + m], self.live).is_err() {
                self.dead.store(true, Ordering::SeqCst);
                eprintln!("formwav: the plug-in helper for {} stopped answering", self.key);
                return false;
            }
            at += m;
        }
        let limit = if self.closed.load(Ordering::SeqCst) { STALL_DEAD } else { STALL_DEAD_EDITING };
        if io.since.is_some_and(|t| t.elapsed() > limit) {
            self.dead.store(true, Ordering::SeqCst);
            eprintln!("formwav: the plug-in helper for {} has not answered for {} s", self.key, limit.as_secs());
            return false;
        }
        true
    }

    /// Asks the helper for the plug-in's state and lets it end; None when it gives none (or not within ten seconds).
    pub fn finish(self) -> Option<Vec<u8>> {
        if self.dead.load(Ordering::SeqCst) {
            return None;
        }
        let mut io = self.io.lock().unwrap_or_else(|p| p.into_inner());
        let until = Instant::now() + CONTROL_WAIT;
        io.settle(until).ok()?;
        if io.owed > 0 {
            return None;
        }
        io.input.write_all(&[0u8; 8]).ok()?;
        io.input.flush().ok()?;
        let mut len = [0u8; 4];
        if io.read_by(&mut len, Some(until)).ok()? < 4 {
            return None;
        }
        let mut state = vec![0u8; u32::from_le_bytes(len) as usize];
        if io.read_by(&mut state, Some(until)).ok()? < state.len() {
            return None;
        }
        (!state.is_empty()).then_some(state)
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

    fn failed(&self) -> bool {
        self.0.is_dead()
    }

    fn helper(&mut self) -> Option<&mut Helper> {
        Some(&mut self.0)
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

    /// v2.48.0: whether the helper has stopped answering.
    pub fn is_dead(&self) -> bool {
        self.helper.is_dead()
    }

    /// v2.48.0: the helper itself, for its editor's control messages.
    pub fn helper_mut(&mut self) -> &mut Helper {
        &mut self.helper
    }

    /// The plug-in's state as it ends (its sound, should it be kept).
    pub fn finish(self) -> Option<Vec<u8>> {
        self.helper.finish()
    }
}

/// An insert from a mix's plug-in entry: `helper:` and a JSON list of the program and its arguments (`{rate}` in
/// one replaced by the rate) for a helper, else a CLAP path hosted in process. v2.48.0: `live` for the native output
/// (a helper's late block passes dry), not for a render.
pub fn open_insert(path: &str, rate: f32, state: Option<&[u8]>, values: &[(u32, f64)], live: bool) -> Result<Box<dyn crate::fx::Insert>, String> {
    match path.strip_prefix("helper:") {
        Some(json) => {
            let argv = helper_argv(json, rate)?;
            let helper = Helper::spawn(&argv, crate::plugin::key(path, state, values))?;
            Ok(Box::new(HelperInsert(if live { helper.live() } else { helper })))
        }
        None => Ok(Box::new(crate::plugin::ClapInsert::open(path, rate, state, values)?)),
    }
}

/// The helper's command line from its JSON list, `{rate}` filled in.
pub fn helper_argv(json: &str, rate: f32) -> Result<Vec<String>, String> {
    let argv: Vec<String> = serde_json::from_str(json).map_err(|e| format!("not a helper command: {e}"))?;
    Ok(argv.into_iter().map(|a| a.replace("{rate}", &format!("{}", rate.round() as u32))).collect())
}
