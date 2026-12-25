use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;

use std::path::PathBuf;

use crate::peaks::{peak_pyramid, peak_pyramid_file, PeakLevel};
use crate::render::{PlayClip, Player};
use crate::wav::{decode_wav, probe_wav, probe_wav_file};

const RENDER_BLOCK: usize = 128;
/// How often a render looks for a plug-in that has stopped, in blocks (about 3 s of a mix at 48 kHz).
const CHECK_BLOCKS: usize = 1024;

type RenderClip = (u32, u64, u64, u64, f32, f32, u64, u64, u8, u32, u32, u32);

#[pyfunction]
#[pyo3(signature = (sources, clips, frames, buses, envelopes, master_db, rate = 48000.0, fx = Vec::new(), master_fx = Vec::new(), chains = Vec::new(), fx_auto = Vec::new(), comps = Vec::new(), places = Vec::new(), fold = false, surround_format = 0, processors = Vec::new(), bus_auto = Vec::new(), pan_law = 0, master_env = 0, bus_outs = Vec::new(), bus_places = Vec::new(), plugins = Vec::new(), keys = Vec::new()))]
#[allow(clippy::too_many_arguments)]
fn render<'py>(
    py: Python<'py>,
    sources: Vec<(u32, Bound<'py, PyBytes>)>,
    clips: Vec<RenderClip>,
    frames: usize,
    buses: Vec<(u32, f32, f32)>,
    envelopes: Vec<(Vec<(u64, f64)>, bool)>,
    master_db: f64,
    rate: f32,
    fx: Vec<(usize, u8, f32, f32, f32)>,
    master_fx: Vec<(u8, f32, f32, f32)>,
    chains: Vec<(u8, usize, u8, f32, f32, f32, f32, f32)>,
    fx_auto: Vec<(usize, usize, u8, u32)>,
    comps: Vec<(usize, usize, f32, f32, f32, f32, f32)>,
    places: Vec<(usize, [f32; 6])>,
    fold: bool,
    surround_format: u8,
    processors: Vec<String>,
    bus_auto: Vec<(usize, usize, u8, u32)>,
    pan_law: u8,
    master_env: u32,
    bus_outs: Vec<(u32, u32)>,
    bus_places: Vec<(u32, [f32; 6])>,
    // S17: the hosted plug-ins a bus stage of kind 21 names by its first value (path, saved state, values by id)
    plugins: Vec<(String, Option<Vec<u8>>, Vec<(u32, f64)>)>,
    // sidechains: (bus id, stage in its chain, key bus id; 0 for silence)
    keys: Vec<(u32, usize, u32)>,
) -> PyResult<(Bound<'py, PyBytes>, f32, f32)> {
    let sources: Vec<(u32, &[u8])> = sources.iter().map(|(id, bytes)| (*id, bytes.as_bytes())).collect();
    let (interleaved, left, right) = py
        .detach(|| mix(sources, clips, frames, buses, envelopes, master_db, rate, fx, master_fx, chains, fx_auto, comps, places, fold, surround_format, processors, bus_auto, pan_law, master_env, bus_outs, bus_places, plugins, keys))
        .map_err(PyValueError::new_err)?;
    Ok((PyBytes::new(py, &interleaved), left, right))
}

