//! The multi-sample sampler (issue #34, v2.38.0): samples laid over key zones and velocity layers, each re-pitched from
//! its root key (and a tuning in cents), looped where it has a loop, under one attack and release. Every zone a note
//! falls in sounds (a SoundFont stacks its zones the same way), so layers that overlap play together.

use std::sync::Arc;

use crate::synth::{Expression, Note};

/// One sample and where it plays.
#[derive(Clone, Debug)]
pub struct Zone {
    /// mono samples
    pub sample: Vec<f32>,
    pub sample_rate: u32,
    /// the key the sample sounds at as recorded
    pub root: u8,
    /// cents added to the pitch
    pub tune: f32,
    /// the keys it plays for, both included
    pub lo: u8,
    pub hi: u8,
    /// the velocities it plays for, both included
    pub vel_lo: u8,
    pub vel_hi: u8,
    /// the loop's first sample and the sample after its last, when it loops
    pub loop_range: Option<(usize, usize)>,
    /// 1 loops to the end of the sound, 3 loops while the key is held then plays on to the sample's end
    pub loop_mode: u8,
    /// linear gain
    pub gain: f32,
    /// the sample the note starts from
    pub offset: usize,
    /// the zone's own volume envelope (seconds, and sustain as a linear level); none takes the sampler's attack and
    /// release with no hold or decay
    pub envelope: Option<Envelope>,
    /// a low-pass at this many Hz when above 0, its resonance in dB, and how many cents it falls at velocity 0
    pub cutoff: f32,
    pub resonance: f32,
    pub vel_cutoff: f32,
    /// how far the level follows velocity, 0 to 1
    pub vel_track: f32,
    /// cents per key away from the root
    pub key_track: f32,
    /// plays when the note's random draw is in [lo, hi)
    pub rand: (f32, f32),
    /// round robin: plays on the `.1`th of every `.0` notes
    pub seq: (u32, u32),
    /// a note on this zone ends the voices whose `off_by` is its group
    pub group: u32,
    pub off_by: u32,
}

/// A zone's volume envelope: attack, hold, decay and release in seconds, sustain a linear level.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Envelope {
    pub attack: f32,
    pub hold: f32,
    pub decay: f32,
    pub sustain: f32,
    /// below 0 takes the sampler's release
    pub release: f32,
}

/// How many values `Zone::from_values` reads, in this order: root, tune, lo, hi, vel_lo, vel_hi, loop_start,
/// loop_end, loop_mode, gain (linear), offset, attack (below 0 for none of the zone's own), hold, decay, sustain,
/// release, cutoff, resonance, vel_cutoff, vel_track, key_track, rand_lo, rand_hi, seq_length, seq_position, group,
/// off_by. Missing values take their defaults.
pub const FIELDS: usize = 27;

impl Default for Zone {
    fn default() -> Zone {
        Zone::from_values(Vec::new(), 48000, &[])
    }
}

impl Zone {
    /// A zone of `sample` from the values in `FIELDS` order.
    pub fn from_values(sample: Vec<f32>, sample_rate: u32, v: &[f32]) -> Zone {
        let at = |i: usize, default: f32| v.get(i).copied().filter(|x| x.is_finite()).unwrap_or(default);
        let key = |i: usize, default: f32| at(i, default).round().clamp(0.0, 127.0) as u8;
        let whole = |i: usize| at(i, 0.0).max(0.0) as usize;
        let (loop_start, loop_end) = (whole(6), whole(7));
        let attack = at(11, -1.0);
        Zone {
            sample,
            sample_rate,
            root: key(0, 60.0),
            tune: at(1, 0.0),
            lo: key(2, 0.0),
            hi: key(3, 127.0),
            vel_lo: key(4, 0.0),
            vel_hi: key(5, 127.0),
            loop_range: (loop_end > loop_start).then_some((loop_start, loop_end)),
            loop_mode: at(8, 0.0) as u8,
            gain: at(9, 1.0).max(0.0),
            offset: whole(10),
            envelope: (attack >= 0.0).then(|| Envelope { attack, hold: at(12, 0.0).max(0.0), decay: at(13, 0.0).max(0.0), sustain: at(14, 1.0).clamp(0.0, 1.0), release: at(15, -1.0) }),
            cutoff: at(16, 0.0).max(0.0),
            resonance: at(17, 0.0).clamp(0.0, 40.0),
            vel_cutoff: at(18, 0.0),
            vel_track: at(19, 1.0).clamp(0.0, 1.0),
            key_track: at(20, 100.0),
            rand: (at(21, 0.0), at(22, 1.0)),
            seq: (at(23, 1.0).max(1.0) as u32, at(24, 1.0).max(1.0) as u32),
            group: at(25, 0.0).max(0.0) as u32,
            off_by: at(26, 0.0).max(0.0) as u32,
        }
    }

