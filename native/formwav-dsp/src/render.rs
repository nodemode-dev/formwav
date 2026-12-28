use std::collections::HashMap;

use crate::wav::AudioBuffer;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlayClip {
    pub source: u32,
    pub start: u64,
    pub source_in: u64,
    pub length: u64,
    pub gain: f32,
    pub pan: f32,
    pub fade_in: u64,
    pub fade_out: u64,
    pub fade_shape: u8,
    pub bus: u32,
    /// 1-based track number for per-track metering; 0 means the clip is not metered.
    pub track: u32,
    /// 1-based index of a volume envelope (linear gain applied on top of `gain`); 0 for none.
    pub gain_env: u32,
    /// 1-based index of a pan envelope (replacing `pan`); 0 for none.
    pub pan_env: u32,
}

/// v2.41.0: what plays a note clip's notes in the core: the built-in synth's patch, or one of the built-in instruments
/// with its values in the core's order (a sampler, a plug-in or an external device is still rendered to media).
#[derive(Debug, Clone)]
pub enum NoteInstrument {
    Synth(crate::synth::Patch),
    Other(crate::instruments::Kind, Vec<f32>),
    /// v2.42.0: a plug-in instrument in its helper, made off the audio thread and handed to the source (native output)
    Plugin,
}

impl NoteInstrument {
    /// Kind 0 the built-in synth, `values` wave (0 sine, 1 triangle, 2 saw, 3 square), attack, decay, sustain, release,
    /// gain, cutoff, resonance; kinds 1 to 4 the built-in instruments with their values in the core's order.
    pub fn from_code(kind: u32, values: &[f32]) -> Option<NoteInstrument> {
        if kind == 0 {
            let at = |i: usize, d: f32| values.get(i).copied().filter(|x| x.is_finite()).unwrap_or(d);
            let wave = match at(0, 1.0) as u32 {
                0 => crate::synth::Wave::Sine,
                2 => crate::synth::Wave::Saw,
                3 => crate::synth::Wave::Square,
                _ => crate::synth::Wave::Triangle,
            };
            return Some(NoteInstrument::Synth(crate::synth::Patch { wave, attack: at(1, 0.01), decay: at(2, 0.1), sustain: at(3, 0.8), release: at(4, 0.2), gain: at(5, 0.25), cutoff: at(6, 0.0), resonance: at(7, 0.707) }));
        }
        crate::instruments::Kind::from_code(kind).map(|k| NoteInstrument::Other(k, values.to_vec()))
    }

    fn make(&self, rate: u32) -> crate::instruments::Live {
        match self {
            NoteInstrument::Synth(patch) => crate::instruments::Live::Synth(crate::synth::Synth::new(*patch, rate)),
            NoteInstrument::Other(kind, values) => crate::instruments::Live::Other(crate::instruments::Instrument::new(*kind, values, rate)),
            NoteInstrument::Plugin => crate::instruments::Live::Synth(crate::synth::Synth::new(crate::synth::Patch { gain: 0.0, ..crate::synth::Patch::default() }, rate)),
        }
    }

    /// The channels its source holds: a plug-in's stereo, the others' one.
    fn channels(&self) -> usize {
        if matches!(self, NoteInstrument::Plugin) {
            2
        } else {
            1
        }
    }
}

/// v2.41.0: a note clip as MIDI: its notes (source frames, sorted by their start) played by its instrument as the
/// clips reading it play, into a windowed source of one channel that the mix reads like any other. A read that does not
/// carry on from what was played (a seek, a loop's wrap past what the window holds, the first block) starts the
/// instrument afresh there, the notes already held at that frame begun anew.
pub struct NoteSource {
    instrument: NoteInstrument,
    live: Option<crate::instruments::Live>,
    notes: Vec<(u64, u64, u8, u8)>,
    sorted: bool,
    /// The source frame played up to, the next note to start, and the notes held with the frame each ends at
    rendered_to: u64,
    next: usize,
    held: Vec<(u64, u8)>,
    /// The frames the window holds, and where the run of frames played without a break began: a read before either
    /// starts again
    window: u64,
    run_from: u64,
    /// v2.42.0: the notes changed, so the next read starts afresh (a plug-in's helper kept, its notes ended)
    restart: bool,
}

impl std::fmt::Debug for NoteSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NoteSource").field("instrument", &self.instrument).field("notes", &self.notes.len()).field("rendered_to", &self.rendered_to).finish()
    }
}

/// v2.41.0: how many frames a note source's window holds, and how far past a block's end it is played (the clip
/// chains' and the buses' read-ahead stays within it).
pub const NOTE_WINDOW: usize = 1 << 16;
const NOTE_AHEAD: u64 = 8192;

impl NoteSource {
    /// The frames from `a` to `b` played, or None when they are already in the window: (where they start, the samples).
    fn advance(&mut self, a: u64, b: u64, rate: u32) -> Option<(u64, Vec<f32>)> {
        if !self.sorted {
            self.notes.sort_by_key(|n| (n.0, n.1));
            self.sorted = true;
            self.restart = true;
        }
        let lo = self.rendered_to.saturating_sub(self.window).max(self.run_from);
        let fresh = self.restart || self.live.is_none() || a > self.rendered_to || a < lo;
        if !fresh && b <= self.rendered_to {
            return None;
        }
        if fresh {
            self.restart = false;
            let mut live = match self.live.take() {
                Some(mut kept) if kept.always_runs() => {
                    kept.all_off();
                    kept
                }
                _ => self.instrument.make(rate),
            };
            self.next = self.notes.partition_point(|n| n.0 < a);
            self.held.clear();
            for &(on, off, pitch, velocity) in &self.notes[..self.next] {
                if on < a && off > a {
                    live.note_on(pitch, velocity.max(1));
                    self.held.push((off, pitch));
                }
            }
            self.live = Some(live);
            self.rendered_to = a;
            self.run_from = a;
        }
        let start = self.rendered_to;
        let stereo = self.instrument.channels() == 2;
        let mut out = vec![0.0f32; (b - start) as usize];
        let mut right = if stereo { vec![0.0f32; (b - start) as usize] } else { Vec::new() };
        let mut scratch = Vec::new();
        let Some(live) = self.live.as_mut() else { return None };
        let mut t = start;
        loop {
            self.held.retain(|&(off, pitch)| {
                if off <= t {
                    live.note_on(pitch, 0);
                    false
                } else {
                    true
                }
            });
            while let Some(&(on, off, pitch, velocity)) = self.notes.get(self.next) {
                if on > t {
                    break;
                }
                if off > t {
                    live.note_on(pitch, velocity.max(1));
                    self.held.push((off, pitch));
                }
                self.next += 1;
            }
            if t >= b {
                break;
            }
            let mut e = b;
            if let Some(&(on, ..)) = self.notes.get(self.next) {
                e = e.min(on);
            }
            for &(off, _) in &self.held {
                e = e.min(off);
            }
            let e = e.max(t + 1).min(b);
            let span = (t - start) as usize..(e - start) as usize;
            if stereo {
                live.render_stereo(&mut out[span.clone()], &mut right[span], &mut scratch);
            } else {
                live.render(&mut out[span]);
            }
            t = e;
        }
        self.rendered_to = b;
        if stereo {
            return Some((start, out.iter().zip(&right).flat_map(|(l, r)| [*l, *r]).collect()));
        }
        Some((start, out))
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bus {
    pub id: u32,
    pub gain: f32,
    pub pan: f32,
}

pub const FADE_LINEAR: u8 = 0;
pub const FADE_EQUAL_POWER: u8 = 1;
pub const FADE_S_CURVE: u8 = 2;
pub const FADE_EXPONENTIAL: u8 = 3;
pub const FADE_LOGARITHMIC: u8 = 4;

/// Gain of a fade at position `x` (0 at the silent end, 1 at full level).
/// Shape codes: 0 linear, 1 equal-power (sine), 2 S-curve (raised cosine), 3 exponential (square), 4 logarithmic
/// (log10 of 1 + 9x, rising fast and levelling off); unknown codes are linear.
pub fn fade_curve(x: f32, shape: u8) -> f32 {
    let x = x.clamp(0.0, 1.0);
    match shape {
        FADE_EQUAL_POWER => (x * std::f32::consts::FRAC_PI_2).sin(),
        FADE_S_CURVE => 0.5 - 0.5 * (x * std::f32::consts::PI).cos(),
        FADE_EXPONENTIAL => x * x,
        FADE_LOGARITHMIC => (1.0 + 9.0 * x).log10(),
        _ => x,
    }
}

/// A clip's fade code as the shapes of its fade-in and fade-out: below 16 one shape for both edges; above, the fade-in's
/// in the low four bits and the fade-out's plus one in the high four.
pub fn fade_shapes(code: u8) -> (u8, u8) {
    let fade_in = code & 15;
    let fade_out = code >> 4;
    (fade_in, if fade_out == 0 { fade_in } else { fade_out - 1 })
}

/// Automation: points (time in samples, value) in time order, linearly interpolated, the first and last
/// values held before and after them. Volume envelopes hold linear gain (converted from dB once, on load).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Envelope {
    points: Vec<(u64, f32)>,
}

impl Envelope {
    pub fn value_at(&self, t: u64) -> f32 {
        let p = &self.points;
        let Some(&(_, last)) = p.last() else { return 1.0 };
        let i = p.partition_point(|&(time, _)| time <= t);
        if i == 0 {
            return p[0].1;
        }
        if i == p.len() {
            return last;
        }
        let (t0, v0) = p[i - 1];
        let (t1, v1) = p[i];
        if t1 == t0 {
            return v1;
        }
        let x = (t - t0) as f64 / (t1 - t0) as f64;
        (f64::from(v0) + (f64::from(v1) - f64::from(v0)) * x) as f32
    }
}

pub fn pan_gains(pan: f32) -> (f32, f32) {
    let p = pan.clamp(-1.0, 1.0);
    let far = |amount: f32| if amount >= 1.0 { 0.0 } else { (amount * std::f32::consts::FRAC_PI_2).cos() };
    let left = if p > 0.0 { far(p) } else { 1.0 };
    let right = if p < 0.0 { far(-p) } else { 1.0 };
    (left, right)
}

/// A mono source's pan by law: 1 constant power (cosine and sine, -3 dB at the centre), 2 the geometric mean of
/// constant power and linear (-4.5 dB), 3 linear (-6 dB).
pub fn law_gains(pan: f32, law: u8) -> (f32, f32) {
    let p = (pan.clamp(-1.0, 1.0) + 1.0) * 0.5;
    let (c, s) = ((p * std::f32::consts::FRAC_PI_2).cos(), (p * std::f32::consts::FRAC_PI_2).sin());
    match law {
        1 => (c, s),
        2 => ((c * (1.0 - p)).sqrt(), (s * p).sqrt()),
        _ => (1.0 - p, p),
    }
}

fn lfe_pair(rate: f32) -> [crate::fx::Biquad; 2] {
    let low = |q: f32| crate::fx::Biquad::design(crate::fx::LOWPASS, 120.0, 0.0, q, rate).unwrap_or(crate::fx::Biquad::bandpass(120.0, q, rate));
    [low(0.5412), low(1.3066)]
}

/// The samples a chain delays its signal by: its stages' latencies summed (RX-16).
pub fn chain_latency(chain: &[crate::fx::Stage]) -> usize {
    chain.iter().map(|s| s.latency()).sum()
}

/// S17: how far bus `k` reads its clips ahead: its own chain's latency, each bus's it plays into on the way to the
/// master, and the master chain's (`lm`), so the bus's sound reaches the master's output on time. Routes never loop
/// (set_bus_out refuses one), and the walk is bounded besides.
fn bus_ahead(bus_fx: &[Vec<crate::fx::Stage>], outs: &[Option<usize>], k: usize, lm: usize) -> usize {
    let mut ahead = lm;
    let mut at = Some(k);
    let mut hops = 0;
    while let Some(j) = at {
        ahead += bus_fx.get(j).map_or(0, |c| chain_latency(c));
        hops += 1;
        at = if hops > bus_fx.len() { None } else { outs.get(j).copied().flatten() };
    }
    ahead
}

/// A bus chain's stages over a block, each stage named in `keys` listening to its key bus's signal (`key_sig`, from
/// sample `from` of the bus's block) and one whose key is silence listening to nothing.
fn run_stages(chain: &mut [crate::fx::Stage], keys: &[(usize, Option<usize>)], key_sig: &[[Vec<f32>; 2]], left: &mut [f32], right: &mut [f32], from: usize) {
    let n = left.len().min(right.len());
    for (si, s) in chain.iter_mut().enumerate() {
        match keys.iter().find(|x| x.0 == si) {
            None => s.process_block(left, right),
            Some(&(_, Some(j))) if key_sig.get(j).is_some_and(|k| k[0].len() >= from + n && k[1].len() >= from + n) => {
                let [kl, kr] = &key_sig[j];
                s.process_block_keyed(left, right, &kl[from..from + n], &kr[from..from + n]);
            }
            Some(_) => s.process_block_keyed(left, right, &[], &[]),
        }
    }
}

/// The buses in an order where each comes after every bus in `before[k]`: of those ready, the deepest (longest way to
/// the master) first, then the first added, so without sidechains it is the plain deepest-first order. None for a loop.
fn run_order(before: &[Vec<usize>], depths: &[usize]) -> Option<Vec<usize>> {
    let n = before.len();
    let mut done = vec![false; n];
    let mut run = Vec::with_capacity(n);
    while run.len() < n {
        let next = (0..n).filter(|&k| !done[k] && before[k].iter().all(|&j| done[j])).max_by_key(|&k| (depths.get(k).copied().unwrap_or(0), std::cmp::Reverse(k)))?;
        done[next] = true;
        run.push(next);
    }
    Some(run)
}

#[derive(Debug, Default)]
pub struct Player {
    sources: HashMap<u32, AudioBuffer>,
    clips: Vec<PlayClip>,
    order: Vec<usize>,
    order_dirty: bool,
    position: u64,
    peak_left: f32,
    peak_right: f32,
    /// The master's sums of left times right, left squared and right squared since the last take_correlation
    /// (AA-02's running phase meter).
    corr: (f64, f64, f64),
    loop_range: Option<(u64, u64)>,
    buses: Vec<Bus>,
    scratch_left: Vec<f32>,
    scratch_right: Vec<f32>,
    track_peaks: Vec<(f32, f32)>,
    meter_left: Vec<f32>,
    meter_right: Vec<f32>,
    loudness: Option<crate::loudness::LiveLoudness>,
    envelopes: Vec<Envelope>,
    master_gain: Option<f32>,
    /// The master's volume automation (an envelope id, 0 for none), applied after the master chain.
    master_env: u32,
    bus_peaks: Vec<(f32, f32)>,
    /// S10: each bus's output (bus index to the index of the bus it plays into), absent for the master.
    bus_outs: Vec<Option<usize>>,
    /// The order the buses run in (indices into `buses`), each before every bus it plays into.
    bus_run: Vec<usize>,
    /// What earlier buses played into each bus this block.
    bus_in: Vec<[Vec<f32>; 2]>,
    /// Sidechains as set: (bus id, stage in its chain, key bus id); a key of 0, or one no bus has, is silence.
    stage_keys: Vec<(u32, usize, u32)>,
    /// The sidechains resolved, per bus index: (stage, the key bus's index); a key that would close a loop is silence.
    bus_keys: Vec<Vec<(usize, Option<usize>)>>,
    /// Each key bus's signal this block, after its chain and before its gain and pan.
    key_sig: Vec<[Vec<f32>; 2]>,
    /// The sidechains or the buses changed since the run order was worked out.
    keys_dirty: bool,
    /// The session's sample rate, for designing filters (48 kHz when unset).
    rate: f32,
    /// Each clip's track effect chain, parallel to `clips`: one copy advanced by the audio mix, one by the meter
    /// pass, since `meter_tracks` mixes every clip again and a shared state would advance twice a block.
    clip_fx: Vec<Vec<crate::fx::Stage>>,
    meter_fx: Vec<Vec<crate::fx::Stage>>,
    /// Each clip stage's design (kind, frequency, gain dB, Q), parallel to `clip_fx`, for automation to redesign it.
    clip_fx_spec: Vec<Vec<(u8, f32, f32, f32)>>,
    /// Effect parameter automation (PT-19), per clip: (stage, envelope ids for frequency, gain and Q; 0 is none).
    clip_fx_auto: Vec<Vec<(usize, [u32; 3])>>,
    /// The master chain, run on the summed mix before the master gain, meters and loudness.
    master_fx: Vec<crate::fx::Stage>,
    /// Each bus's chain, parallel to `buses`, run on the bus's sum before its gain and pan: a track holding a
    /// nonlinear stage (a compressor) plays through a bus of its own so its whole chain sees the track's sum.
    bus_fx: Vec<Vec<crate::fx::Stage>>,
    /// Each bus stage's design and its filter automation, parallel to `bus_fx`, as `clip_fx_spec` and `clip_fx_auto`.
    bus_fx_spec: Vec<Vec<(u8, f32, f32, f32)>>,
    bus_fx_auto: Vec<Vec<(usize, [u32; 3])>>,
    /// v2.42.0: the rack being built on the last bus's chain (between RACK and RACK_END); its stages go into its chains.
    rack: Option<Box<crate::fx::Rack>>,
    /// The law for a mono source's pan: 0 the balance every session had, 1 to 3 the -3, -4.5 and -6 dB laws.
    pan_law: u8,
    /// RX-16, S17: whether every chain has heard the samples its read-ahead skips (cleared on a seek, a loop's wrap and
    /// a changed chain): the next block first plays the whole mix over the span before it into the pre-roll scratch,
    /// kept between calls, and clip chains that delay prime themselves from where they start.
    primed: bool,
    prime_scratch: [Vec<f32>; 2],
    /// PT-38, AA-11: the 5.1 render's groups, clips sharing a placement (a track) mixed together and then spread by
    /// their speaker gains in SMPTE order (L R C LFE Ls Rs), each with its LFE send's fourth-order 120 Hz low-pass.
    surround_groups: Vec<(Vec<usize>, [f32; crate::layout::MAX_CH], [crate::fx::Biquad; 2])>,
    /// Clips with no placement play their stereo image on L and R in the 5.1 render.
    surround_unplaced: Vec<usize>,
    /// The master chain's copies for each pair of channels after L and R (the chain itself serves L and R).
    master_fx_51: Vec<Vec<crate::fx::Stage>>,
    peaks_51: [f32; crate::layout::MAX_CH],
    /// S16: each bus's place in the surround layout, parallel to `buses` (a placed track on a bus of its own, its
    /// chain hearing the track's sum), and its LFE send's low-pass pair.
    bus_places: Vec<Option<[f32; crate::layout::MAX_CH]>>,
    bus_lfe: Vec<[crate::fx::Biquad; 2]>,
    /// When set, render runs the six-channel bus and folds it to stereo (ITU Lo/Ro), so playback, the bounce and the
    /// stereo export hear the 5.1 mix exactly and the six peaks are kept for the 5.1 meters.
    fold_51: bool,
    /// The fold's channel scratch, kept between calls so a warm player renders without allocating.
    scratch_51: Vec<Vec<f32>>,
    /// AP-05: sources held as a window rather than whole (a file larger than memory): by source id, its true length,
    /// the window's length, and the contiguous range of frames it holds now.
    windows: HashMap<u32, SourceWindow>,
    pages: HashMap<u32, SourcePages>,
    /// AU-37: the instrument played live (a MIDI input, the on-screen keys), made on its first note.
    live: Option<crate::instruments::Live>,
    /// v2.39.0: the live sampler's zones while they arrive, one message each
    live_zones: Vec<crate::multisample::Zone>,
    /// Its block's scratch, kept between calls so a warm player renders without allocating.
    live_scratch: Vec<f32>,
    /// P1: the live pitch bend (semitones) and mod wheel (0 to 1), kept across a change of live instrument.
    live_bend: f32,
    live_modulation: f32,
    /// v2.41.0: note clips played as MIDI, by the source id their clips read
    note_sources: HashMap<u32, NoteSource>,
    /// PT-42: the bus's format: SURROUND_51, or SURROUND_FOA (first-order ambisonics in the first four slots, AmbiX:
    /// W Y Z X in ACN order with SN3D gains; no LFE low-pass, unplaced clips encoded at the front, folded for
    /// listening through two virtual cardioids facing left and right).
    surround_format: u8,
}

/// The six-channel bus's formats.
pub const SURROUND_51: u8 = 0;
pub const SURROUND_FOA: u8 = 1;

impl Player {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn load_source(&mut self, id: u32, buf: AudioBuffer) {
        self.sources.insert(id, buf);
    }