#[allow(clippy::too_many_arguments)]
fn mix(
    sources: Vec<(u32, &[u8])>,
    clips: Vec<RenderClip>,
    frames: usize,
    buses: Vec<(u32, f32, f32)>,
    envelopes: Vec<(Vec<(u64, f64)>, bool)>,
    master_db: f64,
    rate: f32,
    fx: Vec<(usize, u8, f32, f32, f32)>,
    master_fx: Vec<(u8, f32, f32, f32)>,
    chains: Vec<(u8, usize, u8, f32, f32, f32, f32, f32)>,
    fx_auto: Vec<(usize, usize, u8, u32)>,
    comps: Vec<(usize, usize, f32, f32, f32, f32, f32)>,
    places: Vec<(usize, [f32; 6])>,
    fold: bool,
    surround_format: u8,
    processors: Vec<String>,
    bus_auto: Vec<(usize, usize, u8, u32)>,
    pan_law: u8,
    master_env: u32,
    bus_outs: Vec<(u32, u32)>,
    bus_places: Vec<(u32, [f32; 6])>,
    plugins: Vec<(String, Option<Vec<u8>>, Vec<(u32, f64)>)>,
    keys: Vec<(u32, usize, u32)>,
) -> Result<(Vec<u8>, f32, f32), String> {
    let spec = |a: f32| processors.get(a as usize).map(String::as_str).unwrap_or("");
    let n_clips = clips.len();
    let mut player = Player::new();
    player.set_master_db(master_db);
    player.set_rate(rate);
    player.set_pan_law(pan_law);
    for &(kind, freq, gain_db, q) in &master_fx {
        player.add_master_fx(kind, freq, gain_db, q);
    }
    for (id, bytes) in &sources {
        let buf = decode_wav(bytes).map_err(|e| e.to_string())?;
        player.load_source(*id, buf);
    }
    for (points, db) in &envelopes {
        player.add_envelope(points, *db);
    }
    player.set_master_envelope(master_env);
    for (index, (source, start, source_in, length, gain, pan, fade_in, fade_out, fade_shape, bus, gain_env, pan_env)) in clips.into_iter().enumerate() {
        player.add_clip(PlayClip { source, start, source_in, length, gain, pan, fade_in, fade_out, fade_shape, bus, track: 0, gain_env, pan_env });
        // PT-33: the clip's own compressor, if any, after `at` of its filters (its own EQ, ahead of its track's)
        let comp = comps.iter().find(|c| c.0 == index);
        let mut added = 0usize;
        for &(_, kind, freq, gain_db, q) in fx.iter().filter(|f| f.0 == index) {
            if let Some(&(_, at, t, r, a, rel, m)) = comp {
                if added == at {
                    player.add_clip_comp(t, r, a, rel, m);
                }
            }
            player.add_clip_fx(kind, freq, gain_db, q);
            added += 1;
        }
        if let Some(&(_, at, t, r, a, rel, m)) = comp {
            if at >= added {
                player.add_clip_comp(t, r, a, rel, m);
            }
        }
        for &(_, stage, param, envelope) in fx_auto.iter().filter(|a| a.0 == index) {
            player.add_clip_fx_auto(stage, param, envelope);
        }
    }
    for (index, (id, gain, pan)) in buses.into_iter().enumerate() {
        player.add_bus(crate::render::Bus { id, gain, pan });
        for &(_, _, kind, a, b, c, d, e) in chains.iter().filter(|s| s.0 == 1 && s.1 == index) {
            if kind == crate::fx::PROCESSOR {
                player.add_bus_processor(spec(a));
            } else if kind == crate::fx::HOSTED {
                // S17: the plug-in live in this render as in native playback, so the export is what plays
                let Some((path, state, values)) = plugins.get(a as usize) else { continue };
                #[cfg(feature = "native")]
                {
                    let made = crate::helper::open_insert(path, rate, state.as_deref(), values, false).map_err(|e| format!("{path}: {e}"))?;
                    player.add_bus_insert(made);
                }
                #[cfg(not(feature = "native"))]
                {
                    let _ = (state, values);
                    return Err(format!("{path}: this core was built without plug-in hosting"));
                }
            } else {
                player.add_bus_stage(kind, a, b, c, d, e);
            }
        }
        for &(_, stage, param, envelope) in bus_auto.iter().filter(|x| x.0 == index) {
            player.add_bus_fx_auto(stage, param, envelope);
        }
    }
    for &(id, out) in &bus_outs {
        player.set_bus_out(id, out);
    }
    for &(id, stage, key) in &keys {
        player.set_stage_key(id, stage, key);
    }
    for &(_, _, kind, a, b, c, d, e) in chains.iter().filter(|s| s.0 == 2) {
        if kind == crate::fx::PROCESSOR {
            player.add_master_processor(spec(a));
        } else {
            player.add_master_stage(kind, a, b, c, d, e);
        }
    }
    if !places.is_empty() {
        // PT-38, AA-11, S16: a surround mix through the master bus in the layout's channel order; each record is the
        // place (x, y, divergence, centre percent, elevation, LFE send in dB), the core computing the gains; the two
        // peaks returned are L's and R's, the engine reading every channel from the samples
        let mut per_clip: Vec<Option<crate::pan::Place>> = vec![None; n_clips];
        for (index, record) in &places {
            if *index < n_clips {
                per_clip[*index] = Some(crate::pan::Place::from_record(record));
            }
        }
        player.set_surround_layout(surround_format);
        player.set_places(&per_clip);
        let on_buses: Vec<(u32, crate::pan::Place)> = bus_places.iter().map(|(id, r)| (*id, crate::pan::Place::from_record(r))).collect();
        player.set_bus_places(&on_buses);
        if fold {
            // the stereo mix heard as the 5.1 bus folded to stereo, as playback hears it: the stereo render below folds
            player.set_fold_51(true);
        }
    }
    if !places.is_empty() && !fold {
        let nch = player.surround_channels();
        let mut chans: Vec<Vec<f32>> = (0..nch).map(|_| vec![0.0f32; frames]).collect();
        let mut at = 0;
        while at < frames {
            if at % (RENDER_BLOCK * CHECK_BLOCKS) == 0 {
                still_whole(&mut player)?;
            }
            let end = (at + RENDER_BLOCK).min(frames);
            let mut block: Vec<&mut [f32]> = chans.iter_mut().map(|c| &mut c[at..end]).collect();
            player.render_surround(&mut block);
            at = end;
        }
        still_whole(&mut player)?;
        let (peaks, _) = player.take_peaks_surround();
        let mut interleaved = Vec::with_capacity(frames * 4 * nch);
        for i in 0..frames {
            for c in &chans {
                interleaved.extend_from_slice(&c[i].to_le_bytes());
            }
        }
        return Ok((interleaved, peaks[0], peaks[1]));
    }
    let mut left = vec![0.0f32; frames];
    let mut right = vec![0.0f32; frames];
    for (n, (l, r)) in left.chunks_mut(RENDER_BLOCK).zip(right.chunks_mut(RENDER_BLOCK)).enumerate() {
        if n % CHECK_BLOCKS == 0 {
            still_whole(&mut player)?;
        }
        player.render(l, r);
    }
    still_whole(&mut player)?;
    let (peak_left, peak_right) = player.take_peaks();
    let mut interleaved = Vec::with_capacity(frames * 8);
    for i in 0..frames {
        interleaved.extend_from_slice(&left[i].to_le_bytes());
        interleaved.extend_from_slice(&right[i].to_le_bytes());
    }
    Ok((interleaved, peak_left, peak_right))
}