    fn plays(&self, pitch: u8, velocity: u8, draw: f32, count: u32) -> bool {
        (self.lo..=self.hi).contains(&pitch)
            && (self.vel_lo..=self.vel_hi).contains(&velocity)
            && draw >= self.rand.0
            && (draw < self.rand.1 || self.rand.1 >= 1.0)
            && count % self.seq.0.max(1) + 1 == self.seq.1
    }

    /// The loop, when it is usable (inside the sample and at least two samples long).
    fn looped(&self) -> Option<(f64, f64)> {
        let (a, b) = self.loop_range?;
        (self.loop_mode == 1 || self.loop_mode == 3).then_some(())?;
        (b <= self.sample.len() && a + 2 <= b).then_some((a as f64, b as f64))
    }
}

/// `notes` (mono) on `zones` at `rate`: each note's every zone, an attack of `attack` seconds and a release of
/// `release` seconds from the note's end, with the performance's bend.
pub fn render(notes: &[Note], rate: u32, zones: &[Zone], attack: f32, release: f32, expression: &Expression) -> Vec<f32> {
    let mut sampler = Sampler::new(Arc::new(zones.to_vec()), rate, attack, release);
    if !expression.is_empty() {
        sampler.expression = Some(expression.clone());
    }
    let mut events: Vec<(u64, bool, u8, u8)> = notes.iter().filter(|n| n.velocity > 0 && n.length > 0).flat_map(|n| [(n.start, true, n.pitch, n.velocity), (n.start + n.length, false, n.pitch, 0)]).collect();
    events.sort_by_key(|e| (e.0, e.1));
    let cap = events.last().map_or(0, |e| e.0) + 60 * rate.max(1) as u64;
    let mut out: Vec<f32> = Vec::new();
    let (mut at, mut next) = (0u64, 0usize);
    loop {
        while next < events.len() && events[next].0 == at {
            let (_, on, pitch, velocity) = events[next];
            if on {
                sampler.note_on(pitch, velocity)
            } else {
                sampler.note_off(pitch)
            }
            next += 1;
        }
        if next >= events.len() && sampler.sounding() == 0 || at >= cap {
            break;
        }
        let until = events.get(next).map_or(at + 256, |e| e.0).min(cap);
        let from = out.len();
        out.resize(from + (until - at) as usize, 0.0);
        sampler.render(&mut out[from..]);
        at = until;
    }
    out
}

/// The most voices that sound at once; the oldest released, then the oldest, gives way.
const VOICES: usize = 64;

#[derive(Clone, Debug)]
struct Voice {
    zone: usize,
    pitch: u8,
    pos: f64,
    step: f64,
    level: f64,
    /// frames since the note began, and the frame its key was let go (None while held)
    t: u64,
    released: Option<u64>,
    /// the envelope's level when the key was let go, and the release in frames
    from: f64,
    release: f64,
    /// the low-pass's coefficients and state (g 0 for none)
    g: f64,
    k: f64,
    ic1: f64,
    ic2: f64,
}