    /// A source of `frames` silent frames, filled later by `write_source` while it can already play.
    pub fn alloc_source(&mut self, id: u32, sample_rate: u32, channels: usize, frames: usize) {
        self.windows.remove(&id);
        self.pages.remove(&id);
        self.sources.insert(id, AudioBuffer { sample_rate, channels: vec![vec![0.0; frames]; channels.max(1)] });
    }

    /// A source `frames` long of which `slots` pages of `page` frames are held at once, any pages in any order: a page
    /// written takes a free slot, `release_page` gives one back, and a page not held plays silence.
    pub fn alloc_source_pages(&mut self, id: u32, sample_rate: u32, channels: usize, frames: usize, page: usize, slots: usize) {
        if page == 0 || page * slots >= frames {
            return self.alloc_source(id, sample_rate, channels, frames);
        }
        self.sources.insert(id, AudioBuffer { sample_rate, channels: vec![vec![0.0; page * slots]; channels.max(1)] });
        self.windows.insert(id, SourceWindow { total: frames, len: page * slots, lo: 0, hi: 0 });
        self.pages.insert(id, SourcePages { page, slot: vec![None; frames.div_ceil(page)], free: (0..slots).collect() });
    }

    pub fn release_page(&mut self, id: u32, offset: usize) {
        let Some(p) = self.pages.get_mut(&id) else { return };
        if let Some(slot) = p.slot.get_mut(offset / p.page).and_then(Option::take) {
            p.free.push(slot);
        }
    }

    fn write_page(&mut self, id: u32, offset: usize, interleaved: &[f32]) -> usize {
        let (Some(p), Some(buf), Some(w)) = (self.pages.get_mut(&id), self.sources.get_mut(&id), self.windows.get(&id)) else { return 0 };
        let channels = buf.channels.len();
        if offset >= w.total || offset % p.page != 0 {
            return 0;
        }
        let at = &mut p.slot[offset / p.page];
        let Some(slot) = at.or_else(|| p.free.pop()) else { return 0 };
        *at = Some(slot);
        let n = (interleaved.len() / channels).min(w.total - offset).min(p.page);
        for (c, channel) in buf.channels.iter_mut().enumerate() {
            for (i, v) in channel[slot * p.page..][..n].iter_mut().enumerate() {
                *v = interleaved[i * channels + c];
            }
        }
        n
    }

    /// AP-05: a source `frames` long held as a window of `window` frames (a ring): only the range written most recently,
    /// up to the window's length, plays; everywhere else is silence until it is written. A window as long as the source
    /// or longer is a whole source.
    pub fn alloc_source_window(&mut self, id: u32, sample_rate: u32, channels: usize, frames: usize, window: usize) {
        if window == 0 || window >= frames {
            return self.alloc_source(id, sample_rate, channels, frames);
        }
        self.sources.insert(id, AudioBuffer { sample_rate, channels: vec![vec![0.0; window]; channels.max(1)] });
        self.windows.insert(id, SourceWindow { total: frames, len: window, lo: 0, hi: 0 });
    }

    /// Interleaved frames written into a source from `offset`, clipped to its length; returns the frames written. A
    /// windowed source takes them into its ring: a write carrying on from the range it holds extends it (the oldest
    /// frames giving way), any other (a seek) starts a fresh range there.
    pub fn write_source(&mut self, id: u32, offset: usize, interleaved: &[f32]) -> usize {
        if self.pages.contains_key(&id) {
            return self.write_page(id, offset, interleaved);
        }
        if let Some(w) = self.windows.get_mut(&id) {
            let Some(buf) = self.sources.get_mut(&id) else { return 0 };
            let channels = buf.channels.len();
            if channels == 0 || offset >= w.total {
                return 0;
            }
            let n = (interleaved.len() / channels).min(w.total - offset);
            if offset != w.hi {
                w.lo = offset;
                w.hi = offset;
            }
            for (c, channel) in buf.channels.iter_mut().enumerate() {
                for i in 0..n {
                    channel[(offset + i) % w.len] = interleaved[i * channels + c];
                }
            }
            w.hi = offset + n;
            w.lo = w.lo.max(w.hi.saturating_sub(w.len));
            return n;
        }
        let Some(buf) = self.sources.get_mut(&id) else { return 0 };
        let channels = buf.channels.len();
        let frames = buf.frames();
        if channels == 0 || offset >= frames {
            return 0;
        }
        let n = (interleaved.len() / channels).min(frames - offset);
        for (c, channel) in buf.channels.iter_mut().enumerate() {
            for i in 0..n {
                channel[offset + i] = interleaved[i * channels + c];
            }
        }
        n
    }

    pub fn clear_clips(&mut self) {
        self.clips.clear();
        self.clip_fx.clear();
        self.meter_fx.clear();
        self.clip_fx_spec.clear();
        self.clip_fx_auto.clear();
        self.order_dirty = true;
        self.primed = false;
    }

    pub fn add_clip(&mut self, clip: PlayClip) {
        self.clips.push(clip);
        self.clip_fx.push(Vec::new());
        self.meter_fx.push(Vec::new());
        self.clip_fx_spec.push(Vec::new());
        self.clip_fx_auto.push(Vec::new());
        self.order_dirty = true;
    }

    /// Automates one parameter (0 frequency, 1 gain dB, 2 Q) of stage `stage` of the most recently added clip with
    /// envelope `envelope` (add_envelope's id, natural units); false with no such clip, stage, parameter or envelope.
    pub fn add_clip_fx_auto(&mut self, stage: usize, param: u8, envelope: u32) -> bool {
        let (Some(specs), Some(autos)) = (self.clip_fx_spec.last(), self.clip_fx_auto.last_mut()) else {
            return false;
        };
        if stage >= specs.len() || param > 2 || envelope == 0 || envelope as usize > self.envelopes.len() {
            return false;
        }
        match autos.iter_mut().find(|(s, _)| *s == stage) {
            Some((_, envs)) => envs[param as usize] = envelope,
            None => {
                let mut envs = [0u32; 3];
                envs[param as usize] = envelope;
                autos.push((stage, envs));
            }
        }
        true
    }

    fn ensure_order(&mut self) {
        if !self.order_dirty {
            return;
        }
        self.order.clear();
        self.order.extend(0..self.clips.len());
        let clips = &self.clips;
        self.order.sort_by_key(|&i| (clips[i].track, clips[i].start));
        self.order_dirty = false;
    }

    pub fn set_rate(&mut self, rate: f32) {
        self.rate = rate;
    }

    /// Appends a filter stage to the most recently added clip's chain; false when there is no clip or the filter is
    /// refused (an unknown kind).
    pub fn add_clip_fx(&mut self, kind: u8, freq: f32, gain_db: f32, q: f32) -> bool {
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        // a filter (kinds 1 to 5) or the denoiser (7: freq carries the reduction dB, gain_db the sensitivity dB); the
        // compressor has its own call (add_clip_comp), with its five settings
        if kind == crate::fx::COMPRESSOR {
            return false;
        }
        let (Some(chain), Some(meter), Some(f)) = (self.clip_fx.last_mut(), self.meter_fx.last_mut(), crate::fx::Stage::design(kind, freq, gain_db, q, 0.0, 0.0, rate)) else {
            return false;
        };
        chain.push(f.clone());
        meter.push(f);
        if let Some(specs) = self.clip_fx_spec.last_mut() {
            specs.push((kind, freq, gain_db, q));
        }
        true
    }