/// An error naming the plug-in when an insert has stopped working: past that point the mix would lack it.
fn still_whole(player: &mut Player) -> Result<(), String> {
    match player.failed_insert() {
        Some(key) => Err(format!("{}: it stopped working during the render, so nothing was made; bypass it or try again", key.rsplit_once('|').map_or(key.as_str(), |(path, _)| path))),
        None => Ok(()),
    }
}

type LevelTuple<'py> = (u32, u16, usize, Bound<'py, PyBytes>);

/// v2.48.0: the key the native output knows a hosted insert by (its path, saved state and values), as `set_mix` makes it.
#[cfg(feature = "native")]
#[pyfunction]
#[pyo3(signature = (path, state, values))]
fn plugin_key(path: &str, state: Option<Vec<u8>>, values: Vec<(u32, f64)>) -> String {
    crate::plugin::key(path, state.as_deref(), &values)
}

#[pyfunction]
fn probe(data: &[u8]) -> PyResult<(u32, u16, u64, &'static str)> {
    let info = probe_wav(data).map_err(|e| PyValueError::new_err(e.to_string()))?;
    Ok((info.sample_rate, info.channels, info.frames, info.format.name()))
}

#[pyfunction]
#[pyo3(signature = (data, base = 256, factor = 4, min_blocks = 64))]
fn peaks<'py>(py: Python<'py>, data: &[u8], base: u32, factor: u32, min_blocks: usize) -> PyResult<Vec<LevelTuple<'py>>> {
    let levels = py.detach(|| decode_wav(data).map(|buf| peak_pyramid(&buf, base, factor, min_blocks)).map_err(|e| e.to_string())).map_err(PyValueError::new_err)?;
    Ok(level_tuples(py, levels))
}

/// `probe` for a file on disk, of which only the header is read.
#[pyfunction]
fn probe_file(path: PathBuf) -> PyResult<(u32, u16, u64, &'static str)> {
    let info = probe_wav_file(&path).map_err(PyValueError::new_err)?;
    Ok((info.sample_rate, info.channels, info.frames, info.format.name()))
}

/// `peaks` for a file on disk, read a block at a time.
#[pyfunction]
#[pyo3(signature = (path, base = 256, factor = 4, min_blocks = 64))]
fn peaks_file<'py>(py: Python<'py>, path: PathBuf, base: u32, factor: u32, min_blocks: usize) -> PyResult<Vec<LevelTuple<'py>>> {
    let levels = py.detach(|| peak_pyramid_file(&path, base, factor, min_blocks)).map_err(PyValueError::new_err)?;
    Ok(level_tuples(py, levels))
}

fn level_tuples<'py>(py: Python<'py>, levels: Vec<PeakLevel>) -> Vec<LevelTuple<'py>> {
    levels
        .into_iter()
        .map(|level| {
            let mut bytes = Vec::with_capacity(level.data.len() * 4);
            for v in &level.data {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
            (level.samples_per_peak, level.channels, level.blocks, PyBytes::new(py, &bytes))
        })
        .collect()
}

fn planar(interleaved: &[u8], channels: usize) -> Vec<Vec<f32>> {
    let mut planar = vec![Vec::with_capacity(interleaved.len() / (4 * channels)); channels];
    for (i, s) in interleaved.chunks_exact(4).enumerate() {
        planar[i % channels].push(f32::from_le_bytes([s[0], s[1], s[2], s[3]]));
    }
    planar
}

#[pyfunction]
fn loudness(py: Python<'_>, interleaved: &[u8], channels: usize, rate: u32) -> PyResult<Option<f64>> {
    if channels == 0 || interleaved.len() % (4 * channels) != 0 {
        return Err(PyValueError::new_err("the sample data does not divide into whole frames"));
    }
    Ok(py.detach(|| crate::loudness::integrated_loudness(&planar(interleaved, channels), rate)))
}

/// The highest true peak of interleaved 32-bit float samples in dBTP (loudness.rs true_peak); None when silent.
#[pyfunction]
fn true_peak(py: Python<'_>, interleaved: &[u8], channels: usize, rate: u32) -> PyResult<Option<f64>> {
    if channels == 0 || interleaved.len() % (4 * channels) != 0 {
        return Err(PyValueError::new_err("the sample data does not divide into whole frames"));
    }
    Ok(py.detach(|| crate::loudness::true_peak(&planar(interleaved, channels), rate)))
}

/// Transient positions (samples) in a WAV file's mono mix, with its rate (onsets.rs).
#[pyfunction]
#[pyo3(signature = (data, sensitivity = 0.5))]
fn onsets(py: Python<'_>, data: &[u8], sensitivity: f32) -> PyResult<(u32, Vec<u64>)> {
    py.detach(|| {
        let buf = decode_wav(data).map_err(|e| e.to_string())?;
        let n = buf.channels.iter().map(|c| c.len()).min().unwrap_or(0);
        let count = buf.channels.len().max(1) as f32;
        let mono: Vec<f32> = (0..n).map(|i| buf.channels.iter().map(|c| c[i]).sum::<f32>() / count).collect();
        Ok((buf.sample_rate, crate::onsets::detect(&mono, buf.sample_rate, sensitivity)))
    })
    .map_err(|e: String| PyValueError::new_err(e))
}

