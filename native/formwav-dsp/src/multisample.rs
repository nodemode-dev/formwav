//! The multi-sample sampler (issue #34, v2.38.0): samples laid over key zones and velocity layers, each re-pitched from
//! its root key (and a tuning in cents), looped where it has a loop, under one attack and release. Every zone a note
//! falls in sounds (a SoundFont stacks its zones the same way), so layers that overlap play together.

use crate::synth::{Expression, Note};

/// One sample and where it plays.
#[derive(Clone, Debug, Default)]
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
}

impl Zone {
    fn plays(&self, note: &Note) -> bool {
        (self.lo..=self.hi).contains(&note.pitch) && (self.vel_lo..=self.vel_hi).contains(&note.velocity)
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
    let rate_f = rate.max(1) as f64;
    let rel = (release.max(0.0) as f64 * rate_f).ceil() as u64 + 1;
    let att = (attack.max(0.0) as f64 * rate_f).max(1.0);
    let total = notes.iter().map(|n| n.start + n.length + rel).max().unwrap_or(0) as usize;
    let mut out = vec![0f64; total];
    for note in notes.iter().filter(|n| n.velocity > 0 && n.length > 0) {
        for zone in zones.iter().filter(|z| z.plays(note) && z.sample.len() > 1) {
            let step = 2f64.powf((note.pitch as f64 - zone.root as f64 + zone.tune as f64 / 100.0) / 12.0) * zone.sample_rate.max(1) as f64 / rate_f;
            let level = zone.gain as f64 * note.velocity.min(127) as f64 / 127.0;
            let lp = zone.looped();
            let mut pos = 0f64;
            for t in 0..note.length + rel {
                let at = (note.start + t) as usize;
                if at >= total {
                    break;
                }
                let held = t < note.length;
                if let Some((a, b)) = lp {
                    if pos >= b && (zone.loop_mode == 1 || held) {
                        pos = a + (pos - a) % (b - a);
                    }
                }
                let i = pos as usize;
                if i + 1 >= zone.sample.len() {
                    break;
                }
                let frac = pos - i as f64;
                let s = zone.sample[i] as f64 * (1.0 - frac) + zone.sample[i + 1] as f64 * frac;
                let env = (t as f64 / att).min(1.0) * if held { 1.0 } else { 1.0 - (t - note.length) as f64 / rel as f64 };
                out[at] += level * env * s;
                pos += step * if expression.is_empty() { 1.0 } else { expression.ratio(note.start + t, rate_f) };
            }
        }
    }
    out.into_iter().map(|v| v as f32).collect()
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
}