    /// PT-33: appends a compressor stage to the most recently added clip's chain (a clip's own dynamics, ahead of its
    /// track's inserts); false when there is no clip or the design is refused. Its spec slot holds kind 6 so automation's
    /// stage numbers stay parallel to the chain (automation redesigns only filters).
    pub fn add_clip_comp(&mut self, threshold_db: f32, ratio: f32, attack_ms: f32, release_ms: f32, makeup_db: f32) -> bool {
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        let (Some(chain), Some(meter), Some(c)) = (self.clip_fx.last_mut(), self.meter_fx.last_mut(), crate::fx::Compressor::design(threshold_db, ratio, attack_ms, release_ms, makeup_db, rate)) else {
            return false;
        };
        chain.push(crate::fx::Stage::Comp(c));
        meter.push(crate::fx::Stage::Comp(c));
        if let Some(specs) = self.clip_fx_spec.last_mut() {
            specs.push((crate::fx::COMPRESSOR, threshold_db, ratio, attack_ms));
        }
        true
    }

    pub fn clear_master_fx(&mut self) {
        self.master_fx.clear();
        self.primed = false;
    }

    /// Appends a filter stage to the master chain; false when the filter is refused (an unknown kind).
    pub fn add_master_fx(&mut self, kind: u8, freq: f32, gain_db: f32, q: f32) -> bool {
        self.add_master_stage(kind, freq, gain_db, q, 0.0, 0.0)
    }

    /// Appends a stage of any kind (fx.rs Stage::design) to the master chain.
    pub fn add_master_stage(&mut self, kind: u8, a: f32, b: f32, c: f32, d: f32, e: f32) -> bool {
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        match crate::fx::Stage::design(kind, a, b, c, d, e, rate) {
            Some(s) => {
                self.master_fx.push(s);
                true
            }
            None => false,
        }
    }

    /// Appends a stage of any kind to the most recently added bus's chain; false with no bus or a refused stage.
    pub fn add_bus_stage(&mut self, kind: u8, a: f32, b: f32, c: f32, d: f32, e: f32) -> bool {
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        if self.bus_fx.is_empty() {
            return false;
        }
        if kind == crate::fx::RACK {
            self.rack = Some(Box::new(crate::fx::Rack::new(a)));
            return true;
        }
        if kind == crate::fx::RACK_CHAIN {
            return match self.rack.as_mut() {
                Some(r) => {
                    r.add_chain(a, b, c >= 0.5);
                    true
                }
                None => false,
            };
        }
        if kind == crate::fx::RACK_END {
            let Some(mut r) = self.rack.take() else { return false };
            r.finish();
            if let Some(chain) = self.bus_fx.last_mut() {
                chain.push(crate::fx::Stage::Rack(r));
            }
            if let Some(specs) = self.bus_fx_spec.last_mut() {
                specs.push((crate::fx::RACK, 0.0, 0.0, 0.0));
            }
            self.primed = false;
            return true;
        }
        if let Some(r) = self.rack.as_mut() {
            let Some(s) = crate::fx::Stage::design(kind, a, b, c, d, e, rate) else { return false };
            r.push(s);
            return true;
        }
        let (Some(chain), Some(s)) = (self.bus_fx.last_mut(), crate::fx::Stage::design(kind, a, b, c, d, e, rate)) else {
            return false;
        };
        chain.push(s);
        if let Some(specs) = self.bus_fx_spec.last_mut() {
            specs.push((kind, a, b, c));
        }
        // RX-16: a chain that changed hears its read-ahead again before it next plays
        self.primed = false;
        true
    }

    pub fn add_master_processor(&mut self, spec: &str) -> bool {
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        match crate::fx::Stage::processor(spec, rate) {
            Some(s) => {
                self.master_fx.push(s);
                true
            }
            None => false,
        }
    }

    pub fn add_bus_processor(&mut self, spec: &str) -> bool {
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        if let Some(r) = self.rack.as_mut() {
            let Some(s) = crate::fx::Stage::processor(spec, rate) else { return false };
            r.push(s);
            return true;
        }
        let (Some(chain), Some(s)) = (self.bus_fx.last_mut(), crate::fx::Stage::processor(spec, rate)) else {
            return false;
        };
        chain.push(s);
        if let Some(specs) = self.bus_fx_spec.last_mut() {
            specs.push((crate::fx::PROCESSOR, 0.0, 0.0, 0.0));
        }
        self.primed = false;
        true
    }

    /// S17: appends a hosted plug-in (made off the audio thread) to the most recently added bus's chain; false with no
    /// bus. The fader and pan of a track's own bus come after it, as after every stage of the chain.
    pub fn add_bus_insert(&mut self, insert: Box<dyn crate::fx::Insert>) -> bool {
        if let Some(r) = self.rack.as_mut() {
            r.push(crate::fx::Stage::Hosted(crate::fx::Hosted(Some(insert))));
            return true;
        }
        let Some(chain) = self.bus_fx.last_mut() else { return false };
        chain.push(crate::fx::Stage::Hosted(crate::fx::Hosted(Some(insert))));
        if let Some(specs) = self.bus_fx_spec.last_mut() {
            specs.push((crate::fx::HOSTED, 0.0, 0.0, 0.0));
        }
        self.primed = false;
        true
    }

    /// S17: every hosted plug-in on the buses' chains, taken out (their stages left passing the signal through), so a
    /// mix rebuilt by an edit can hand the same instances back instead of loading them again.
    pub fn take_inserts(&mut self) -> Vec<Box<dyn crate::fx::Insert>> {
        let mut out = Vec::new();
        for s in self.bus_fx.iter_mut().flatten() {
            if let crate::fx::Stage::Hosted(h) = s {
                if let Some(i) = h.take() {
                    out.push(i);
                }
            }
            if let crate::fx::Stage::Rack(r) = s {
                for h in r.hosted_mut() {
                    if let Some(i) = h.take() {
                        out.push(i);
                    }
                }
            }
        }
        out
    }

    /// v2.49.2: the key of the first hosted plug-in on the buses' chains that has stopped working, its signal passing
    /// through since; a render ends on it, where playback goes on.
    pub fn failed_insert(&mut self) -> Option<String> {
        let failed = |h: &crate::fx::Hosted| h.0.as_ref().filter(|i| i.failed()).map(|i| i.key().to_string());
        self.bus_fx.iter_mut().flatten().find_map(|s| match s {
            crate::fx::Stage::Hosted(h) => failed(h),
            crate::fx::Stage::Rack(r) => r.hosted_mut().find_map(|h| failed(h)),
            _ => None,
        })
    }

    /// Automates one parameter (0 frequency, 1 gain dB, 2 Q) of filter stage `stage` of the most recently added bus,
    /// as `add_clip_fx_auto` does for a clip; false with no such bus, filter stage, parameter or envelope.
    pub fn add_bus_fx_auto(&mut self, stage: usize, param: u8, envelope: u32) -> bool {
        let (Some(specs), Some(autos)) = (self.bus_fx_spec.last(), self.bus_fx_auto.last_mut()) else {
            return false;
        };
        let filter = specs.get(stage).is_some_and(|s| (crate::fx::HIGHPASS..=crate::fx::HIGH_SHELF).contains(&s.0));
        if !filter || param > 2 || envelope == 0 || envelope as usize > self.envelopes.len() {
            return false;
        }
        match autos.iter_mut().find(|(s, _)| *s == stage) {
            Some((_, envs)) => envs[param as usize] = envelope,
            None => {
                let mut envs = [0u32; 3];
                envs[param as usize] = envelope;
                autos.push((stage, envs));
            }
        }
        true
    }

    pub fn set_pan_law(&mut self, law: u8) {
        self.pan_law = if law <= 3 { law } else { 0 };
    }

    /// A clip's pan gains: a mono source by the session's law, a stereo one by the balance.
    fn clip_pan(&self, pan: f32, mono: bool) -> (f32, f32) {
        if mono && (1..=3).contains(&self.pan_law) {
            law_gains(pan, self.pan_law)
        } else {
            pan_gains(pan)
        }
    }

    /// The gain reduction of each processor stage, in dB, the buses' in order and then the master's; how many.
    pub fn take_reductions(&self, out: &mut [f32]) -> usize {
        let mut n = 0;
        for s in self.bus_fx.iter().flatten().chain(self.master_fx.iter()) {
            if let crate::fx::Stage::Processor(p) = s {
                if let Some(slot) = out.get_mut(n) {
                    *slot = p.gain_reduction_db();
                }
                n += 1;
            }
        }
        n
    }

    fn reset_fx(&mut self) {
        self.primed = false;
        for f in self.clip_fx.iter_mut().chain(self.meter_fx.iter_mut()).flatten() {
            f.reset();
        }
        for s in self.master_fx.iter_mut().chain(self.bus_fx.iter_mut().flatten()).chain(self.master_fx_51.iter_mut().flatten()) {
            s.reset();
        }
        for (_, _, lfe) in self.surround_groups.iter_mut() {
            lfe[0].reset();
            lfe[1].reset();
        }
        for lfe in self.bus_lfe.iter_mut() {
            lfe[0].reset();
            lfe[1].reset();
        }
    }

    pub fn clear_envelopes(&mut self) {
        self.envelopes.clear();
    }

    /// Master fader in dB, applied to the finished mix before the peak and loudness meters. 0 dB turns the
    /// stage off entirely, so a session at 0 dB renders exactly as it did without a master stage.
    pub fn set_master_db(&mut self, db: f64) {
        self.master_gain = if db == 0.0 { None } else { Some(10f64.powf(db / 20.0) as f32) };
    }

    /// The master's volume automation: an envelope from add_envelope (dB points), 0 for none. It plays after the
    /// master chain and with the master fader, on the session's own time.
    pub fn set_master_envelope(&mut self, id: u32) {
        self.master_env = id;
    }

    fn master_ramp(&self, from: u64, out: &mut [f32]) {
        if let Some(env) = self.envelope(self.master_env) {
            for (j, v) in out.iter_mut().enumerate() {
                *v *= env.value_at(from + j as u64);
            }
        }
    }

    /// Adds an envelope from (time, value) points and returns its 1-based index. With `db`, values are dB
    /// and are converted to linear gain here, once, so every caller gets the same gains.
    pub fn add_envelope(&mut self, points: &[(u64, f64)], db: bool) -> u32 {
        let mut points: Vec<(u64, f32)> = points
            .iter()
            .map(|&(t, v)| (t, if db { 10f64.powf(v / 20.0) as f32 } else { v as f32 }))
            .collect();
        points.sort_by_key(|&(t, _)| t);
        self.envelopes.push(Envelope { points });
        self.envelopes.len() as u32
    }

    fn envelope(&self, id: u32) -> Option<&Envelope> {
        if id == 0 {
            None
        } else {
            self.envelopes.get(id as usize - 1)
        }
    }

    pub fn seek(&mut self, position: u64) {
        self.position = position;
        self.reset_fx();
    }

    pub fn position(&self) -> u64 {
        self.position
    }

    pub fn render(&mut self, left: &mut [f32], right: &mut [f32]) {
        if self.fold_51 {
            self.render_folded(left, right);
            return;
        }
        let n = left.len().min(right.len());
        left[..n].fill(0.0);
        right[..n].fill(0.0);
        let mut done = 0;
        while done < n {
            let from = self.position;
            let mut span = (n - done) as u64;
            if let Some((_, end)) = self.loop_range {
                if from < end {
                    span = span.min(end - from);
                }
            }
            let len = span as usize;
            // S17: delay compensation everywhere: the master chain's latency reads the whole mix that far ahead, and
            // each bus reads its clips ahead by its own chain's and every chain's after it on the way to the master
            let lm = chain_latency(&self.master_fx);
            self.fill_notes(from, span + lm as u64);
            let prime = self.prime(from, lm);
            let mut fx = std::mem::take(&mut self.clip_fx);
            self.mix(&mut fx, &mut left[done..done + len], &mut right[done..done + len], from + lm as u64, |c| c.bus == 0, prime);
            self.mix_buses(&mut fx, &mut left[done..done + len], &mut right[done..done + len], from as i64, None, prime);
            self.clip_fx = fx;
            if let Some(live) = self.live.as_mut() {
                // AU-37: the instrument played live, mono into both channels at unity as a note clip plays at pan 0,
                // before the master chain so the master's effects and meters include it
                let mut scratch = std::mem::take(&mut self.live_scratch);
                live.render_stereo(&mut left[done..done + len], &mut right[done..done + len], &mut scratch);
                self.live_scratch = scratch;
            }
            for s in self.master_fx.iter_mut() {
                s.process_block(&mut left[done..done + len], &mut right[done..done + len]);
            }
            if self.master_env != 0 {
                self.master_ramp(from, &mut left[done..done + len]);
                self.master_ramp(from, &mut right[done..done + len]);
            }
            self.meter_tracks(from, len);
            done += len;
            self.position = from + span;
            if let Some((start, end)) = self.loop_range {
                if self.position == end {
                    self.position = start;
                    self.reset_fx();
                }
            }
        }
        if let Some(g) = self.master_gain {
            for i in 0..n {
                left[i] *= g;
                right[i] *= g;
            }
        }
        for i in 0..n {
            self.peak_left = self.peak_left.max(left[i].abs());
            self.peak_right = self.peak_right.max(right[i].abs());
            let (l, r) = (f64::from(left[i]), f64::from(right[i]));
            self.corr.0 += l * r;
            self.corr.1 += l * l;
            self.corr.2 += r * r;
        }
        if let Some(meter) = self.loudness.as_mut() {
            meter.process(&left[..n], &right[..n]);
        }
    }

    /// PT-38, AA-11: each clip's 5.1 placement, parallel to the clips added (speaker gains in SMPTE order, the LFE's
    /// applied to what lies below 120 Hz; None, or no entry, plays the clip's stereo image on L and R). Clips sharing
    /// a placement are grouped; a clip routed to a bus plays through it to L and R; the master chain is copied for
    /// the C and LFE pair and the surround pair.
    pub fn set_places(&mut self, places: &[Option<crate::pan::Place>]) {
        let layout = crate::layout::layout(self.surround_format);
        let gains: Vec<Option<[f32; crate::layout::MAX_CH]>> = places
            .iter()
            .map(|p| {
                p.map(|place| {
                    let mut g = [0.0f32; crate::layout::MAX_CH];
                    crate::pan::place_gains(layout, &place, &mut g);
                    g
                })
            })
            .collect();
        self.set_place_gains(&gains);
    }