/// The built-in instrument (crate::synth): notes as (start frame, held frames, MIDI pitch, velocity) rendered at
/// `rate` with the given patch (a cutoff of 0 leaves it unfiltered); returns mono 32-bit float samples, the release
/// included.
#[pyfunction]
#[pyo3(signature = (notes, rate = 48000, wave = "triangle", attack = 0.005, decay = 0.15, sustain = 0.7, release = 0.2, gain = 0.25, cutoff = 0.0, resonance = 0.707, bend = Vec::new(), modulation = Vec::new()))]
#[allow(clippy::too_many_arguments)]
fn render_notes<'py>(py: Python<'py>, notes: Vec<(u64, u64, u8, u8)>, rate: u32, wave: &str, attack: f32, decay: f32, sustain: f32, release: f32, gain: f32, cutoff: f32, resonance: f32, bend: Vec<(u64, f32)>, modulation: Vec<(u64, f32)>) -> PyResult<Bound<'py, PyBytes>> {
    let wave = crate::synth::Wave::parse(wave).ok_or_else(|| PyValueError::new_err(format!("no waveform named {wave}")))?;
    let patch = crate::synth::Patch { wave, attack, decay, sustain, release, gain, cutoff, resonance };
    let notes: Vec<crate::synth::Note> = notes.into_iter().map(|(start, length, pitch, velocity)| crate::synth::Note { start, length, pitch, velocity }).collect();
    let bytes: Vec<u8> = py.detach(|| crate::synth::render_with(&notes, rate, &patch, &crate::synth::Expression::new(bend, modulation)).iter().flat_map(|s| s.to_le_bytes()).collect());
    Ok(PyBytes::new(py, &bytes))
}

/// PT-15: notes played by the sampler: `sample` as little-endian f32 (mono) at `sample_rate`, re-pitched from `root`.
#[pyfunction]
#[pyo3(signature = (notes, rate, sample, sample_rate, root = 60, attack = 0.002, decay = 0.0, sustain = 1.0, release = 0.1, gain = 1.0, bend = Vec::new(), modulation = Vec::new()))]
#[allow(clippy::too_many_arguments)]
fn render_sampled<'py>(py: Python<'py>, notes: Vec<(u64, u64, u8, u8)>, rate: u32, sample: &[u8], sample_rate: u32, root: u8, attack: f32, decay: f32, sustain: f32, release: f32, gain: f32, bend: Vec<(u64, f32)>, modulation: Vec<(u64, f32)>) -> PyResult<Bound<'py, PyBytes>> {
    let sample: Vec<f32> = sample.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    let patch = crate::synth::Patch { wave: crate::synth::Wave::Sine, attack, decay, sustain, release, gain, ..Default::default() };
    let notes: Vec<crate::synth::Note> = notes.into_iter().map(|(start, length, pitch, velocity)| crate::synth::Note { start, length, pitch, velocity }).collect();
    let bytes: Vec<u8> = py.detach(|| crate::synth::render_sampled_with(&notes, rate, &patch, &sample, sample_rate, root, &crate::synth::Expression::new(bend, modulation)).iter().flat_map(|s| s.to_le_bytes()).collect());
    Ok(PyBytes::new(py, &bytes))
}

/// v2.38.0: notes on the multi-sample sampler; each zone (mono float32 sample bytes, its rate, its values in
/// `multisample::FIELDS` order); mono 32-bit float samples.
#[pyfunction]
#[pyo3(signature = (notes, rate, zones, attack = 0.002, release = 0.3, bend = Vec::new(), modulation = Vec::new()))]
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn render_multisampled<'py>(
    py: Python<'py>,
    notes: Vec<(u64, u64, u8, u8)>,
    rate: u32,
    zones: Vec<(Vec<u8>, u32, Vec<f32>)>,
    attack: f32,
    release: f32,
    bend: Vec<(u64, f32)>,
    modulation: Vec<(u64, f32)>,
) -> PyResult<Bound<'py, PyBytes>> {
    let zones: Vec<crate::multisample::Zone> = zones
        .into_iter()
        .map(|(bytes, sample_rate, values)| crate::multisample::Zone::from_values(bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect(), sample_rate, &values))
        .collect();
    let notes: Vec<crate::synth::Note> = notes.into_iter().map(|(start, length, pitch, velocity)| crate::synth::Note { start, length, pitch, velocity }).collect();
    let bytes: Vec<u8> = py.detach(|| crate::multisample::render(&notes, rate, &zones, attack, release, &crate::synth::Expression::new(bend, modulation)).iter().flat_map(|s| s.to_le_bytes()).collect());
    Ok(PyBytes::new(py, &bytes))
}

/// Native capture for the engine (crate::native::NativeInput): every channel of an interface, which a browser cannot
/// give past two. stop() hands the take back as little-endian float bytes, interleaved over the device's channels.
#[cfg(feature = "native")]
#[pyclass(name = "NativeInput")]
struct PyNativeInput {
    inner: Option<crate::native::NativeInput>,
}