/// A sampler that plays live, note by note, and that `render` drives through a clip's notes, so the two sound the same.
#[derive(Clone, Debug)]
pub struct Sampler {
    zones: Arc<Vec<Zone>>,
    rate: f64,
    attack: f32,
    release: f32,
    voices: Vec<Voice>,
    bend: f64,
    modulation: f64,
    /// a rendering's performance, read at the sampler's own frame
    pub expression: Option<Expression>,
    frame: u64,
    count: u32,
    seed: u32,
}

impl Sampler {
    pub fn new(zones: Arc<Vec<Zone>>, rate: u32, attack: f32, release: f32) -> Sampler {
        Sampler { zones, rate: rate.max(1) as f64, attack: attack.max(0.0), release: release.max(0.0), voices: Vec::with_capacity(VOICES), bend: 0.0, modulation: 0.0, expression: None, frame: 0, count: 0, seed: 0x9E37_79B9 }
    }

    pub fn zones(&self) -> &Arc<Vec<Zone>> {
        &self.zones
    }

    /// Takes new zones, attack and release; sounding voices end, as their zones may be gone.
    pub fn set_zones(&mut self, zones: Arc<Vec<Zone>>, attack: f32, release: f32) {
        self.zones = zones;
        self.attack = attack.max(0.0);
        self.release = release.max(0.0);
        self.voices.clear();
    }

    pub fn set_bend(&mut self, semitones: f32) {
        self.bend = if semitones.is_finite() { semitones as f64 } else { 0.0 };
    }

    pub fn set_modulation(&mut self, depth: f32) {
        self.modulation = if depth.is_finite() { depth.clamp(0.0, 1.0) as f64 } else { 0.0 };
    }

    fn draw(&mut self) -> f32 {
        self.seed ^= self.seed << 13;
        self.seed ^= self.seed >> 17;
        self.seed ^= self.seed << 5;
        (self.seed >> 8) as f32 / (1u32 << 24) as f32
    }