    /// The clips' surround gains given directly, one per channel of the layout in file order (set_places computes
    /// them from places).
    pub fn set_place_gains(&mut self, places: &[Option<[f32; crate::layout::MAX_CH]>]) {
        self.surround_groups.clear();
        self.surround_unplaced.clear();
        self.bus_places.clear();
        let rate = self.rate;
        let layout = crate::layout::layout(self.surround_format);
        for (index, clip) in self.clips.iter().enumerate() {
            if clip.bus != 0 {
                continue;
            }
            match places.get(index).copied().flatten() {
                None => self.surround_unplaced.push(index),
                Some(gains) => match self.surround_groups.iter_mut().find(|g| g.1 == gains) {
                    Some(group) => group.0.push(index),
                    None => self.surround_groups.push((vec![index], gains, lfe_pair(rate))),
                },
            }
        }
        let mut copy = self.master_fx.clone();
        for s in copy.iter_mut() {
            s.reset();
        }
        let pairs = layout.channels().div_ceil(2).max(1);
        self.master_fx_51 = vec![copy; pairs - 1];
        self.peaks_51 = [0.0; crate::layout::MAX_CH];
    }

    /// S16: the places of buses (a placed track's own bus, by bus id), set after set_places and the buses; such a bus
    /// plays at its place in the surround render, its chain still hearing the whole track.
    pub fn set_bus_places(&mut self, places: &[(u32, crate::pan::Place)]) {
        let layout = crate::layout::layout(self.surround_format);
        self.bus_places = vec![None; self.buses.len()];
        self.bus_lfe = (0..self.buses.len()).map(|_| lfe_pair(self.rate)).collect();
        for (id, place) in places {
            if let Some(k) = self.buses.iter().position(|b| b.id == *id) {
                let mut gains = [0.0f32; crate::layout::MAX_CH];
                crate::pan::place_gains(layout, place, &mut gains);
                self.bus_places[k] = Some(gains);
            }
        }
    }

    /// The number of channels the surround render writes for the current layout.
    pub fn surround_channels(&self) -> usize {
        crate::layout::layout(self.surround_format).channels()
    }

    /// The session as a 5.1 mix into six buffers (L R C LFE Ls Rs): unplaced clips and the buses' outputs on L and R,
    /// each placement group mixed, folded to mono and spread by its gains, the master chain on each pair of channels,
    /// then the master gain. The stereo render is untouched by any of this.
    pub fn render_surround(&mut self, out: &mut [&mut [f32]]) {
        let layout = crate::layout::layout(self.surround_format);
        let nch = layout.channels().min(out.len());
        let foa = layout.ambisonic;
        let lfe_ch = layout.speakers.iter().position(|s| s.lfe);
        let n = out.iter().map(|c| c.len()).min().unwrap_or(0);
        for c in out.iter_mut() {
            c[..n].fill(0.0);
        }
        let mut sl = vec![0.0f32; n];
        let mut sr = vec![0.0f32; n];
        let mut done = 0;
        while done < n {
            let from = self.position;
            let mut span = (n - done) as u64;
            if let Some((_, end)) = self.loop_range {
                if from < end {
                    span = span.min(end - from);
                }
            }
            let len = span as usize;
            // S17: read ahead by the master chain's latency, as the stereo render does
            let lm = chain_latency(&self.master_fx);
            self.fill_notes(from, span + lm as u64);
            let prime = self.prime(from, lm);
            let (at, to) = (from + lm as u64, from + lm as u64 + span);
            let mut fx = std::mem::take(&mut self.clip_fx);
            sl[..len].fill(0.0);
            sr[..len].fill(0.0);
            for &index in &self.surround_unplaced {
                self.mix_one(&mut fx, &mut sl[..len], &mut sr[..len], at, to, index, prime);
            }
            self.mix_buses(&mut fx, &mut sl[..len], &mut sr[..len], from as i64, Some((&mut out[..nch], done)), prime);
            if foa {
                // PT-42: unplaced sound encoded straight ahead (W and X at its level, Y and Z silent)
                for j in 0..len {
                    let m = 0.5 * (sl[j] + sr[j]);
                    out[0][done + j] += m;
                    out[3][done + j] += m;
                }
            } else {
                for j in 0..len {
                    out[0][done + j] += sl[j];
                    out[1][done + j] += sr[j];
                }
            }
            let mut groups = std::mem::take(&mut self.surround_groups);
            for (clips, gains, lfe) in groups.iter_mut() {
                sl[..len].fill(0.0);
                sr[..len].fill(0.0);
                for &index in clips.iter() {
                    self.mix_one(&mut fx, &mut sl[..len], &mut sr[..len], at, to, index, prime);
                }
                for j in 0..len {
                    let m = 0.5 * (sl[j] + sr[j]);
                    for k in 0..nch {
                        if Some(k) == lfe_ch {
                            if gains[k] != 0.0 {
                                let first = lfe[0].process(0, m);
                                let low = lfe[1].process(0, first);
                                out[k][done + j] += gains[k] * low;
                            }
                        } else {
                            out[k][done + j] += gains[k] * m;
                        }
                    }
                }
            }
            self.surround_groups = groups;
            self.clip_fx = fx;
            if !self.master_fx.is_empty() {
                let pairs = nch.div_ceil(2);
                if self.master_fx_51.len() + 1 < pairs {
                    let mut copy = self.master_fx.clone();
                    for s in copy.iter_mut() {
                        s.reset();
                    }
                    self.master_fx_51.resize(pairs - 1, copy);
                }
                for j in done..done + len {
                    for chain in 0..pairs {
                        let (a, b) = (2 * chain, 2 * chain + 1);
                        let stages = if chain == 0 { &mut self.master_fx } else { &mut self.master_fx_51[chain - 1] };
                        let (mut l, mut r) = (out[a][j], if b < nch { out[b][j] } else { 0.0 });
                        for s in stages.iter_mut() {
                            (l, r) = s.process(l, r);
                        }
                        out[a][j] = l;
                        if b < nch {
                            out[b][j] = r;
                        }
                    }
                }
            }
            if self.master_env != 0 {
                for c in out.iter_mut() {
                    self.master_ramp(from, &mut c[done..done + len]);
                }
            }
            self.meter_tracks(from, len); // the mixer's track meters keep moving while the 5.1 bus plays
            done += len;
            self.position = from + span;
            if let Some((start, end)) = self.loop_range {
                if self.position == end {
                    self.position = start;
                    self.reset_fx();
                }
            }
        }
        for (k, c) in out.iter_mut().enumerate().take(crate::layout::MAX_CH) {
            if let Some(g) = self.master_gain {
                for v in c[..n].iter_mut() {
                    *v *= g;
                }
            }
            for v in c[..n].iter() {
                self.peaks_51[k] = self.peaks_51[k].max(v.abs());
            }
        }
    }

    /// The six channels' peaks since the last call (L R C LFE Ls Rs), for the 5.1 meters.
    pub fn take_peaks_51(&mut self) -> [f32; 6] {
        let all = std::mem::take(&mut self.peaks_51);
        [all[0], all[1], all[2], all[3], all[4], all[5]]
    }

    /// S16: every channel's peak since the last call in the layout's file order, and how many channels it has.
    pub fn take_peaks_surround(&mut self) -> ([f32; crate::layout::MAX_CH], usize) {
        (std::mem::take(&mut self.peaks_51), self.surround_channels())
    }

    /// Sets the fold mode: render then plays the six-channel bus folded to stereo (set the placements first).
    pub fn set_fold_51(&mut self, on: bool) {
        self.fold_51 = on;
    }

    /// Whether the fold mode is on (the 5.1 meters are read only then).
    pub fn is_fold_51(&self) -> bool {
        self.fold_51
    }

    /// v2.41.0: source `id` as a note clip played by `instrument`, `frames` long at the player's rate, its notes added
    /// with `add_note`; a source already held under the id (its notes, or a file) is replaced.
    /// v2.42.0: the source it replaces is handed back (a plug-in's helper then ends where the caller drops it).
    pub fn set_note_source(&mut self, id: u32, frames: usize, instrument: NoteInstrument) -> Option<NoteSource> {
        let rate = self.rate.max(1.0) as u32;
        let window = NOTE_WINDOW.min(frames.max(1));
        let channels = instrument.channels();
        self.alloc_source_window(id, rate, channels, frames.max(1), if window >= frames { 0 } else { window });
        // a whole source (a short clip) is held as a window as long as itself, so the ring's range rules still apply
        if !self.windows.contains_key(&id) {
            let len = frames.max(1);
            self.sources.insert(id, AudioBuffer { sample_rate: rate, channels: vec![vec![0.0; len]; channels] });
            self.windows.insert(id, SourceWindow { total: len, len, lo: 0, hi: 0 });
        }
        self.note_sources.insert(id, NoteSource { instrument, live: None, notes: Vec::new(), sorted: true, rendered_to: 0, next: 0, held: Vec::new(), window: window as u64, run_from: 0, restart: false })
    }

    /// v2.42.0: source `id` as a note clip played by a plug-in instrument in its helper (`live`, made off the audio
    /// thread); the source it replaces is handed back.
    #[cfg(feature = "native")]
    pub fn set_note_source_plugin(&mut self, id: u32, frames: usize, live: crate::instruments::Live) -> Option<NoteSource> {
        let old = self.set_note_source(id, frames, NoteInstrument::Plugin);
        if let Some(ns) = self.note_sources.get_mut(&id) {
            ns.live = Some(live);
        }
        old
    }

    /// v2.42.0: the plug-in instrument of note source `id` taken out when its helper is the one `key` names, so the
    /// same plug-in carries on through a change of notes instead of starting again.
    #[cfg(feature = "native")]
    pub fn take_note_plugin(&mut self, id: u32, key: &str) -> Option<crate::instruments::Live> {
        let ns = self.note_sources.get_mut(&id)?;
        match &ns.live {
            Some(crate::instruments::Live::Plugin(p)) if p.key() == key => ns.live.take(),
            _ => None,
        }
    }

    /// v2.41.0: a note of note source `id`, from source frame `on` to `off`.
    pub fn add_note(&mut self, id: u32, on: u64, off: u64, pitch: u8, velocity: u8) {
        if let Some(ns) = self.note_sources.get_mut(&id) {
            if off > on && pitch < 128 {
                ns.notes.push((on, off, pitch, velocity.min(127)));
                ns.sorted = false;
            }
        }
    }

    /// v2.41.0: the note source `id` (and its source) dropped.
    pub fn remove_note_source(&mut self, id: u32) -> Option<NoteSource> {
        let old = self.note_sources.remove(&id);
        if old.is_some() {
            self.sources.remove(&id);
            self.windows.remove(&id);
        }
        old
    }

    /// v2.41.0: every note source read by a clip between `from` and `n` frames on (and the read-ahead past them) played
    /// that far into its window.
    fn fill_notes(&mut self, from: u64, n: u64) {
        if self.note_sources.is_empty() {
            return;
        }
        let to = from + n + NOTE_AHEAD;
        let mut want: Vec<(u32, u64, u64)> = Vec::new();
        for clip in &self.clips {
            if !self.note_sources.contains_key(&clip.source) || clip.start >= to || clip.start + clip.length <= from {
                continue;
            }
            let a = from.max(clip.start) - clip.start + clip.source_in;
            let b = to.min(clip.start + clip.length) - clip.start + clip.source_in;
            match want.iter_mut().find(|w| w.0 == clip.source) {
                Some(w) => {
                    w.1 = w.1.min(a);
                    w.2 = w.2.max(b);
                }
                None => want.push((clip.source, a, b)),
            }
        }
        let rate = self.rate.max(1.0) as u32;
        for (id, a, b) in want {
            let total = self.windows.get(&id).map_or(0, |w| w.total) as u64;
            let b = b.min(total);
            if b <= a {
                continue;
            }
            let played = self.note_sources.get_mut(&id).and_then(|ns| ns.advance(a, b, rate));
            if let Some((offset, samples)) = played {
                self.write_source(id, offset as usize, &samples);
            }
        }
    }

    /// AU-37: a note on the live instrument (velocity 0 ends it, as MIDI's does); the instrument is made with the
    /// built-in patch at the player's rate if it has not played yet.
    pub fn live_note(&mut self, pitch: u8, velocity: u8) {
        let rate = self.rate.max(1.0) as u32;
        if self.live.is_none() {
            self.live = Some(crate::instruments::Live::Synth(crate::synth::Synth::new(crate::synth::Patch::default(), rate)));
            self.reapply_live_expression();
        }
        if let Some(live) = self.live.as_mut() {
            live.note_on(pitch, velocity);
        }
    }

    /// P1: the live pitch bend in semitones, kept for any live instrument made later.
    pub fn live_bend(&mut self, semitones: f32) {
        self.live_bend = if semitones.is_finite() { semitones } else { 0.0 };
        self.reapply_live_expression();
    }

    /// P1: the live mod wheel, 0 to 1, kept for any live instrument made later.
    pub fn live_modulation(&mut self, depth: f32) {
        self.live_modulation = if depth.is_finite() { depth.clamp(0.0, 1.0) } else { 0.0 };
        self.reapply_live_expression();
    }

    fn reapply_live_expression(&mut self) {
        let (bend, modulation) = (self.live_bend, self.live_modulation);
        if let Some(live) = self.live.as_mut() {
            live.set_bend(bend);
            live.set_modulation(modulation);
        }
    }

    /// The live instrument's patch (a note track's own, so what is played sounds as what is recorded will).
    pub fn set_live_patch(&mut self, patch: crate::synth::Patch) {
        let rate = self.rate.max(1.0) as u32;
        match self.live.as_mut() {
            Some(crate::instruments::Live::Synth(live)) => live.set_patch(patch),
            _ => {
                self.live = Some(crate::instruments::Live::Synth(crate::synth::Synth::new(patch, rate)));
                self.reapply_live_expression();
            }
        }
    }

    /// S14: the live instrument as a note track's subtractive or drum synth; the same kind keeps its sounding voices.
    pub fn set_live_instrument(&mut self, kind: crate::instruments::Kind, values: &[f32]) {
        let rate = self.rate.max(1.0) as u32;
        match self.live.as_mut() {
            Some(crate::instruments::Live::Other(live)) if live.kind() == kind => live.set_values(values),
            _ => {
                self.live = Some(crate::instruments::Live::Other(crate::instruments::Instrument::new(kind, values, rate)));
                self.reapply_live_expression();
            }
        }
    }