#[cfg(feature = "native")]
impl PyNativeInput {
    fn input(&self) -> PyResult<&crate::native::NativeInput> {
        self.inner.as_ref().ok_or_else(|| PyValueError::new_err("the input is closed"))
    }
}

#[cfg(feature = "native")]
#[pymethods]
impl PyNativeInput {
    #[new]
    #[pyo3(signature = (rate, device=None, channels=None))]
    fn new(rate: u32, device: Option<String>, channels: Option<u16>) -> PyResult<Self> {
        let input = crate::native::NativeInput::open(device, rate, channels).map_err(PyValueError::new_err)?;
        Ok(Self { inner: Some(input) })
    }

    #[getter]
    fn device(&self) -> PyResult<String> {
        Ok(self.input()?.name.clone())
    }

    #[getter]
    fn rate(&self) -> PyResult<u32> {
        Ok(self.input()?.rate)
    }

    #[getter]
    fn channels(&self) -> PyResult<usize> {
        Ok(self.input()?.channels)
    }

    fn start(&self) -> PyResult<()> {
        self.input()?.start();
        Ok(())
    }

    fn stop<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyBytes>> {
        let frames = self.input()?.stop();
        let mut bytes = Vec::with_capacity(frames.len() * 4);
        for x in frames {
            bytes.extend_from_slice(&x.to_le_bytes());
        }
        Ok(PyBytes::new(py, &bytes))
    }

    /// The take so far (little-endian floats, interleaved), handed over while recording goes on.
    fn drain<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyBytes>> {
        let frames = self.input()?.drain();
        let mut bytes = Vec::with_capacity(frames.len() * 4);
        for x in frames {
            bytes.extend_from_slice(&x.to_le_bytes());
        }
        Ok(PyBytes::new(py, &bytes))
    }

    fn peaks(&self) -> PyResult<Vec<f32>> {
        Ok(self.input()?.peaks())
    }

    fn captured(&self) -> PyResult<Option<f64>> {
        Ok(self.input()?.captured())
    }

    fn failure(&self) -> PyResult<Option<String>> {
        Ok(self.input()?.failure())
    }

    fn close(&mut self) {
        if let Some(mut input) = self.inner.take() {
            input.close();
        }
    }
}

/// The input devices (name, most channels) native capture can open.
#[cfg(feature = "native")]
#[pyfunction]
fn native_input_devices() -> Vec<(String, u16)> {
    crate::native::input_devices()
}

/// Native audio output for the engine (crate::native): the Player on a device's stream, driven by the worklet's
/// messages; sources load straight from WAV bytes (the engine's media files).
#[cfg(feature = "native")]
#[pyclass(name = "NativeOutput")]
struct PyNativeOutput {
    inner: Option<crate::native::NativeOutput>,
}

#[cfg(feature = "native")]
impl PyNativeOutput {
    fn out(&self) -> PyResult<&crate::native::NativeOutput> {
        self.inner.as_ref().ok_or_else(|| PyValueError::new_err("the native output is closed"))
    }
}

#[cfg(feature = "native")]
#[pymethods]
impl PyNativeOutput {
    #[new]
    #[pyo3(signature = (rate, device=None))]
    fn new(rate: u32, device: Option<String>) -> PyResult<Self> {
        let out = crate::native::NativeOutput::open(device, rate).map_err(PyValueError::new_err)?;
        Ok(Self { inner: Some(out) })
    }

    #[getter]
    fn device(&self) -> PyResult<String> {
        Ok(self.out()?.device.clone())
    }

    #[getter]
    fn rate(&self) -> PyResult<u32> {
        Ok(self.out()?.rate)
    }

    fn load_wav(&self, py: Python<'_>, id: u32, data: &[u8]) -> PyResult<()> {
        let buf = py.detach(|| decode_wav(data).map_err(|e| e.to_string())).map_err(PyValueError::new_err)?;
        let out = self.out()?;
        py.detach(|| out.load_source(id, buf.sample_rate, buf.channels));
        Ok(())
    }

    /// The mix; returns the hosted plug-ins that could not be made, one line each (their buses play without them).
    fn set_mix(&self, py: Python<'_>, json: &str) -> PyResult<Vec<String>> {
        let out = self.out()?;
        // a plug-in loading can take a while: other Python threads run meanwhile
        py.detach(|| out.set_mix(json)).map_err(PyValueError::new_err)
    }

    /// v2.39.0: live notes, bend (semitones) and the mod wheel (0 to 1) on the live instrument.
    /// v2.48.0: each call that takes the mixer's lock lets other Python threads run meanwhile.
    fn live_note(&self, py: Python<'_>, pitch: u8, velocity: u8) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_note(pitch, velocity));
        Ok(())
    }

    fn live_bend(&self, py: Python<'_>, semitones: f32) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_bend(semitones));
        Ok(())
    }

    fn live_modulation(&self, py: Python<'_>, depth: f32) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_modulation(depth));
        Ok(())
    }

    fn live_all_off(&self, py: Python<'_>) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_all_off());
        Ok(())
    }