    pub fn note_on(&mut self, pitch: u8, velocity: u8) {
        if velocity == 0 {
            return self.note_off(pitch);
        }
        let (draw, count) = (self.draw(), self.count);
        self.count = self.count.wrapping_add(1);
        let zones = self.zones.clone();
        for (index, zone) in zones.iter().enumerate().filter(|(_, z)| z.sample.len() > 1 && z.plays(pitch, velocity, draw, count)) {
            if zone.group != 0 {
                let rate = self.rate;
                for v in self.voices.iter_mut().filter(|v| zones[v.zone].off_by == zone.group && v.released.is_none()) {
                    v.from = envelope_level(&zones[v.zone], v.t, self.attack, rate);
                    v.released = Some(v.t);
                    v.release = 0.005 * rate;
                }
            }
            let step = 2f64.powf(((pitch as f64 - zone.root as f64) * zone.key_track as f64 + zone.tune as f64) / 1200.0) * zone.sample_rate.max(1) as f64 / self.rate;
            let v = velocity.min(127) as f64 / 127.0;
            let level = zone.gain as f64 * (1.0 - zone.vel_track as f64 + zone.vel_track as f64 * v);
            let release = zone.envelope.map_or(-1.0, |e| e.release);
            let release = if release >= 0.0 { release } else { self.release } as f64 * self.rate + 1.0;
            let (g, k) = if zone.cutoff > 0.0 {
                let hz = zone.cutoff as f64 * 2f64.powf(zone.vel_cutoff as f64 * (1.0 - v) / 1200.0);
                if hz < 0.45 * self.rate {
                    ((std::f64::consts::PI * hz.max(10.0) / self.rate).tan(), 1.0 / (std::f64::consts::FRAC_1_SQRT_2 * 10f64.powf(zone.resonance as f64 / 20.0)))
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            };
            let voice = Voice { zone: index, pitch, pos: zone.offset.min(zone.sample.len() - 1) as f64, step, level, t: 0, released: None, from: 1.0, release, g, k, ic1: 0.0, ic2: 0.0 };
            if self.voices.len() >= VOICES {
                let oldest = self.voices.iter().enumerate().max_by_key(|(_, v)| (v.released.is_some(), v.t)).map_or(0, |(i, _)| i);
                self.voices.swap_remove(oldest);
            }
            self.voices.push(voice);
        }
    }

    pub fn note_off(&mut self, pitch: u8) {
        let (zones, attack, rate) = (self.zones.clone(), self.attack, self.rate);
        for v in self.voices.iter_mut().filter(|v| v.pitch == pitch && v.released.is_none()) {
            v.from = envelope_level(&zones[v.zone], v.t, attack, rate);
            v.released = Some(v.t);
        }
    }

    pub fn all_off(&mut self) {
        for pitch in 0..=127 {
            self.note_off(pitch);
        }
    }

    /// Voices held or still releasing.
    pub fn sounding(&self) -> usize {
        self.voices.len()
    }

    /// Adds the voices into `out` (mono), one frame at a time.
    pub fn render(&mut self, out: &mut [f32]) {
        let zones = self.zones.clone();
        for s in out.iter_mut() {
            let ratio = match &self.expression {
                Some(e) => e.ratio(self.frame, self.rate),
                None if self.bend == 0.0 && self.modulation == 0.0 => 1.0,
                None => 2f64.powf((self.bend + crate::synth::vibrato(self.modulation, self.frame, self.rate)) / 12.0),
            };
            let mut sum = 0f64;
            let (attack, rate) = (self.attack, self.rate);
            self.voices.retain_mut(|v| {
                let zone = &zones[v.zone];
                let env = match v.released {
                    None => envelope_level(zone, v.t, attack, rate),
                    Some(at) => {
                        let gone = (v.t - at) as f64;
                        if gone >= v.release {
                            return false;
                        }
                        v.from * (1.0 - gone / v.release)
                    }
                };
                if let Some((a, b)) = zone.looped() {
                    if v.pos >= b && (zone.loop_mode == 1 || v.released.is_none()) {
                        v.pos = a + (v.pos - a) % (b - a);
                    }
                }
                let i = v.pos as usize;
                if i + 1 >= zone.sample.len() {
                    return false;
                }
                let frac = v.pos - i as f64;
                let mut x = zone.sample[i] as f64 * (1.0 - frac) + zone.sample[i + 1] as f64 * frac;
                if v.g > 0.0 {
                    let a1 = 1.0 / (1.0 + v.g * (v.g + v.k));
                    let v1 = a1 * (v.ic1 + v.g * (x - v.ic2));
                    let v2 = v.ic2 + v.g * v1;
                    v.ic1 = 2.0 * v1 - v.ic1;
                    v.ic2 = 2.0 * v2 - v.ic2;
                    x = v2;
                }
                sum += v.level * env * x;
                v.pos += v.step * ratio;
                v.t += 1;
                true
            });
            *s += sum as f32;
            self.frame += 1;
        }
    }
}

/// A held voice's envelope `t` frames into its note: the zone's own attack, hold, decay and sustain, or the sampler's
/// attack.
fn envelope_level(zone: &Zone, t: u64, attack: f32, rate: f64) -> f64 {
    let t = t as f64;
    match zone.envelope {
        None => (t / (attack as f64 * rate).max(1.0)).min(1.0),
        Some(e) => {
            let (a, h, d) = ((e.attack as f64 * rate).max(1.0), e.hold as f64 * rate, e.decay as f64 * rate);
            if t < a {
                t / a
            } else if t < a + h {
                1.0
            } else if d > 0.0 && t < a + h + d {
                1.0 - (1.0 - e.sustain as f64) * (t - a - h) / d
            } else {
                e.sustain as f64
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zone(lo: u8, hi: u8, vel_lo: u8, vel_hi: u8, value: f32) -> Zone {
        Zone { sample: vec![value; 48000], sample_rate: 48000, root: 60, lo, hi, vel_lo, vel_hi, gain: 1.0, ..Default::default() }
    }

    #[test]
    fn a_note_plays_the_zones_its_key_and_velocity_fall_in_and_a_loop_holds_while_the_key_is_down() {
        let zones = [zone(0, 59, 0, 127, 0.1), zone(60, 127, 0, 63, 0.2), zone(60, 127, 64, 127, 0.4)];
        let level = |pitch: u8, velocity: u8| {
            let out = render(&[Note { start: 0, length: 1000, pitch, velocity }], 48000, &zones, 0.0, 0.0, &Expression::default());
            out[500] as f64 / (velocity as f64 / 127.0)
        };
        assert!((level(48, 127) - 0.1).abs() < 1e-6);
        assert!((level(72, 40) - 0.2).abs() < 1e-6);
        assert!((level(72, 127) - 0.4).abs() < 1e-6);
        let short = Zone { sample: (0..100).map(|i| i as f32 / 100.0).collect(), loop_range: Some((40, 80)), loop_mode: 1, ..zone(0, 127, 0, 127, 0.0) };
        let held = render(&[Note { start: 0, length: 2000, pitch: 60, velocity: 127 }], 48000, std::slice::from_ref(&short), 0.0, 0.0, &Expression::default());
        assert!(held[1999] >= 0.39 && held[1999] < 0.8, "the loop keeps it sounding: {}", held[1999]);
        let unlooped = render(&[Note { start: 0, length: 2000, pitch: 60, velocity: 127 }], 48000, &[Zone { loop_mode: 0, ..short }], 0.0, 0.0, &Expression::default());
        assert_eq!(unlooped[1999], 0.0);
    }

    #[test]
    fn the_live_sampler_plays_what_a_rendering_plays_with_round_robin_and_a_choke() {
        let ramp: Vec<f32> = (0..48000).map(|i| ((i % 97) as f32 / 97.0) - 0.5).collect();
        let mut a = Zone { sample: ramp.clone(), seq: (2, 1), group: 1, cutoff: 2000.0, envelope: Some(Envelope { attack: 0.01, hold: 0.0, decay: 0.1, sustain: 0.5, release: 0.05 }), ..zone(0, 127, 0, 127, 0.0) };
        a.gain = 0.8;
        let b = Zone { sample: ramp, seq: (2, 2), off_by: 1, ..zone(0, 127, 0, 127, 0.0) };
        let zones = vec![a, b];
        let notes = [Note { start: 0, length: 9000, pitch: 64, velocity: 100 }, Note { start: 4000, length: 9000, pitch: 67, velocity: 90 }, Note { start: 7000, length: 3000, pitch: 60, velocity: 127 }];
        let rendered = render(&notes, 48000, &zones, 0.002, 0.2, &Expression::default());
        let mut live = Sampler::new(Arc::new(zones), 48000, 0.002, 0.2);
        let mut played = vec![0f32; rendered.len()];
        let mut events: Vec<(usize, bool, u8, u8)> = notes.iter().flat_map(|n| [(n.start as usize, true, n.pitch, n.velocity), ((n.start + n.length) as usize, false, n.pitch, 0)]).collect();
        events.sort_by_key(|e| (e.0, e.1));
        let mut at = 0;
        for (frame, on, pitch, velocity) in events {
            for chunk in played[at..frame].chunks_mut(128) {
                live.render(chunk);
            }
            at = frame;
            if on {
                live.note_on(pitch, velocity)
            } else {
                live.note_off(pitch)
            }
        }
        for chunk in played[at..].chunks_mut(128) {
            live.render(chunk);
        }
        assert_eq!(rendered, played);
        assert!(rendered[3000].abs() > 0.0, "the first note plays zone a");
        assert!(rendered[6000..7000].iter().any(|s| s.abs() > 0.0), "the second note plays zone b");
        assert!(rendered[7300..8900].iter().all(|s| s.abs() < 0.6), "the third note's zone a ends zone b's voice");
    }
}