    /// v2.39.0: a zone for the live sampler, kept until `set_live_sampler` takes them all.
    pub fn stage_live_zone(&mut self, zone: crate::multisample::Zone) {
        self.live_zones.push(zone);
    }

    /// v2.39.0: a zone for the live sampler over a loaded source, its channels mixed to mono; false when the source is
    /// not held whole.
    pub fn stage_live_zone_from_source(&mut self, source: u32, values: &[f32]) -> bool {
        let Some(buf) = self.sources.get(&source).filter(|_| !self.windows.contains_key(&source)) else {
            return false;
        };
        let n = buf.channels.len().max(1) as f32;
        let mono: Vec<f32> = (0..buf.frames()).map(|i| buf.channels.iter().map(|c| c[i]).sum::<f32>() / n).collect();
        let zone = crate::multisample::Zone::from_values(mono, buf.sample_rate, values);
        self.live_zones.push(zone);
        true
    }

    /// v2.39.0: the live instrument as a Sampler track's sample or zones, staged one by one with `stage_live_zone`.
    pub fn set_live_sampler(&mut self, attack: f32, release: f32) {
        let rate = self.rate.max(1.0) as u32;
        let zones = std::sync::Arc::new(std::mem::take(&mut self.live_zones));
        self.live = Some(crate::instruments::Live::Sampler(crate::multisample::Sampler::new(zones, rate, attack, release)));
        self.reapply_live_expression();
    }

    /// v2.39.0: the live instrument as a plug-in instrument in its helper; the one it replaces is handed back (to be
    /// dropped, its helper ended, outside the audio thread's lock).
    #[cfg(feature = "native")]
    pub fn set_live_plugin(&mut self, instrument: crate::helper::HelperInstrument) -> Option<crate::instruments::Live> {
        let old = self.live.replace(crate::instruments::Live::Plugin(Box::new(instrument)));
        self.reapply_live_expression();
        old
    }

    /// v2.48.0: the bus insert (on a chain or in a rack) the mix knows by `key`, on the bus with id `bus` when given
    /// (two inserts of one plug-in at one state share a key).
    #[cfg(feature = "native")]
    fn insert_mut(&mut self, key: &str, bus: Option<u32>) -> Option<&mut Box<dyn crate::fx::Insert>> {
        let buses = &self.buses;
        self.bus_fx
            .iter_mut()
            .enumerate()
            .filter(|(i, _)| bus.is_none_or(|b| buses.get(*i).is_some_and(|x| x.id == b)))
            .flat_map(|(_, chain)| chain.iter_mut())
            .flat_map(|s| -> Vec<&mut crate::fx::Hosted> {
                match s {
                    crate::fx::Stage::Hosted(h) => vec![h],
                    crate::fx::Stage::Rack(r) => r.hosted_mut().collect(),
                    _ => Vec::new(),
                }
            })
            .filter_map(|h| h.0.as_mut())
            .find(|i| i.key() == key)
    }

    /// v2.48.0: whether a bus insert plays under `key` (on bus `bus` when given).
    #[cfg(feature = "native")]
    pub fn has_insert(&mut self, key: &str, bus: Option<u32>) -> bool {
        self.insert_mut(key, bus).is_some()
    }

    /// v2.48.0: the bus insert under `key` replaced by `insert` (a CLAP insert moved into a helper for its editor); the
    /// one replaced is handed back, to be dropped outside the audio thread's lock, or `insert` itself when no insert
    /// plays under `key`, so it is not dropped inside the lock either.
    #[cfg(feature = "native")]
    pub fn replace_insert(&mut self, key: &str, bus: Option<u32>, insert: Box<dyn crate::fx::Insert>) -> Result<Box<dyn crate::fx::Insert>, Box<dyn crate::fx::Insert>> {
        match self.insert_mut(key, bus) {
            Some(slot) => Ok(std::mem::replace(slot, insert)),
            None => Err(insert),
        }
    }

    /// v2.48.0, issue #59: the helper of the bus insert, note source instrument or live instrument `key` names, so its
    /// plug-in's own editor opens on the instance that plays; `bus`, when given, the bus an insert is looked for on.
    #[cfg(feature = "native")]
    pub fn helper_for(&mut self, key: &str, bus: Option<u32>) -> Option<&mut crate::helper::Helper> {
        if self.has_insert(key, bus) {
            return self.insert_mut(key, bus).and_then(|i| i.helper());
        }
        for ns in self.note_sources.values_mut() {
            if let Some(crate::instruments::Live::Plugin(p)) = ns.live.as_mut() {
                if p.key() == key {
                    return Some(p.helper_mut());
                }
            }
        }
        match self.live.as_mut() {
            Some(crate::instruments::Live::Plugin(p)) if p.key() == key => Some(p.helper_mut()),
            _ => None,
        }
    }

    /// v2.39.0: the live instrument taken out (a plug-in's helper then ends where the caller drops it).
    pub fn take_live(&mut self) -> Option<crate::instruments::Live> {
        self.live.take()
    }

    /// v2.48.0: the key of the live instrument's helper, when the live instrument is a plug-in.
    #[cfg(feature = "native")]
    pub fn live_plugin_key(&self) -> Option<&str> {
        match self.live.as_ref() {
            Some(crate::instruments::Live::Plugin(p)) if !p.is_dead() => Some(p.key()),
            _ => None,
        }
    }

    /// v2.39.0: whether the live instrument is a plug-in in its helper.
    pub fn live_is_plugin(&self) -> bool {
        self.live.as_ref().is_some_and(|l| l.always_runs())
    }

    /// v2.39.0: whether the live instrument needs rendering while the transport is stopped: keys sound, or it is a
    /// plug-in whose tails the player cannot see.
    pub fn live_wants_idle(&self) -> bool {
        self.live.as_ref().is_some_and(|l| l.always_runs() || l.sounding() > 0)
    }

    /// Releases every live note (the transport stopping, a panic).
    pub fn live_all_off(&mut self) {
        if let Some(live) = self.live.as_mut() {
            live.all_off();
        }
    }

    /// How many live voices are sounding (held or still in their release).
    pub fn live_sounding(&self) -> usize {
        self.live.as_ref().map_or(0, |l| l.sounding())
    }

    /// The live instrument alone while the transport is stopped: no clips, the position unmoved, through the master
    /// chain and fader as it plays while the transport runs, its peaks taken for the meters.
    pub fn render_idle(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(right.len());
        left[..n].fill(0.0);
        right[..n].fill(0.0);
        let Some(live) = self.live.as_mut() else { return };
        let mut scratch = std::mem::take(&mut self.live_scratch);
        live.render_stereo(&mut left[..n], &mut right[..n], &mut scratch);
        self.live_scratch = scratch;
        for j in 0..n {
            let (mut l, mut r) = (left[j], right[j]);
            for s in self.master_fx.iter_mut() {
                (l, r) = s.process(l, r);
            }
            let g = self.master_gain.unwrap_or(1.0);
            left[j] = l * g;
            right[j] = r * g;
            self.peak_left = self.peak_left.max(left[j].abs());
            self.peak_right = self.peak_right.max(right[j].abs());
        }
    }

    /// PT-42: the bus's format, SURROUND_51 or SURROUND_FOA (any other value is taken as 5.1).
    pub fn set_surround_format(&mut self, format: u8) {
        self.set_surround_layout(format);
    }

    /// S16: the bus's speaker layout by id (crate::layout: 0 is 5.1, 1 first-order ambisonics, 2 to 12 stereo to
    /// 9.1.6; any other id is 5.1). Set it before the places, whose gains are computed for it.
    pub fn set_surround_layout(&mut self, id: u8) {
        self.surround_format = if id < crate::layout::COUNT { id } else { SURROUND_51 };
    }

    /// The six-channel bus folded to stereo by ITU-R BS.775's downmix (Lo = L + 0.707 C + 0.707 Ls, Ro likewise with
    /// R and Rs, the LFE left out), the stereo meters then taken on the fold as the stereo render takes them.
    fn render_folded(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(right.len());
        let layout = crate::layout::layout(self.surround_format);
        let nch = layout.channels();
        let mut scratch = std::mem::take(&mut self.scratch_51);
        if scratch.len() < crate::layout::MAX_CH {
            scratch.resize_with(crate::layout::MAX_CH, Vec::new);
        }
        for c in scratch.iter_mut() {
            if c.len() < n {
                c.resize(n, 0.0);
            }
        }
        {
            let mut it = scratch.iter_mut();
            let mut bus: [&mut [f32]; crate::layout::MAX_CH] = std::array::from_fn(|_| match it.next() {
                Some(c) => &mut c[..n],
                None => &mut [][..],
            });
            self.render_surround(&mut bus[..nch]);
        }
        if layout.ambisonic {
            // PT-42: two virtual cardioids facing left and right (SN3D: a source to the left has Y equal to W)
            for i in 0..n {
                left[i] = 0.5 * (scratch[0][i] + scratch[1][i]);
                right[i] = 0.5 * (scratch[0][i] - scratch[1][i]);
            }
        } else {
            let fold = layout.fold();
            for i in 0..n {
                let (mut l, mut r) = (0.0f32, 0.0f32);
                for k in 0..nch {
                    l += fold[k][0] * scratch[k][i];
                    r += fold[k][1] * scratch[k][i];
                }
                left[i] = l;
                right[i] = r;
            }
        }
        self.scratch_51 = scratch;
        for i in 0..n {
            self.peak_left = self.peak_left.max(left[i].abs());
            self.peak_right = self.peak_right.max(right[i].abs());
            let (l, r) = (f64::from(left[i]), f64::from(right[i]));
            self.corr.0 += l * r;
            self.corr.1 += l * l;
            self.corr.2 += r * r;
        }
        if let Some(meter) = self.loudness.as_mut() {
            meter.process(&left[..n], &right[..n]);
        }
    }

    pub fn set_loop(&mut self, start: u64, end: u64) {
        self.loop_range = if end > start { Some((start, end)) } else { None };
    }

    pub fn clear_buses(&mut self) {
        self.rack = None;
        self.buses.clear();
        self.bus_fx.clear();
        self.bus_fx_spec.clear();
        self.bus_fx_auto.clear();
        self.bus_outs.clear();
        self.bus_run.clear();
        self.bus_places.clear();
        self.bus_lfe.clear();
        self.stage_keys.clear();
        self.bus_keys.clear();
        self.keys_dirty = false;
        self.primed = false;
    }

    /// Stage `stage` of bus `id`'s chain (a compressor or a gate) listens to bus `key` instead of its own signal: a
    /// sidechain. The key bus then runs first; a key of 0, one no bus has, or one that would close a loop (the key
    /// listening, by some way, to this bus) is silence. Either bus may be added after this call.
    pub fn set_stage_key(&mut self, id: u32, stage: usize, key: u32) {
        self.stage_keys.retain(|&(b, s, _)| !(b == id && s == stage));
        self.stage_keys.push((id, stage, key));
        self.keys_dirty = true;
    }

    /// S10: bus `id` plays into bus `out` (0, or an id not added, for the master), in whatever order the two were
    /// added (C7: a track's own bus added after the user bus it plays into); a route that would close a loop plays into
    /// the master. The buses then run each before every bus it plays into.
    pub fn set_bus_out(&mut self, id: u32, out: u32) {
        let Some(k) = self.buses.iter().position(|b| b.id == id) else { return };
        self.bus_outs.resize(self.buses.len(), None);
        let target = if out == 0 { None } else { self.buses.iter().position(|b| b.id == out).filter(|&j| j != k) };
        // a loop: the target already plays, by some way, into this bus
        let mut at = target;
        let mut hops = 0;
        while let Some(j) = at {
            if j == k || hops > self.buses.len() {
                self.bus_outs[k] = None;
                return self.order_buses();
            }
            at = self.bus_outs.get(j).copied().flatten();
            hops += 1;
        }
        self.bus_outs[k] = target;
        self.order_buses();
    }

    /// The buses' run order: the longest way to the master first, the order they were added among equals, so every
    /// bus runs before the buses it plays into and, with sidechains, after the buses its stages listen to; a key that
    /// would close a loop is dropped to silence.
    fn order_buses(&mut self) {
        self.keys_dirty = false;
        let n = self.buses.len();
        let mut depths = vec![0usize; n];
        for (k, d) in depths.iter_mut().enumerate() {
            let mut at = self.bus_outs.get(k).copied().flatten();
            while let Some(j) = at {
                *d += 1;
                if *d > n {
                    break;
                }
                at = self.bus_outs.get(j).copied().flatten();
            }
        }
        let mut before: Vec<Vec<usize>> = vec![Vec::new(); n];
        for (j, out) in self.bus_outs.iter().enumerate().take(n) {
            if let Some(o) = *out {
                before[o].push(j);
            }
        }
        let mut keys: Vec<Vec<(usize, Option<usize>)>> = vec![Vec::new(); n];
        for &(id, stage, key) in &self.stage_keys {
            let Some(k) = self.buses.iter().position(|b| b.id == id) else { continue };
            let mut source = if key == 0 { None } else { self.buses.iter().position(|b| b.id == key) };
            if let Some(j) = source {
                before[k].push(j);
                if run_order(&before, &depths).is_none() {
                    before[k].pop();
                    source = None;
                }
            }
            keys[k].push((stage, source));
        }
        self.bus_keys = keys;
        if let Some(run) = run_order(&before, &depths) {
            self.bus_run = run;
            self.primed = false;
            return;
        }
        let depth = |k: usize| {
            let (mut d, mut at) = (0usize, self.bus_outs.get(k).copied().flatten());
            while let Some(j) = at {
                d += 1;
                if d > self.buses.len() {
                    break;
                }
                at = self.bus_outs.get(j).copied().flatten();
            }
            d
        };
        let depths: Vec<usize> = (0..self.buses.len()).map(depth).collect();
        let mut run: Vec<usize> = (0..self.buses.len()).collect();
        run.sort_by_key(|&k| std::cmp::Reverse(depths[k]));
        self.bus_run = run;
        self.primed = false;
    }