    /// v2.39.0: the live instrument as a built-in synth (1 subtractive, 2 drums, 3 FM, 4 wavetable) with its values.
    fn live_instrument(&self, py: Python<'_>, code: u32, values: Vec<f32>) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_instrument(code, &values));
        Ok(())
    }

    /// v2.41.0: source `id` as a note clip played as MIDI: `kind` 0 the built-in synth or 1 to 4 a built-in
    /// instrument with `values`, `notes` as (on, off, pitch, velocity) in source frames; False for an unknown kind.
    fn note_source(&self, py: Python<'_>, id: u32, frames: usize, kind: u32, values: Vec<f32>, notes: Vec<(u64, u64, u8, u8)>) -> PyResult<bool> {
        let out = self.out()?;
        Ok(py.detach(|| out.note_source(id, frames, kind, &values, &notes)))
    }

    /// v2.42.0: source `id` as a note clip played by a plug-in instrument in its helper (`argv` a JSON list, `{rate}`
    /// filled in; `key` the plug-in and its state, the same key keeping the helper running through a change of notes).
    fn note_source_plugin(&self, py: Python<'_>, id: u32, frames: usize, argv: &str, key: &str, notes: Vec<(u64, u64, u8, u8)>) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.note_source_plugin(id, frames, argv, key, &notes)).map_err(PyValueError::new_err)
    }

    /// v2.48.0, issue #59: a control message to the helper of the insert or instrument `key` (1 open its plug-in's
    /// editor on the instance that plays, 2 close it, 3 whether it is open, 4 its state now): (code, bytes), or None
    /// when nothing plays under that key in a helper. `bus`: the mix's bus id an insert is looked for on (two inserts
    /// of one plug-in at one state share a key), any bus when None.
    #[pyo3(signature = (key, code, bus=None))]
    fn helper_control(&self, py: Python<'_>, key: &str, code: u32, bus: Option<u32>) -> PyResult<Option<(i32, Vec<u8>)>> {
        let out = self.out()?;
        py.detach(|| out.helper_control(key, code, bus)).map_err(PyValueError::new_err)
    }

    /// v2.48.0: whether the editor opened on the helper of `key` has been closed (no message through the block pipe);
    /// None when nothing plays under that key in a helper.
    #[pyo3(signature = (key, bus=None))]
    fn editor_closed(&self, py: Python<'_>, key: &str, bus: Option<u32>) -> PyResult<Option<bool>> {
        let out = self.out()?;
        Ok(py.detach(|| out.editor_closed(key, bus)))
    }

    /// v2.48.0: the helper playing under `key` known by `new_key` from now on (its state changed in its editor).
    #[pyo3(signature = (key, new_key, bus=None))]
    fn rekey(&self, py: Python<'_>, key: &str, new_key: &str, bus: Option<u32>) -> PyResult<bool> {
        let out = self.out()?;
        Ok(py.detach(|| out.rekey(key, new_key, bus)))
    }

    /// v2.48.0: the in-process insert under `key` moved into a helper started from `argv` (a JSON list), same key.
    #[pyo3(signature = (key, argv, bus=None))]
    fn insert_to_helper(&self, py: Python<'_>, key: &str, argv: &str, bus: Option<u32>) -> PyResult<bool> {
        let out = self.out()?;
        py.detach(|| out.insert_to_helper(key, argv, bus)).map_err(PyValueError::new_err)
    }

    /// v2.41.0: note source `id` dropped.
    fn note_source_off(&self, py: Python<'_>, id: u32) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.note_source_off(id));
        Ok(())
    }

    /// v2.39.0: the live instrument as a plug-in instrument in its helper (`argv` a JSON list, `{rate}` filled in).
    fn live_plugin(&self, py: Python<'_>, argv: &str, key: &str) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_plugin(argv, key)).map_err(PyValueError::new_err)
    }

    fn live_plugin_off(&self, py: Python<'_>) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.live_plugin_off());
        Ok(())
    }

    fn seek(&self, py: Python<'_>, position: u64) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.seek(position));
        Ok(())
    }

    fn set_loop(&self, py: Python<'_>, start: u64, end: u64) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.set_loop(start, end));
        Ok(())
    }

    fn play(&self, py: Python<'_>) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.play());
        Ok(())
    }

    fn stop(&self, py: Python<'_>) -> PyResult<()> {
        let out = self.out()?;
        py.detach(|| out.stop());
        Ok(())
    }

    fn report(&self, py: Python<'_>) -> PyResult<String> {
        let out = self.out()?;
        Ok(py.detach(|| out.report()))
    }

    fn close(&mut self) {
        self.inner = None;
    }

    #[staticmethod]
    fn devices() -> Vec<String> {
        crate::native::devices()
    }
}

/// AU-37: a MIDI input device read by the engine (crate::midi): MidiInput(name) opens it, poll() drains what arrived
/// (midir's timestamp in microseconds and the message's bytes), close() lets it go; MidiInput.inputs() lists devices.
#[cfg(feature = "native")]
#[pyclass(name = "MidiInput")]
struct PyMidiInput {
    inner: Option<crate::midi::MidiListener>,
}

