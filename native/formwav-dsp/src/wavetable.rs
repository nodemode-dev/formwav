//! The wavetable synth's tables (issue #34, v2.38.0): each a row of FRAMES single-cycle waves the position moves
//! through, every frame kept at LEVELS band limits so a note plays the frame with as many harmonics as fit under the
//! Nyquist frequency (no aliasing at any pitch). The frames are made once, the first time a table is played, by adding
//! harmonics from an integer-indexed sine table (exact, and fast enough to be unnoticed), and shared after that.

use std::sync::OnceLock;

/// Samples in one cycle.
pub const SIZE: usize = 2048;
/// Frames a table holds; the position moves through them.
pub const FRAMES: usize = 16;
/// Band limits per frame: level `l` holds the first `MAX_HARMONICS >> l` harmonics.
pub const LEVELS: usize = 8;
pub const MAX_HARMONICS: usize = 128;
/// The tables, by the number a track keeps: Basic, Pulse, Bright, Vocal.
pub const NAMES: [&str; 4] = ["Basic", "Pulse", "Bright", "Vocal"];

pub struct Table {
    /// FRAMES x LEVELS x SIZE samples, frame first.
    data: Vec<f32>,
}

/// A frame's harmonics as (sine amplitude, cosine amplitude), harmonic 1 first.
fn spectrum(table: usize, x: f64) -> Vec<(f64, f64)> {
    let x = x.clamp(0.0, 1.0);
    let sine = |h: usize| if h == 1 { 1.0 } else { 0.0 };
    let triangle = |h: usize| if h % 2 == 1 { (if (h / 2).is_multiple_of(2) { 1.0 } else { -1.0 }) / (h * h) as f64 } else { 0.0 };
    let saw = |h: usize| 1.0 / h as f64;
    let square = |h: usize| if h % 2 == 1 { 1.0 / h as f64 } else { 0.0 };
    (1..=MAX_HARMONICS)
        .map(|h| match table {
            // Basic: sine, then triangle, then saw, then square, each blended into the next
            0 => {
                let (a, b, t) = if x < 1.0 / 3.0 {
                    (sine(h), triangle(h), x * 3.0)
                } else if x < 2.0 / 3.0 {
                    (triangle(h), saw(h), x * 3.0 - 1.0)
                } else {
                    (saw(h), square(h), x * 3.0 - 2.0)
                };
                (a + (b - a) * t, 0.0)
            }
            // Pulse: the pulse's width from half the cycle down to a twentieth
            1 => {
                let w = 0.5 - 0.45 * x;
                (0.0, (std::f64::consts::PI * h as f64 * w).sin() / h as f64)
            }
            // Bright: harmonics falling as 1/h^2.5 at the start, 1/h^0.5 at the end
            2 => (1.0 / (h as f64).powf(2.5 - 2.0 * x), 0.0),
            // Vocal: a formant moving from the second harmonic up to the twenty-fourth, over a soft fundamental
            _ => {
                let c = 2.0 + 22.0 * x;
                let width = 0.3 * c + 1.0;
                ((-((h as f64 - c) / width).powi(2)).exp() + 0.3 / h as f64, 0.0)
            }
        })
        .collect()
}

fn build(table: usize) -> Table {
    let sin: Vec<f64> = (0..SIZE).map(|n| (std::f64::consts::TAU * n as f64 / SIZE as f64).sin()).collect();
    let mut data = vec![0f32; FRAMES * LEVELS * SIZE];
    for f in 0..FRAMES {
        let spec = spectrum(table, f as f64 / (FRAMES - 1) as f64);
        let mut levels = vec![vec![0f64; SIZE]; LEVELS];
        for (l, wave) in levels.iter_mut().enumerate() {
            let top = MAX_HARMONICS >> l;
            for (i, &(s, c)) in spec.iter().enumerate().take(top) {
                let h = i + 1;
                if s == 0.0 && c == 0.0 {
                    continue;
                }
                for (n, out) in wave.iter_mut().enumerate() {
                    let at = (h * n) % SIZE;
                    *out += s * sin[at] + c * sin[(at + SIZE / 4) % SIZE];
                }
            }
        }
        // every level of a frame at the scale that brings its fullest level to a peak of 1
        let peak = levels[0].iter().fold(0f64, |m, v| m.max(v.abs())).max(1e-9);
        for (l, wave) in levels.iter().enumerate() {
            let at = (f * LEVELS + l) * SIZE;
            for (n, v) in wave.iter().enumerate() {
                data[at + n] = (v / peak) as f32;
            }
        }
    }
    Table { data }
}

/// Table `index` (0 to 3), made the first time it is asked for.
pub fn table(index: usize) -> &'static Table {
    static TABLES: [OnceLock<Table>; 4] = [OnceLock::new(), OnceLock::new(), OnceLock::new(), OnceLock::new()];
    let i = index.min(TABLES.len() - 1);
    TABLES[i].get_or_init(|| build(i))
}

impl Table {
    /// The band limit for a note whose phase moves `dt` of a cycle a sample: the fullest level whose highest harmonic
    /// stays under 0.45 of the rate; None when even the fundamental would not.
    pub fn level_for(dt: f64) -> Option<usize> {
        if dt.is_nan() || dt <= 0.0 || dt >= 0.45 {
            return None;
        }
        let allowed = (0.45 / dt).floor() as usize;
        (0..LEVELS).find(|&l| (MAX_HARMONICS >> l) <= allowed)
    }

    /// The wave at `phase` (0 to 1) and `position` (0 to 1 through the frames) at band limit `level`: interpolated
    /// between samples and between the two frames either side of the position.
    pub fn sample(&self, phase: f64, position: f64, level: usize) -> f64 {
        let pos = position.clamp(0.0, 1.0) * (FRAMES - 1) as f64;
        let f0 = (pos.floor() as usize).min(FRAMES - 1);
        let f1 = (f0 + 1).min(FRAMES - 1);
        let ft = pos - f0 as f64;
        let x = phase.rem_euclid(1.0) * SIZE as f64;
        let i = (x as usize) % SIZE;
        let j = (i + 1) % SIZE;
        let t = x - x.floor();
        let read = |f: usize| {
            let at = (f * LEVELS + level.min(LEVELS - 1)) * SIZE;
            self.data[at + i] as f64 * (1.0 - t) + self.data[at + j] as f64 * t
        };
        let a = read(f0);
        if ft == 0.0 {
            a
        } else {
            a + (read(f1) - a) * ft
        }
    }
}