    pub fn add_bus(&mut self, bus: Bus) {
        self.buses.push(bus);
        self.bus_fx.push(Vec::new());
        self.bus_fx_spec.push(Vec::new());
        self.bus_fx_auto.push(Vec::new());
        self.bus_run.push(self.buses.len() - 1);
        if !self.stage_keys.is_empty() {
            self.keys_dirty = true;
        }
    }

    /// A bus chain over a block of its input starting at session time `at`: stage by stage, and where a filter is
    /// automated, in pieces split every 32 samples of session time, each piece's filters redesigned from the
    /// envelopes there first (as a clip's chain redesigns its filters every 32 samples).
    fn run_bus_chain(&self, k: usize, chain: &mut [crate::fx::Stage], left: &mut [f32], right: &mut [f32], at: u64, key_sig: &[[Vec<f32>; 2]]) {
        let autos = self.bus_fx_auto.get(k).map_or(&[][..], |v| &v[..]);
        let keys = self.bus_keys.get(k).map_or(&[][..], |v| &v[..]);
        if autos.is_empty() {
            run_stages(chain, keys, key_sig, left, right, 0);
            return;
        }
        let specs = self.bus_fx_spec.get(k).map_or(&[][..], |v| &v[..]);
        let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
        let n = left.len().min(right.len());
        let mut i = 0;
        while i < n {
            let t = at + i as u64;
            let m = (32 - (t % 32) as usize).min(n - i);
            for &(stage, envs) in autos {
                let Some(&(kind, f0, g0, q0)) = specs.get(stage) else { continue };
                let value = |id: u32, base: f32| self.envelope(id).map_or(base, |e| e.value_at(t));
                if let (Some(crate::fx::Stage::Filter(f)), Some(next)) = (chain.get_mut(stage), crate::fx::Biquad::design(kind, value(envs[0], f0), value(envs[1], g0), value(envs[2], q0), rate)) {
                    f.retune(&next);
                }
            }
            run_stages(chain, keys, key_sig, &mut left[i..i + m], &mut right[i..i + m], i);
            i += m;
        }
    }

    /// S17: before the first block after a seek, a loop's wrap or a changed chain, the whole mix over the span before
    /// `from` that its longest read-ahead covers, played into the pre-roll scratch and dropped, so every chain that
    /// delays has heard what it reads past (the span starting before 0 hears silence there). Returns whether the clip
    /// chains that delay should still prime themselves this block (nothing ran before it).
    fn prime(&mut self, from: u64, lm: usize) -> bool {
        if self.keys_dirty {
            self.order_buses();
        }
        if self.primed {
            return false;
        }
        self.primed = true;
        let p = (0..self.buses.len()).map(|k| bus_ahead(&self.bus_fx, &self.bus_outs, k, lm)).max().unwrap_or(0).max(lm);
        if p == 0 {
            return true;
        }
        let mut buf = std::mem::take(&mut self.prime_scratch);
        for ch in buf.iter_mut() {
            ch.clear();
            ch.resize(p, 0.0);
        }
        let start = from as i64 - p as i64;
        let [l, r] = &mut buf;
        let mut fx = std::mem::take(&mut self.clip_fx);
        self.mix_signed(&mut fx, &mut l[..p], &mut r[..p], start + lm as i64, |c| c.bus == 0, true);
        self.mix_buses(&mut fx, &mut l[..p], &mut r[..p], start, None, true);
        self.clip_fx = fx;
        for s in self.master_fx.iter_mut() {
            s.process_block(&mut l[..p], &mut r[..p]);
        }
        self.prime_scratch = buf;
        false
    }

    /// `mix` from a session time that may lie before 0 (a pre-roll at the start): silence until 0, then the clips.
    fn mix_signed(&self, fx: &mut [Vec<crate::fx::Stage>], left: &mut [f32], right: &mut [f32], from: i64, select: impl Fn(&PlayClip) -> bool, prime: bool) {
        if from >= 0 {
            self.mix(fx, left, right, from as u64, select, prime);
            return;
        }
        let skip = from.unsigned_abs() as usize;
        let n = left.len().min(right.len());
        if skip < n {
            self.mix(fx, &mut left[skip..n], &mut right[skip..n], 0, select, prime);
        }
    }

    fn mix_buses(&mut self, fx: &mut [Vec<crate::fx::Stage>], left: &mut [f32], right: &mut [f32], from: i64, mut placed: Option<(&mut [&mut [f32]], usize)>, prime: bool) {
        if self.buses.is_empty() {
            return;
        }
        let lm = chain_latency(&self.master_fx);
        let lfe_ch = crate::layout::layout(self.surround_format).speakers.iter().position(|s| s.lfe);
        let mut bus_lfe = std::mem::take(&mut self.bus_lfe);
        let n = left.len().min(right.len());
        let mut scratch_left = std::mem::take(&mut self.scratch_left);
        let mut scratch_right = std::mem::take(&mut self.scratch_right);
        if scratch_left.len() < n {
            scratch_left.resize(n, 0.0);
            scratch_right.resize(n, 0.0);
        }
        let mut bus_peaks = std::mem::take(&mut self.bus_peaks);
        if bus_peaks.len() != self.buses.len() {
            bus_peaks.resize(self.buses.len(), (0.0, 0.0));
        }
        let mut bus_fx = std::mem::take(&mut self.bus_fx);
        let mut bus_in = std::mem::take(&mut self.bus_in);
        let routed = self.bus_outs.iter().any(|o| o.is_some());
        if routed {
            bus_in.resize_with(self.buses.len(), || [Vec::new(), Vec::new()]);
            for ch in bus_in.iter_mut().flatten() {
                ch.clear();
                ch.resize(n, 0.0);
            }
        }
        let run = std::mem::take(&mut self.bus_run);
        let mut key_sig = std::mem::take(&mut self.key_sig);
        for &k in &run {
            let bus = self.buses[k];
            scratch_left[..n].fill(0.0);
            scratch_right[..n].fill(0.0);
            let id = bus.id;
            // RX-16, S17: a chain that delays (the live dialogue isolate, a hosted plug-in) reads its bus's clips that
            // far ahead, and every chain after it on the way to the master (the buses it plays into, the master's own)
            // that much further, so what it plays lands on time; `prime` has played the span it reads past
            let ahead = bus_ahead(&bus_fx, &self.bus_outs, k, lm) as i64;
            self.mix_signed(fx, &mut scratch_left[..n], &mut scratch_right[..n], from + ahead, |c| c.bus == id, prime);
            if routed {
                let [in_left, in_right] = &bus_in[k];
                for i in 0..n {
                    scratch_left[i] += in_left[i];
                    scratch_right[i] += in_right[i];
                }
            }
            if let Some(chain) = bus_fx.get_mut(k) {
                self.run_bus_chain(k, chain, &mut scratch_left[..n], &mut scratch_right[..n], (from + ahead).max(0) as u64, &key_sig);
            }
            // a sidechain's key: this bus after its chain, before its gain and pan, for the buses listening to it
            if self.bus_keys.iter().flatten().any(|&(_, j)| j == Some(k)) {
                if key_sig.len() <= k {
                    key_sig.resize_with(k + 1, || [Vec::new(), Vec::new()]);
                }
                let [kl, kr] = &mut key_sig[k];
                kl.clear();
                kl.extend_from_slice(&scratch_left[..n]);
                kr.clear();
                kr.extend_from_slice(&scratch_right[..n]);
            }
            let (pan_left, pan_right) = pan_gains(bus.pan);
            let gain_left = bus.gain * pan_left;
            let gain_right = bus.gain * pan_right;
            let peak = &mut bus_peaks[k];
            let out = self.bus_outs.get(k).copied().flatten();
            let place = if out.is_none() { self.bus_places.get(k).copied().flatten() } else { None };
            for i in 0..n {
                let l = scratch_left[i] * gain_left;
                let r = scratch_right[i] * gain_right;
                if let Some(j) = out {
                    bus_in[j][0][i] += l;
                    bus_in[j][1][i] += r;
                } else if let (Some(gains), Some((chans, at))) = (place, placed.as_mut()) {
                    let m = 0.5 * (l + r);
                    for (c, ch) in chans.iter_mut().enumerate() {
                        if Some(c) == lfe_ch {
                            if gains[c] != 0.0 {
                                if let Some(pair) = bus_lfe.get_mut(k) {
                                    let first = pair[0].process(0, m);
                                    ch[*at + i] += gains[c] * pair[1].process(0, first);
                                }
                            }
                        } else {
                            ch[*at + i] += gains[c] * m;
                        }
                    }
                } else {
                    left[i] += l;
                    right[i] += r;
                }
                peak.0 = peak.0.max(l.abs());
                peak.1 = peak.1.max(r.abs());
            }
        }
        self.bus_run = run;
        self.key_sig = key_sig;
        self.bus_in = bus_in;
        self.bus_fx = bus_fx;
        self.bus_peaks = bus_peaks;
        self.bus_lfe = bus_lfe;
        self.scratch_left = scratch_left;
        self.scratch_right = scratch_right;
    }

    fn mix(&self, fx: &mut [Vec<crate::fx::Stage>], left: &mut [f32], right: &mut [f32], from: u64, select: impl Fn(&PlayClip) -> bool, prime: bool) {
        let n = left.len().min(right.len());
        let to = from + n as u64;
        for (index, clip) in self.clips.iter().enumerate() {
            if !select(clip) {
                continue;
            }
            self.mix_one(fx, left, right, from, to, index, prime);
        }
    }

    /// One clip into the block from `from` to `to`. S17: a clip chain that delays (a de-click, a de-reverb) reads the
    /// clip that far ahead, silence past its end, and where it starts playing (its first sample, or with `prime` the
    /// first block after a seek) first hears the samples it reads past, so what it plays lands on time.
    #[allow(clippy::too_many_arguments)]
    fn mix_one(&self, fx: &mut [Vec<crate::fx::Stage>], left: &mut [f32], right: &mut [f32], from: u64, to: u64, index: usize, prime: bool) {
        let clip = &self.clips[index];
        if clip.start >= to || clip.start + clip.length <= from {
            return;
        }
        {
            let Some(src) = self.sources.get(&clip.source) else { return };
            let Some(l) = src.channels.first() else { return };
            let r = src.channels.get(1).unwrap_or(l);
            let mono = src.channels.len() < 2;
            // AP-05: a windowed source's true length, and the range its ring holds
            let window = self.windows.get(&clip.source).copied();
            let pages = self.pages.get(&clip.source);
            let total = window.map_or(l.len(), |w| w.total);
            let mut chain = fx.get_mut(index).filter(|c| !c.is_empty());
            let a = from.max(clip.start);
            let b = to.min(clip.start + clip.length);
            let (pan_left, pan_right) = self.clip_pan(clip.pan, mono);
            let gain_left = clip.gain * pan_left;
            let gain_right = clip.gain * pan_right;
            let fade_in = clip.fade_in.min(clip.length);
            let fade_out = clip.fade_out.min(clip.length - fade_in);
            let (in_shape, out_shape) = fade_shapes(clip.fade_shape);
            let autos = self.clip_fx_auto.get(index).map_or(&[][..], |v| &v[..]);
            let specs = self.clip_fx_spec.get(index).map_or(&[][..], |v| &v[..]);
            let rate = if self.rate > 0.0 { self.rate } else { 48000.0 };
            let sample = |s: usize| match window {
                None => (l[s], r[s]),
                Some(_) if pages.is_some() => pages.and_then(|p| p.at(s)).map_or((0.0, 0.0), |i| (l[i], r[i])),
                Some(w) if s >= w.lo && s < w.hi => (l[s % w.len], r[s % w.len]),
                Some(_) => (0.0, 0.0),
            };
            // the clip's sample `k` frames in, silence past its length or its source
            let at = |k: u64| {
                let s = (clip.source_in + k) as usize;
                if k >= clip.length || s >= total {
                    (0.0, 0.0)
                } else {
                    sample(s)
                }
            };
            let lc = chain.as_deref().map_or(0, |c| chain_latency(c)) as u64;
            if lc > 0 && (prime || a == clip.start) {
                if let Some(stages) = chain.as_deref_mut() {
                    for k in (a - clip.start)..(a - clip.start + lc) {
                        let (mut xl, mut xr) = at(k);
                        for f in stages.iter_mut() {
                            (xl, xr) = f.process(xl, xr);
                        }
                    }
                }
            }
            for t in a..b {
                let k = t - clip.start;
                let s = (clip.source_in + k) as usize;
                if lc == 0 && s >= total {
                    break;
                }
                let mut fade = 1.0f32;
                if k < fade_in {
                    fade *= fade_curve(k as f32 / fade_in as f32, in_shape);
                }
                if k >= clip.length - fade_out {
                    fade *= fade_curve((clip.length - k) as f32 / fade_out as f32, out_shape);
                }
                let i = (t - from) as usize;
                if !autos.is_empty() && (t - a) % 32 == 0 {
                    // effect parameter automation (PT-19): redesigned every 32 samples, the filter's state kept
                    if let Some(stages) = chain.as_deref_mut() {
                        for &(stage, envs) in autos {
                            let Some(&(kind, f0, g0, q0)) = specs.get(stage) else { continue };
                            let value = |id: u32, base: f32| self.envelope(id).map_or(base, |e| e.value_at(t));
                            if let (Some(crate::fx::Stage::Filter(f)), Some(next)) = (stages.get_mut(stage), crate::fx::Biquad::design(kind, value(envs[0], f0), value(envs[1], g0), value(envs[2], q0), rate)) {
                                f.retune(&next);
                            }
                        }
                    }
                }
                let (mut xl, mut xr) = if lc == 0 { sample(s) } else { at(k + lc) };
                if let Some(stages) = chain.as_deref_mut() {
                    for f in stages.iter_mut() {
                        (xl, xr) = f.process(xl, xr);
                    }
                }
                if clip.gain_env == 0 && clip.pan_env == 0 {
                    left[i] += xl * gain_left * fade;
                    right[i] += xr * gain_right * fade;
                } else {
                    let gain = clip.gain * self.envelope(clip.gain_env).map_or(1.0, |e| e.value_at(t));
                    let (pl, pr) = self.envelope(clip.pan_env).map_or((pan_left, pan_right), |e| self.clip_pan(e.value_at(t), mono));
                    left[i] += xl * (gain * pl) * fade;
                    right[i] += xr * (gain * pr) * fade;
                }
            }
        }
    }