#[cfg(feature = "native")]
#[pymethods]
impl PyMidiInput {
    #[new]
    fn new(name: &str) -> PyResult<Self> {
        crate::midi::MidiListener::open(name).map(|l| PyMidiInput { inner: Some(l) }).map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    fn poll(&self) -> Vec<(u64, Vec<u8>)> {
        self.inner.as_ref().map(|l| l.drain()).unwrap_or_default()
    }

    fn close(&mut self) {
        self.inner = None;
    }

    #[staticmethod]
    fn inputs() -> PyResult<Vec<String>> {
        crate::midi::inputs().map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }
}

/// P2: a MIDI output device written by the engine (crate::midi::MidiSender): MidiOutput(name) opens it, send() takes
/// (delay in milliseconds, bytes) pairs sent when due, clear() drops what still waits, close() lets it go;
/// MidiOutput.outputs() lists devices.
#[cfg(feature = "native")]
#[pyclass(name = "MidiOutput")]
struct PyMidiOutput {
    inner: Option<crate::midi::MidiSender>,
}

#[cfg(feature = "native")]
#[pymethods]
impl PyMidiOutput {
    #[new]
    fn new(name: &str) -> PyResult<Self> {
        crate::midi::MidiSender::open(name).map(|s| PyMidiOutput { inner: Some(s) }).map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    fn send(&self, messages: Vec<(f64, Vec<u8>)>) {
        if let Some(s) = self.inner.as_ref() {
            for (delay, bytes) in messages {
                let ms = if delay.is_finite() { delay.clamp(0.0, 10_000.0) } else { 0.0 };
                s.send(std::time::Duration::from_micros((ms * 1000.0) as u64), bytes);
            }
        }
    }

    fn clear(&self) {
        if let Some(s) = self.inner.as_ref() {
            s.clear();
        }
    }

    fn close(&mut self) {
        self.inner = None;
    }

    #[staticmethod]
    fn outputs() -> PyResult<Vec<String>> {
        crate::midi::outputs().map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }
}

#[pyfunction]
fn processors() -> String {
    crate::fx::processors_json()
}

/// S14: notes played by the subtractive (`subtractive`) or drum (`drums`) synth with `values` in the core's order for
/// it; mono 32-bit float samples until the last voice ends.
#[pyfunction]
#[pyo3(signature = (notes, rate, kind, values, bend = Vec::new(), modulation = Vec::new()))]
fn render_instrument<'py>(py: Python<'py>, notes: Vec<(u64, u64, u8, u8)>, rate: u32, kind: &str, values: Vec<f32>, bend: Vec<(u64, f32)>, modulation: Vec<(u64, f32)>) -> PyResult<Bound<'py, PyBytes>> {
    let kind = crate::instruments::Kind::parse(kind).ok_or_else(|| PyValueError::new_err(format!("no instrument named {kind}")))?;
    let notes: Vec<crate::synth::Note> = notes.into_iter().map(|(start, length, pitch, velocity)| crate::synth::Note { start, length, pitch, velocity }).collect();
    let bytes: Vec<u8> = py.detach(|| crate::instruments::render_with(kind, &values, &notes, rate, &crate::synth::Expression::new(bend, modulation)).iter().flat_map(|s| s.to_le_bytes()).collect());
    Ok(PyBytes::new(py, &bytes))
}

/// S14: the instrument's parameters as JSON (id, name, min, max, default, unit), in the order its values take.
#[pyfunction]
fn instrument_params(kind: &str) -> PyResult<String> {
    let kind = crate::instruments::Kind::parse(kind).ok_or_else(|| PyValueError::new_err(format!("no instrument named {kind}")))?;
    Ok(crate::instruments::params_json(kind))
}

/// S14: a realtime chain run over audio as an export runs a bus's chain: stages (kind, a to e; a processor's a is its
/// place in `processors`) designed at `rate`, first the chain's latency read ahead, then the rest in the render's
/// blocks, so the output lines up with the input and is as long; stereo, interleaved 32-bit float (a mono source
/// feeds both sides, as a centred mono clip plays).
#[pyfunction]
#[pyo3(signature = (interleaved, channels, rate, chain, processors = Vec::new()))]
fn process_chain<'py>(py: Python<'py>, interleaved: &[u8], channels: usize, rate: f32, chain: Vec<(u8, f32, f32, f32, f32, f32)>, processors: Vec<String>) -> PyResult<Bound<'py, PyBytes>> {
    if channels == 0 || interleaved.len() % (4 * channels) != 0 {
        return Err(PyValueError::new_err("the sample data does not divide into whole frames"));
    }
    let out = py.detach(|| run_chain(interleaved, channels, rate, chain, processors)).map_err(PyValueError::new_err)?;
    Ok(PyBytes::new(py, &out))
}