    pub fn take_peaks(&mut self) -> (f32, f32) {
        let peaks = (self.peak_left, self.peak_right);
        self.peak_left = 0.0;
        self.peak_right = 0.0;
        peaks
    }

    /// The master's phase correlation since the last call (AA-02's running meter): the sum of left times right over
    /// the root of the product of their energies, +1 identical, 0 unrelated, -1 opposed; NaN with nothing playing.
    pub fn take_correlation(&mut self) -> f32 {
        let (lr, ll, rr) = std::mem::take(&mut self.corr);
        let d = (ll * rr).sqrt();
        if d > 1e-12 {
            (lr / d).clamp(-1.0, 1.0) as f32
        } else {
            f32::NAN
        }
    }

    /// Per-track peak metering. Each track's clips are summed into a meter scratch, so overlapping clips
    /// are measured together as the track plays them (post track gain and pan, before any bus). The pass
    /// never writes to the output, so the rendered audio is unchanged by metering.
    fn meter_tracks(&mut self, from: u64, n: usize) {
        let count = self.clips.iter().map(|c| c.track).max().unwrap_or(0) as usize;
        if count == 0 || n == 0 {
            return;
        }
        if self.track_peaks.len() <= count {
            self.track_peaks.resize(count + 1, (0.0, 0.0));
        }
        self.ensure_order();
        let to = from + n as u64;
        let mut meter_left = std::mem::take(&mut self.meter_left);
        let mut meter_right = std::mem::take(&mut self.meter_right);
        if meter_left.len() < n {
            meter_left.resize(n, 0.0);
            meter_right.resize(n, 0.0);
        }
        let mut meter_fx = std::mem::take(&mut self.meter_fx);
        let order = std::mem::take(&mut self.order);
        let mut i = 0;
        while i < order.len() {
            let track = self.clips[order[i]].track;
            let mut j = i;
            while j < order.len() && self.clips[order[j]].track == track {
                j += 1;
            }
            let run = &order[i..j];
            if run.iter().any(|&k| {
                let c = &self.clips[k];
                c.start < to && c.start + c.length > from
            }) {
                meter_left[..n].fill(0.0);
                meter_right[..n].fill(0.0);
                for &k in run {
                    self.mix_one(&mut meter_fx, &mut meter_left[..n], &mut meter_right[..n], from, to, k, false);
                }
                let peak = &mut self.track_peaks[track as usize];
                for s in 0..n {
                    peak.0 = peak.0.max(meter_left[s].abs());
                    peak.1 = peak.1.max(meter_right[s].abs());
                }
            }
            i = j;
        }
        self.order = order;
        self.meter_fx = meter_fx;
        self.meter_left = meter_left;
        self.meter_right = meter_right;
    }

    /// Writes (left, right) peaks for tracks 1..=count into `out` as pairs, resets them, and returns
    /// how many tracks were written (at most `out.len() / 2`).
    pub fn take_track_peaks(&mut self, out: &mut [f32]) -> usize {
        let count = self.track_peaks.len().saturating_sub(1).min(out.len() / 2);
        for t in 0..count {
            let peak = &mut self.track_peaks[t + 1];
            out[2 * t] = peak.0;
            out[2 * t + 1] = peak.1;
            *peak = (0.0, 0.0);
        }
        count
    }

    /// Writes (left, right) peaks for each bus, in the order the buses were added, into `out` as pairs,
    /// resets them, and returns how many buses were written (at most `out.len() / 2`).
    pub fn take_bus_peaks(&mut self, out: &mut [f32]) -> usize {
        let count = self.bus_peaks.len().min(out.len() / 2);
        for b in 0..count {
            out[2 * b] = self.bus_peaks[b].0;
            out[2 * b + 1] = self.bus_peaks[b].1;
            self.bus_peaks[b] = (0.0, 0.0);
        }
        count
    }

    /// Starts a fresh live loudness measurement of the master output at `rate`.
    pub fn reset_loudness(&mut self, rate: u32) {
        self.loudness = Some(crate::loudness::LiveLoudness::new(rate));
    }