fn run_chain(interleaved: &[u8], channels: usize, rate: f32, chain: Vec<(u8, f32, f32, f32, f32, f32)>, processors: Vec<String>) -> Result<Vec<u8>, String> {
    let frames = interleaved.len() / (4 * channels);
    let mut stages = Vec::with_capacity(chain.len());
    let mut rack: Option<Box<crate::fx::Rack>> = None;
    for (kind, a, b, c, d, e) in chain {
        if kind == crate::fx::RACK {
            rack = Some(Box::new(crate::fx::Rack::new(a)));
            continue;
        }
        if kind == crate::fx::RACK_CHAIN {
            if let Some(r) = rack.as_mut() {
                r.add_chain(a, b, c >= 0.5);
            }
            continue;
        }
        if kind == crate::fx::RACK_END {
            if let Some(mut r) = rack.take() {
                r.finish();
                stages.push(crate::fx::Stage::Rack(r));
            }
            continue;
        }
        let stage = if kind == crate::fx::PROCESSOR { processors.get(a as usize).and_then(|s| crate::fx::Stage::processor(s, rate)) } else { crate::fx::Stage::design(kind, a, b, c, d, e, rate) };
        let stage = stage.ok_or_else(|| format!("the core cannot make a stage of kind {kind}"))?;
        match rack.as_mut() {
            Some(r) => r.push(stage),
            None => stages.push(stage),
        }
    }
    let ahead: usize = stages.iter().map(|s| s.latency()).sum();
    let at = |i: usize, ch: usize| -> f32 {
        if i >= frames {
            return 0.0;
        }
        let k = (i * channels + ch.min(channels - 1)) * 4;
        f32::from_le_bytes([interleaved[k], interleaved[k + 1], interleaved[k + 2], interleaved[k + 3]])
    };
    let mut left: Vec<f32> = (0..frames + ahead).map(|i| at(i, 0)).collect();
    let mut right: Vec<f32> = (0..frames + ahead).map(|i| at(i, 1)).collect();
    for s in stages.iter_mut() {
        s.process_block(&mut left[..ahead], &mut right[..ahead]);
    }
    let mut i = ahead;
    while i < frames + ahead {
        let end = (i + RENDER_BLOCK).min(frames + ahead);
        for s in stages.iter_mut() {
            s.process_block(&mut left[i..end], &mut right[i..end]);
        }
        i = end;
    }
    let mut out = Vec::with_capacity(frames * 8);
    for k in ahead..frames + ahead {
        out.extend_from_slice(&left[k].to_le_bytes());
        out.extend_from_slice(&right[k].to_le_bytes());
    }
    Ok(out)
}

type LayoutRow = (u8, String, u32, Vec<(String, f32, f32, f32, f32)>);

/// S16: the surround layouts the core renders: id, name, WAVE speaker mask, and each channel in file order with its
/// azimuth, elevation and its share of the stereo fold-down (left, right).
#[pyfunction]
fn surround_layouts() -> Vec<LayoutRow> {
    (0..crate::layout::COUNT)
        .map(|id| {
            let l = crate::layout::layout(id);
            let fold = l.fold();
            (l.id, l.name.to_string(), l.mask, l.speakers.iter().enumerate().map(|(k, s)| (s.name.to_string(), s.az, s.el, fold[k][0], fold[k][1])).collect())
        })
        .collect()
}

/// S16: the channel count of a layout id.
#[pyfunction]
fn surround_channels(layout: u8) -> usize {
    crate::layout::layout(layout).channels()
}

/// S16: a place's gains on each channel of a layout, as the core computes them (x, y, divergence, centre percent,
/// elevation, LFE send in dB).
#[pyfunction]
fn place_gains(layout: u8, place: [f32; 6]) -> Vec<f32> {
    let l = crate::layout::layout(layout);
    let mut out = [0.0f32; crate::layout::MAX_CH];
    crate::pan::place_gains(l, &crate::pan::Place::from_record(&place), &mut out);
    out[..l.channels()].to_vec()
}

#[pymodule]
fn formwav_dsp(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(surround_layouts, m)?)?;
    m.add_function(wrap_pyfunction!(surround_channels, m)?)?;
    m.add_function(wrap_pyfunction!(place_gains, m)?)?;
    m.add_function(wrap_pyfunction!(processors, m)?)?;
    m.add_function(wrap_pyfunction!(render_instrument, m)?)?;
    m.add_function(wrap_pyfunction!(instrument_params, m)?)?;
    m.add_function(wrap_pyfunction!(process_chain, m)?)?;
    #[cfg(feature = "native")]
    m.add_class::<PyNativeOutput>()?;
    #[cfg(feature = "native")]
    m.add_function(wrap_pyfunction!(plugin_key, m)?)?;
    #[cfg(feature = "native")]
    m.add_class::<PyNativeInput>()?;
    #[cfg(feature = "native")]
    m.add_function(wrap_pyfunction!(native_input_devices, m)?)?;
    #[cfg(feature = "native")]
    m.add_class::<PyMidiInput>()?;
    #[cfg(feature = "native")]
    m.add_class::<PyMidiOutput>()?;
    m.add_function(wrap_pyfunction!(probe, m)?)?;
    m.add_function(wrap_pyfunction!(probe_file, m)?)?;
    m.add_function(wrap_pyfunction!(peaks_file, m)?)?;
    m.add_function(wrap_pyfunction!(render_notes, m)?)?;
    m.add_function(wrap_pyfunction!(render_sampled, m)?)?;
    m.add_function(wrap_pyfunction!(render_multisampled, m)?)?;
    m.add_function(wrap_pyfunction!(peaks, m)?)?;
    m.add_function(wrap_pyfunction!(render, m)?)?;
    m.add_function(wrap_pyfunction!(loudness, m)?)?;
    m.add_function(wrap_pyfunction!(true_peak, m)?)?;
    m.add_function(wrap_pyfunction!(onsets, m)?)?;
    m.add("__version__", crate::CRATE_VERSION)?;
    Ok(())
}