    /// Momentary, short-term and integrated loudness of the master output since the last reset.
    pub fn loudness(&self) -> (Option<f64>, Option<f64>, Option<f64>) {
        match &self.loudness {
            Some(m) => (m.momentary(), m.short_term(), m.integrated()),
            None => (None, None, None),
        }
    }
}

/// AP-05: a windowed source's state: its true length, the ring's length, and the contiguous range [lo, hi) it holds.
#[derive(Debug, Clone, Copy, Default)]
pub struct SourceWindow {
    pub total: usize,
    pub len: usize,
    pub lo: usize,
    pub hi: usize,
}

/// The pages a source of `alloc_source_pages` holds: each page's slot in its buffer, and the slots not in use.
#[derive(Debug, Clone, Default)]
struct SourcePages {
    page: usize,
    slot: Vec<Option<usize>>,
    free: Vec<usize>,
}

impl SourcePages {
    fn at(&self, frame: usize) -> Option<usize> {
        Some(self.slot.get(frame / self.page).copied()?? * self.page + frame % self.page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn g6(g: [f32; 6]) -> Option<[f32; crate::layout::MAX_CH]> {
        let mut out = [0.0f32; crate::layout::MAX_CH];
        out[..6].copy_from_slice(&g);
        Some(out)
    }

    /// AP-05: a windowed source plays the range it holds (through its ring) and silence elsewhere, its oldest frames
    /// giving way as writes carry on, a jump starting a fresh range, and its true length still ending the clip.
    #[test]
    fn a_windowed_source_plays_the_range_it_holds() {
        let mut p = Player::new();
        p.set_rate(48000.0);
        p.alloc_source_window(1, 48000, 1, 10_000, 1000);
        assert_eq!(p.sources[&1].frames(), 1000, "only the window is held");
        let ramp = |from: usize, n: usize| -> Vec<f32> { (from..from + n).map(|f| f as f32 / 10_000.0).collect() };
        for start in (0..2500).step_by(500) {
            assert_eq!(p.write_source(1, start, &ramp(start, 500)), 500);
        }
        p.add_clip(PlayClip { source: 1, start: 0, source_in: 0, length: 10_000, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 1, gain_env: 0, pan_env: 0 });
        let play = |p: &mut Player, n: usize| {
            p.seek(0);
            let (mut l, mut r) = (vec![0f32; n], vec![0f32; n]);
            for (a, b) in l.chunks_mut(128).zip(r.chunks_mut(128)) {
                p.render(a, b);
            }
            (l, r)
        };
        let (l, r) = play(&mut p, 3000);
        let g = pan_gains(0.0).0;
        // frames 1500..2500 held (the last 1000 written), 0..1500 given way, 2500.. not yet written
        assert!(l[..1500].iter().all(|v| *v == 0.0), "the frames that gave way are silent");
        assert!((1500..2500).all(|f| (l[f] - f as f32 / 10_000.0 * g).abs() < 1e-6), "the held range plays");
        assert!(l[2500..].iter().all(|v| *v == 0.0) && l == r, "not yet written is silent");
        // a jump (a seek) starts a fresh range there
        assert_eq!(p.write_source(1, 7000, &ramp(7000, 500)), 500);
        let (l, _) = play(&mut p, 10_000);
        assert!(l[1500..2500].iter().all(|v| *v == 0.0), "the old range is gone after a jump");
        assert!((7000..7500).all(|f| (l[f] - f as f32 / 10_000.0 * g).abs() < 1e-6), "the fresh range plays");
        assert_eq!(p.write_source(1, 9800, &ramp(9800, 500)), 200, "writes stop at the true length");
    }

    #[test]
    fn a_streamed_source_plays_what_was_written_and_silence_elsewhere() {
        let mut p = Player::new();
        p.alloc_source(1, 48000, 2, 1000);
        // frames 100..300 written as left = 0.5, right = -0.25; a write past the end is clipped
        let chunk: Vec<f32> = (0..200).flat_map(|_| [0.5f32, -0.25]).collect();
        assert_eq!(p.write_source(1, 100, &chunk), 200);
        assert_eq!(p.write_source(1, 950, &chunk), 50);
        assert_eq!(p.write_source(1, 1000, &chunk), 0);
        assert_eq!(p.write_source(9, 0, &chunk), 0);
        let buf = &p.sources[&1];
        assert_eq!(buf.frames(), 1000);
        assert_eq!((buf.channels[0][99], buf.channels[0][100], buf.channels[0][299], buf.channels[0][300]), (0.0, 0.5, 0.5, 0.0));
        assert_eq!((buf.channels[1][100], buf.channels[1][999]), (-0.25, -0.25));
    }

    #[test]
    fn the_running_correlation_reads_identical_inverted_unrelated_and_silent_channels() {
        let render_pair = |left: Vec<f32>, right: Vec<f32>| {
            let mut p = Player::new();
            p.set_rate(48000.0);
            p.alloc_source(1, 48000, 2, left.len());
            let inter: Vec<f32> = left.iter().zip(&right).flat_map(|(&l, &r)| [l, r]).collect();
            p.write_source(1, 0, &inter);
            p.add_clip(PlayClip { source: 1, start: 0, source_in: 0, length: left.len() as u64, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 1, gain_env: 0, pan_env: 0 });
            let (mut l, mut r) = (vec![0f32; left.len()], vec![0f32; left.len()]);
            p.render(&mut l, &mut r);
            let first = p.take_correlation();
            (first, p.take_correlation())
        };
        let tone: Vec<f32> = (0..4800).map(|i| 0.5 * (i as f32 * 0.05).sin()).collect();
        let inverted: Vec<f32> = tone.iter().map(|v| -v).collect();
        let (same, again) = render_pair(tone.clone(), tone.clone());
        assert!((same - 1.0).abs() < 1e-4, "identical {same}");
        assert!(again.is_nan(), "the sums reset after a read: {again}");
        let (opposed, _) = render_pair(tone.clone(), inverted);
        assert!((opposed + 1.0).abs() < 1e-4, "inverted {opposed}");
        let mut seed = 12345u32;
        let mut noise = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5
        };
        let a: Vec<f32> = (0..48000).map(|_| noise()).collect();
        let b: Vec<f32> = (0..48000).map(|_| noise()).collect();
        let (unrelated, _) = render_pair(a, b);
        assert!(unrelated.abs() < 0.05, "independent noise {unrelated}");
        let (silent, _) = render_pair(vec![0.0; 480], vec![0.0; 480]);
        assert!(silent.is_nan(), "silence {silent}");
    }

    fn tone_through_lowpass(automate: bool) -> (f32, f32) {
        tone_through(automate, 200.0)
    }

    fn tone_through(automate: bool, cutoff: f32) -> (f32, f32) {
        let mut p = Player::new();
        p.set_rate(48000.0);
        p.alloc_source(1, 48000, 1, 48000);
        let tone: Vec<f32> = (0..48000).map(|i| 0.5 * (2.0 * std::f32::consts::PI * 4000.0 * i as f32 / 48000.0).sin()).collect();
        p.write_source(1, 0, &tone);
        let env = p.add_envelope(&[(0, 200.0), (48000, 12000.0)], false);
        p.add_clip(PlayClip { source: 1, start: 0, source_in: 0, length: 48000, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 1, gain_env: 0, pan_env: 0 });
        assert!(p.add_clip_fx(crate::fx::LOWPASS, cutoff, 0.0, 0.707));
        if automate {
            assert!(p.add_clip_fx_auto(0, 0, env));
        }
        let (mut l, mut r) = (vec![0f32; 48000], vec![0f32; 48000]);
        p.render(&mut l, &mut r);
        let rms = |s: &[f32]| (s.iter().map(|v| v * v).sum::<f32>() / s.len() as f32).sqrt();
        (rms(&l[2400..7200]), rms(&l[40800..45600]))
    }

    #[test]
    fn an_automated_cutoff_opens_the_filter_over_time() {
        let (early, late) = tone_through_lowpass(true);
        let (still_early, still_late) = tone_through_lowpass(false);
        // the cutoff passes 200 Hz to 12 kHz in a second: the 4 kHz tone is cut early and passes late
        // late in the sweep the cutoff is near 12 kHz: the 4 kHz tone passes almost whole (unfiltered RMS 0.354)
        assert!(late > 0.33, "automated late level {late}");
        // early (0.05 to 0.15 s) the cutoff runs about 790 to 1970 Hz: the level matches a fixed filter at the
        // envelope's mean there, 1385 Hz, so the filter follows the envelope rather than merely changing
        let (fixed_at_mean, _) = tone_through(false, 1385.0);
        assert!(early > 0.6 * fixed_at_mean && early < 1.6 * fixed_at_mean, "automated early {early}, fixed at 1385 Hz {fixed_at_mean}");
        assert!(late > 5.0 * early, "automated: early {early}, late {late}");
        // the same filter without automation stays at 200 Hz and keeps the tone cut throughout
        assert!(still_late < 0.02 && still_early < 0.02, "fixed: {still_early} {still_late}");
    }

    /// PT-33: a clip's own compressor stage, after a filter in the same chain, brings a loud clip down by about what
    /// its threshold and ratio predict, and a 4 kHz lowpass ahead of it still cuts a 10 kHz tone.
    fn clip_level(freq: f32, filter: bool, comp: bool) -> f32 {
        let mut p = Player::new();
        p.set_rate(48000.0);
        p.alloc_source(1, 48000, 1, 48000);
        let tone: Vec<f32> = (0..48000).map(|i| 0.5 * (2.0 * std::f32::consts::PI * freq * i as f32 / 48000.0).sin()).collect();
        p.write_source(1, 0, &tone);
        p.add_clip(PlayClip { source: 1, start: 0, source_in: 0, length: 48000, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 1, gain_env: 0, pan_env: 0 });
        if filter {
            assert!(p.add_clip_fx(crate::fx::LOWPASS, 4000.0, 0.0, 0.707));
        }
        if comp {
            assert!(p.add_clip_comp(-20.0, 4.0, 5.0, 100.0, 0.0));
        }
        let (mut l, mut r) = (vec![0f32; 48000], vec![0f32; 48000]);
        p.render(&mut l, &mut r);
        let s = &l[24000..48000];
        (s.iter().map(|v| v * v).sum::<f32>() / s.len() as f32).sqrt()
    }

    #[test]
    fn a_clip_compressor_brings_a_loud_clip_down_after_its_filters() {
        let drop = 20.0 * (clip_level(440.0, true, false) / clip_level(440.0, true, true)).log10();
        // a -9 dBFS RMS tone over a -20 dB threshold at 4:1 comes down by several dB (8.25 for an RMS detector)
        assert!(drop > 4.0 && drop < 12.0, "the clip compressor took {drop} dB");
        // the lowpass comes first: it cuts a 10 kHz tone below the threshold, so the compressor after it changes nothing
        // (run first, the compressor would have taken the full-level tone down too)
        let (filtered, both, open) = (clip_level(10000.0, true, false), clip_level(10000.0, true, true), clip_level(10000.0, false, false));
        assert!(filtered < 0.25 * open, "the lowpass did not cut: {filtered} against {open}");
        assert!((20.0 * (both / filtered).log10()).abs() < 0.5, "the compressor acted on the filtered tone: {both} against {filtered}");
        // an automation for a stage or parameter that does not exist is refused
        let mut p = Player::new();
        let env = p.add_envelope(&[(0, 1.0)], false);
        p.add_clip(PlayClip { source: 1, start: 0, source_in: 0, length: 10, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 1, gain_env: 0, pan_env: 0 });
        assert!(!p.add_clip_fx_auto(0, 0, env));
        assert!(p.add_clip_fx(crate::fx::PEAK, 1000.0, 6.0, 1.0));
        assert!(!p.add_clip_fx_auto(0, 3, env) && !p.add_clip_fx_auto(0, 1, 7) && p.add_clip_fx_auto(0, 1, env));
    }

    /// PT-38, AA-11: the six-channel bus puts a clip placed at C on C alone, an unplaced clip on L and R as its stereo
    /// image, an LFE placement through the 120 Hz low-pass, and the master fader on all six; the stereo render of the
    /// same session is not touched.
    #[test]
    fn the_six_channel_bus_places_each_clip_and_applies_the_master_to_all_six() {
        let rate = 48000usize;
        let tone = |hz: f32| (0..rate).map(|i| 0.25 * (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin()).collect::<Vec<f32>>();
        let mut p = Player::new();
        p.set_rate(rate as f32);
        for (id, hz) in [(1u32, 1000.0f32), (2, 330.0), (3, 50.0)] {
            p.load_source(id, AudioBuffer { sample_rate: rate as u32, channels: vec![tone(hz)] });
            p.add_clip(PlayClip { source: id, start: 0, source_in: 0, length: rate as u64, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 0, gain_env: 0, pan_env: 0 });
        }
        p.set_master_db(-6.0);
        p.set_place_gains(&[g6([0.0, 0.0, 1.0, 0.0, 0.0, 0.0]), None, g6([0.0, 0.0, 0.0, 1.0, 0.0, 0.0])]);
        let mut chans: Vec<Vec<f32>> = (0..6).map(|_| vec![0.0f32; rate]).collect();
        let [c0, c1, c2, c3, c4, c5] = &mut chans[..] else { unreachable!() };
        let mut out: [&mut [f32]; 6] = [&mut c0[..], &mut c1[..], &mut c2[..], &mut c3[..], &mut c4[..], &mut c5[..]];
        p.render_surround(&mut out);
        let g = 10f32.powf(-6.0 / 20.0);
        let worst = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
        let (c1k, c330, c50) = (tone(1000.0), tone(330.0), tone(50.0));
        let scaled = |t: &[f32]| t.iter().map(|v| v * g).collect::<Vec<f32>>();
        assert!(worst(&chans[2], &scaled(&c1k)) < 1e-6, "C holds the clip placed there, at the master gain");
        assert!(worst(&chans[0], &scaled(&c330)) < 1e-6 && worst(&chans[1], &scaled(&c330)) < 1e-6, "L and R hold the unplaced clip");
        assert!(chans[4].iter().chain(&chans[5]).all(|v| *v == 0.0), "the surrounds stay silent");
        let level = |x: &[f32]| (x[rate / 2..].iter().map(|v| v * v).sum::<f32>() / (rate / 2) as f32).sqrt();
        let lfe_db = 20.0 * (level(&chans[3]) / level(&scaled(&c50))).log10();
        assert!(lfe_db.abs() < 0.2, "the LFE carries the 50 Hz placement within 0.2 dB ({lfe_db:.3})");
        let peaks = p.take_peaks_51();
        assert!((peaks[2] - 0.25 * g).abs() < 1e-4 && peaks[4] == 0.0, "the six peaks follow the channels");
    }

    /// The fold mode: the stereo render is the six-channel bus folded by ITU-R BS.775 (Lo = L + 0.707 C + 0.707 Ls,
    /// Ro likewise), sample for sample, and both the six peaks and the stereo peaks are kept.
    #[test]
    fn the_fold_mode_plays_the_six_channel_bus_folded_to_stereo() {
        let rate = 48000usize;
        let tone = |hz: f32| (0..rate).map(|i| 0.25 * (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin()).collect::<Vec<f32>>();
        let session = || {
            let mut p = Player::new();
            p.set_rate(rate as f32);
            for (id, hz) in [(1u32, 1000.0f32), (2, 330.0), (3, 3000.0)] {
                p.load_source(id, AudioBuffer { sample_rate: rate as u32, channels: vec![tone(hz)] });
                p.add_clip(PlayClip { source: id, start: 0, source_in: 0, length: rate as u64, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 0, gain_env: 0, pan_env: 0 });
            }
            p.set_place_gains(&[g6([0.0, 0.0, 1.0, 0.0, 0.0, 0.0]), None, g6([0.0, 0.0, 0.0, 0.0, 1.0, 0.0])]);
            p
        };
        let mut six = session();
        let mut chans: Vec<Vec<f32>> = (0..6).map(|_| vec![0.0f32; rate]).collect();
        {
            let [c0, c1, c2, c3, c4, c5] = &mut chans[..] else { unreachable!() };
            let mut out: [&mut [f32]; 6] = [&mut c0[..], &mut c1[..], &mut c2[..], &mut c3[..], &mut c4[..], &mut c5[..]];
            for start in (0..rate).step_by(128) {
                let end = (start + 128).min(rate);
                let [o0, o1, o2, o3, o4, o5] = &mut out;
                let mut block: [&mut [f32]; 6] = [&mut o0[start..end], &mut o1[start..end], &mut o2[start..end], &mut o3[start..end], &mut o4[start..end], &mut o5[start..end]];
                six.render_surround(&mut block);
            }
        }
        let mut folded = session();
        folded.set_fold_51(true);
        let (mut left, mut right) = (vec![0.0f32; rate], vec![0.0f32; rate]);
        for (l, r) in left.chunks_mut(128).zip(right.chunks_mut(128)) {
            folded.render(l, r);
        }
        let k = std::f32::consts::FRAC_1_SQRT_2;
        let worst = (0..rate).map(|i| (left[i] - (chans[0][i] + k * chans[2][i] + k * chans[4][i])).abs().max((right[i] - (chans[1][i] + k * chans[2][i] + k * chans[5][i])).abs())).fold(0.0f32, f32::max);
        assert!(worst < 1e-6, "the fold equals the ITU fold of the six-channel bus ({worst})");
        let six_peaks = folded.take_peaks_51();
        assert!(six_peaks[2] > 0.24 && six_peaks[4] > 0.24 && six_peaks[5] == 0.0, "the six peaks are kept while folding");
        let (pl, pr) = folded.take_peaks();
        assert!(pl > 0.0 && pr > 0.0, "the stereo peaks are taken on the fold");
    }

    /// PT-42: in first-order ambisonics (AmbiX: W Y Z X, SN3D) a source to the left lands in W and Y, one overhead
    /// in W and Z, an unplaced one straight ahead in W and X with no low-pass on X; folded, the left source is heard
    /// on the left alone (the right cardioid's null faces it) and the overhead and front ones evenly.
    #[test]
    fn the_ambisonic_format_encodes_by_direction_and_folds_through_two_cardioids() {
        let rate = 48000usize;
        let tone = |hz: f32| (0..rate).map(|i| 0.25 * (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin()).collect::<Vec<f32>>();
        let session = |fold: bool| {
            let mut p = Player::new();
            p.set_rate(rate as f32);
            for (id, hz) in [(1u32, 1000.0f32), (2, 330.0), (3, 3000.0)] {
                p.load_source(id, AudioBuffer { sample_rate: rate as u32, channels: vec![tone(hz)] });
                p.add_clip(PlayClip { source: id, start: 0, source_in: 0, length: rate as u64, gain: 1.0, pan: 0.0, fade_in: 0, fade_out: 0, fade_shape: 0, bus: 0, track: 0, gain_env: 0, pan_env: 0 });
            }
            p.set_surround_format(SURROUND_FOA);
            p.set_place_gains(&[g6([1.0, 1.0, 0.0, 0.0, 0.0, 0.0]), None, g6([1.0, 0.0, 1.0, 0.0, 0.0, 0.0])]);
            p.set_fold_51(fold);
            p
        };
        let mut p = session(false);
        let mut chans: Vec<Vec<f32>> = (0..6).map(|_| vec![0.0f32; rate]).collect();
        {
            let [c0, c1, c2, c3, c4, c5] = &mut chans[..] else { unreachable!() };
            let mut out: [&mut [f32]; 6] = [&mut c0[..], &mut c1[..], &mut c2[..], &mut c3[..], &mut c4[..], &mut c5[..]];
            p.render_surround(&mut out);
        }
        let (a, b, c) = (tone(1000.0), tone(330.0), tone(3000.0));
        let worst = |x: &[f32], y: &dyn Fn(usize) -> f32| (0..rate).map(|i| (x[i] - y(i)).abs()).fold(0.0f32, f32::max);
        assert!(worst(&chans[0], &|i| a[i] + b[i] + c[i]) < 1e-6, "W holds every source at its level");
        assert!(worst(&chans[1], &|i| a[i]) < 1e-6, "Y holds the source to the left");
        assert!(worst(&chans[2], &|i| c[i]) < 1e-6, "Z holds the source overhead");
        assert!(worst(&chans[3], &|i| b[i]) < 1e-6, "X holds the unplaced source ahead, not low-passed");
        assert!(chans[4].iter().chain(&chans[5]).all(|v| *v == 0.0), "the last two slots stay empty");
        let mut folded = session(true);
        let (mut left, mut right) = (vec![0.0f32; rate], vec![0.0f32; rate]);
        folded.render(&mut left, &mut right);
        assert!(worst(&left, &|i| a[i] + 0.5 * b[i] + 0.5 * c[i]) < 1e-6, "the left cardioid hears the left source whole, the others at half");
        assert!(worst(&right, &|i| 0.5 * b[i] + 0.5 * c[i]) < 1e-6, "the right cardioid's null faces the left source");
    }

    /// AU-37: a note played live through the player lands in both channels exactly as the synth renders it, and
    /// releasing every note leaves silence once the release has run out.
    #[test]
    fn a_live_note_plays_through_the_player_as_the_synth_renders_it() {
        let rate = 48000usize;
        let mut p = Player::new();
        p.set_rate(rate as f32);
        p.live_note(69, 127);
        let (mut left, mut right) = (vec![0.0f32; rate / 2], vec![0.0f32; rate / 2]);
        for (l, r) in left.chunks_mut(128).zip(right.chunks_mut(128)) {
            p.render(l, r);
        }
        p.live_note(69, 0);
        let mut tail = (vec![0.0f32; rate / 2], vec![0.0f32; rate / 2]);
        for (l, r) in tail.0.chunks_mut(128).zip(tail.1.chunks_mut(128)) {
            p.render(l, r);
        }
        let note = [crate::synth::Note { start: 0, length: (rate / 2) as u64, pitch: 69, velocity: 127 }];
        let want = crate::synth::render(&note, rate as u32, &crate::synth::Patch::default());
        let got: Vec<f32> = left.iter().chain(&tail.0).copied().collect();
        assert!(got[..want.len()] == want[..], "the live note equals the synth's render of it");
        assert!(left == right && tail.0 == tail.1, "mono into both channels");
        assert!(got[want.len()..].iter().all(|v| *v == 0.0), "silent after the release");
        p.live_note(60, 90);
        p.live_all_off();
        let mut after = (vec![0.0f32; rate], vec![0.0f32; rate]);
        p.render(&mut after.0, &mut after.1);
        assert!(after.0[rate / 2..].iter().all(|v| *v == 0.0), "all-off releases a held note");
    }

    /// AU-37: with the transport stopped, the idle render plays a live note as the synth renders it, through the
    /// master fader, without moving the position; with nothing sounding it gives silence.
    #[test]
    fn the_idle_render_plays_live_notes_with_the_transport_stopped() {
        let rate = 48000usize;
        let mut p = Player::new();
        p.set_rate(rate as f32);
        p.set_master_db(-6.0);
        let start = p.position();
        p.live_note(64, 100);
        let (mut left, mut right) = (vec![0.0f32; rate / 4], vec![0.0f32; rate / 4]);
        for (l, r) in left.chunks_mut(128).zip(right.chunks_mut(128)) {
            p.render_idle(l, r);
        }
        let note = [crate::synth::Note { start: 0, length: rate as u64, pitch: 64, velocity: 100 }];
        let want = crate::synth::render(&note, rate as u32, &crate::synth::Patch::default());
        let g = 10f32.powf(-6.0 / 20.0);
        let worst = left.iter().zip(&want).map(|(a, b)| (a - b * g).abs()).fold(0.0f32, f32::max);
        assert!(worst < 1e-6 && left == right, "the live note through the master fader ({worst})");
        assert_eq!(p.position(), start, "the position does not move while stopped");
        p.live_all_off();
        let mut tail = (vec![0.0f32; rate], vec![0.0f32; rate]);
        p.render_idle(&mut tail.0, &mut tail.1);
        assert_eq!(p.live_sounding(), 0, "the released voice is gone");
        let mut quiet = (vec![1.0f32; 256], vec![1.0f32; 256]);
        p.render_idle(&mut quiet.0, &mut quiet.1);
        assert!(quiet.0.iter().chain(&quiet.1).all(|v| *v == 0.0), "silence with nothing sounding");
    }
}
