use std::slice;

use crate::render::{PlayClip, Player};
use crate::wav::decode_wav;

#[no_mangle]
pub extern "C" fn fw_alloc(bytes: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(bytes.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn fw_free(ptr: *mut u8, bytes: usize) {
    if !ptr.is_null() {
        drop(Vec::from_raw_parts(ptr, 0, bytes.max(1)));
    }
}

#[no_mangle]
pub extern "C" fn fw_player_new() -> *mut Player {
    Box::into_raw(Box::new(Player::new()))
}

#[no_mangle]
pub unsafe extern "C" fn fw_load_wav(player: *mut Player, id: u32, ptr: *const u8, len: usize) -> f64 {
    match decode_wav(slice::from_raw_parts(ptr, len)) {
        Ok(buf) => {
            let frames = buf.frames();
            (*player).load_source(id, buf);
            frames as f64
        }
        Err(_) => -1.0,
    }
}

/// A silent source of known length, playable at once and filled by `fw_source_write` (a long file streamed in).
#[no_mangle]
pub unsafe extern "C" fn fw_source_alloc(player: *mut Player, id: u32, rate: u32, channels: u32, frames: f64) -> f64 {
    if !(frames >= 0.0) || channels == 0 || channels > 32 {
        return -1.0;
    }
    (*player).alloc_source(id, rate, channels as usize, frames as usize);
    frames
}

/// AP-05: a source `frames` long of which `window` frames are held (a file larger than memory), in pages of `page`
/// frames that `fw_source_write` fills and `fw_source_release` gives back; returns the frames held, or -1.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_source_alloc_window(player: *mut Player, id: u32, rate: u32, channels: u32, frames: f64, window: f64, page: f64) -> f64 {
    if !(frames >= 0.0) || !(window >= 0.0) || !(page >= 1.0) || channels == 0 || channels > 32 {
        return -1.0;
    }
    (*player).alloc_source_pages(id, rate, channels as usize, frames as usize, page as usize, (window / page) as usize);
    window.min(frames)
}

/// The page starting at `offset` let go, its place free for another.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_source_release(player: *mut Player, id: u32, offset: f64) {
    if offset >= 0.0 {
        (*player).release_page(id, offset as usize);
    }
}

/// Interleaved f32 frames written into a source from `offset`; returns the frames written.
#[no_mangle]
pub unsafe extern "C" fn fw_source_write(player: *mut Player, id: u32, offset: f64, ptr: *const f32, len: usize) -> f64 {
    if !(offset >= 0.0) {
        return 0.0;
    }
    (*player).write_source(id, offset as usize, slice::from_raw_parts(ptr, len)) as f64
}

#[no_mangle]
pub unsafe extern "C" fn fw_clear_clips(player: *mut Player) {
    (*player).clear_clips();
}

#[no_mangle]
pub unsafe extern "C" fn fw_add_clip(
    player: *mut Player,
    source: u32,
    start: f64,
    source_in: f64,
    length: f64,
    gain: f32,
    pan: f32,
    fade_in: f64,
    fade_out: f64,
    fade_shape: u32,
    bus: u32,
    track: u32,
    gain_env: u32,
    pan_env: u32,
) {
    (*player).add_clip(PlayClip {
        source,
        start: start.max(0.0) as u64,
        source_in: source_in.max(0.0) as u64,
        length: length.max(0.0) as u64,
        gain,
        pan,
        fade_in: fade_in.max(0.0) as u64,
        fade_out: fade_out.max(0.0) as u64,
        fade_shape: fade_shape.min(u8::MAX as u32) as u8,
        bus,
        track,
        gain_env,
        pan_env,
    });
}

#[no_mangle]
pub unsafe extern "C" fn fw_seek(player: *mut Player, position: f64) {
    (*player).seek(position.max(0.0) as u64);
}

#[no_mangle]
pub unsafe extern "C" fn fw_position(player: *mut Player) -> f64 {
    (*player).position() as f64
}

#[no_mangle]
pub unsafe extern "C" fn fw_render(player: *mut Player, left: *mut f32, right: *mut f32, frames: usize) {
    (*player).render(slice::from_raw_parts_mut(left, frames), slice::from_raw_parts_mut(right, frames));
}

#[no_mangle]
pub unsafe extern "C" fn fw_set_loop(player: *mut Player, start: f64, end: f64) {
    (*player).set_loop(start.max(0.0) as u64, end.max(0.0) as u64);
}

#[no_mangle]
pub unsafe extern "C" fn fw_clear_buses(player: *mut Player) {
    (*player).clear_buses();
}

#[no_mangle]
pub unsafe extern "C" fn fw_add_bus(player: *mut Player, id: u32, gain: f32, pan: f32) {
    (*player).add_bus(crate::render::Bus { id, gain, pan });
}

/// S10: bus `id` plays into bus `out` (0 for the master), after every bus has been added.
#[no_mangle]
pub unsafe extern "C" fn fw_set_bus_out(player: *mut Player, id: u32, out: u32) {
    (*player).set_bus_out(id, out);
}

/// A sidechain: stage `stage` of bus `id`'s chain listens to bus `key` (0 for silence).
#[no_mangle]
pub unsafe extern "C" fn fw_set_stage_key(player: *mut Player, id: u32, stage: u32, key: u32) {
    (*player).set_stage_key(id, stage as usize, key);
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_set_rate(player: *mut Player, rate: f32) {
    (*player).set_rate(rate);
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_add_clip_fx(player: *mut Player, kind: u32, freq: f32, gain_db: f32, q: f32) -> u32 {
    (*player).add_clip_fx(kind as u8, freq, gain_db, q) as u32
}

/// PT-33: a compressor stage on the latest clip's chain, in the order stages are added.
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_add_clip_comp(player: *mut Player, threshold_db: f32, ratio: f32, attack_ms: f32, release_ms: f32, makeup_db: f32) -> u32 {
    (*player).add_clip_comp(threshold_db, ratio, attack_ms, release_ms, makeup_db) as u32
}

/// Effect parameter automation (PT-19): `param` (0 frequency, 1 gain, 2 Q) of stage `stage` of the latest clip
/// follows envelope `envelope`; 1 when attached.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_add_clip_fx_auto(player: *mut Player, stage: u32, param: u32, envelope: u32) -> u32 {
    (*player).add_clip_fx_auto(stage as usize, param as u8, envelope) as u32
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_clear_master_fx(player: *mut Player) {
    (*player).clear_master_fx();
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_add_master_fx(player: *mut Player, kind: u32, freq: f32, gain_db: f32, q: f32) -> u32 {
    (*player).add_master_fx(kind as u8, freq, gain_db, q) as u32
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn fw_add_master_stage(player: *mut Player, kind: u32, a: f32, b: f32, c: f32, d: f32, e: f32) -> u32 {
    (*player).add_master_stage(kind as u8, a, b, c, d, e) as u32
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn fw_add_bus_stage(player: *mut Player, kind: u32, a: f32, b: f32, c: f32, d: f32, e: f32) -> u32 {
    (*player).add_bus_stage(kind as u8, a, b, c, d, e) as u32
}

/// # Safety
/// `player` must come from `fw_player_new`; `ptr` must point to `len` readable bytes (a spec "id;param=value;...").
#[no_mangle]
pub unsafe extern "C" fn fw_add_master_processor(player: *mut Player, ptr: *const u8, len: usize) -> u32 {
    let spec = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    (*player).add_master_processor(spec) as u32
}

/// # Safety
/// As `fw_add_master_processor`.
#[no_mangle]
pub unsafe extern "C" fn fw_add_bus_processor(player: *mut Player, ptr: *const u8, len: usize) -> u32 {
    let spec = std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("");
    (*player).add_bus_processor(spec) as u32
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_add_bus_fx_auto(player: *mut Player, stage: u32, param: u32, envelope: u32) -> u32 {
    (*player).add_bus_fx_auto(stage as usize, param as u8, envelope) as u32
}

/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_set_pan_law(player: *mut Player, law: u32) {
    (*player).set_pan_law(law.min(255) as u8);
}

/// # Safety
/// `player` must come from `fw_player_new`; `out` must have room for `max` floats.
#[no_mangle]
pub unsafe extern "C" fn fw_take_reductions(player: *mut Player, out: *mut f32, max: usize) -> u32 {
    (*player).take_reductions(std::slice::from_raw_parts_mut(out, max)) as u32
}

#[no_mangle]
pub unsafe extern "C" fn fw_take_peaks(player: *mut Player, out: *mut f32) {
    let (left, right) = (*player).take_peaks();
    *out = left;
    *out.add(1) = right;
}

/// PT-38, AA-11: the clips' 5.1 placements, `count` records of seven floats (the clip's index, then its six speaker
/// gains in SMPTE order); clips without a record keep their stereo image on L and R.
///
/// # Safety
/// `player` must come from `fw_player_new`; `ptr` must hold `count * 7` floats.
#[no_mangle]
pub unsafe extern "C" fn fw_set_places(player: *mut Player, ptr: *const f32, count: usize) {
    let records = if count == 0 { &[][..] } else { slice::from_raw_parts(ptr, count * 7) };
    let mut places: Vec<Option<crate::pan::Place>> = Vec::new();
    for r in records.chunks_exact(7) {
        let index = r[0] as usize;
        if places.len() <= index {
            places.resize(index + 1, None);
        }
        places[index] = Some(crate::pan::Place::from_record(&r[1..7]));
    }
    (*player).set_places(&places);
}

/// S16: the places of buses, `count` records of seven floats (the bus id, then x, y, divergence, centre percent,
/// elevation and LFE send in dB); call after fw_set_places.
///
/// # Safety
/// `player` must come from `fw_player_new`; `ptr` must hold `count * 7` floats.
#[no_mangle]
pub unsafe extern "C" fn fw_set_bus_places(player: *mut Player, ptr: *const f32, count: usize) {
    let records = if count == 0 { &[][..] } else { slice::from_raw_parts(ptr, count * 7) };
    let places: Vec<(u32, crate::pan::Place)> = records.chunks_exact(7).map(|r| (r[0] as u32, crate::pan::Place::from_record(&r[1..7]))).collect();
    (*player).set_bus_places(&places);
}

/// S16: the bus's speaker layout by id (0 5.1, 1 first-order ambisonics, 2 to 12 stereo to 9.1.6).
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_set_surround_layout(player: *mut Player, id: u32) {
    (*player).set_surround_layout(id.min(255) as u8);
}

/// S16: every channel's peak since the last call into `out` (up to 16), returning the layout's channel count.
///
/// # Safety
/// `player` must come from `fw_player_new`; `out` must hold sixteen floats.
#[no_mangle]
pub unsafe extern "C" fn fw_take_peaks_surround(player: *mut Player, out: *mut f32) -> u32 {
    let (peaks, n) = (*player).take_peaks_surround();
    for (k, v) in peaks.into_iter().enumerate() {
        *out.add(k) = v;
    }
    n as u32
}

/// Turns the fold mode on (nonzero) or off: playback then hears the six-channel bus folded to stereo.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_set_fold_51(player: *mut Player, on: u32) {
    (*player).set_fold_51(on != 0);
}

/// AU-37: a note on the live instrument, velocity 0 ending it.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_live_note(player: *mut Player, pitch: u32, velocity: u32) {
    (*player).live_note(pitch.min(127) as u8, velocity.min(127) as u8);
}

/// The live instrument's patch: wave 0 sine, 1 triangle, 2 saw, 3 square; the envelope in seconds, sustain 0 to 1; the
/// low-pass cutoff in Hz (0 for none) and its resonance as a Q.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn fw_live_patch(player: *mut Player, wave: u32, attack: f32, decay: f32, sustain: f32, release: f32, gain: f32, cutoff: f32, resonance: f32) {
    let wave = match wave {
        0 => crate::synth::Wave::Sine,
        2 => crate::synth::Wave::Saw,
        3 => crate::synth::Wave::Square,
        _ => crate::synth::Wave::Triangle,
    };
    (*player).set_live_patch(crate::synth::Patch { wave, attack, decay, sustain, release, gain, cutoff, resonance });
}

/// v2.41.0: source `id` as a note clip played as MIDI, `frames` long: kind 0 the built-in synth with `values` wave
/// (0 sine, 1 triangle, 2 saw, 3 square), attack, decay, sustain, release, gain, cutoff, resonance; kinds 1 to 4 the
/// built-in instruments with `count` values in the core's order. Its notes follow with `fw_note_add`.
///
/// # Safety
/// `player` comes from `fw_new`; `values` points at `count` floats.
#[no_mangle]
pub unsafe extern "C" fn fw_note_source(player: *mut Player, id: u32, frames: f64, kind: u32, values: *const f32, count: usize) -> u32 {
    let v = if count == 0 { &[][..] } else { slice::from_raw_parts(values, count) };
    let Some(instrument) = crate::render::NoteInstrument::from_code(kind, v) else { return 0 };
    if !(frames >= 1.0) {
        return 0;
    }
    (*player).set_note_source(id, frames as usize, instrument);
    1
}

/// v2.41.0: a note of note source `id`, from source frame `on` to `off`.
///
/// # Safety
/// `player` comes from `fw_new`.
#[no_mangle]
pub unsafe extern "C" fn fw_note_add(player: *mut Player, id: u32, on: f64, off: f64, pitch: u32, velocity: u32) {
    if on >= 0.0 && off > on && pitch < 128 {
        (*player).add_note(id, on as u64, off as u64, pitch as u8, velocity.min(127) as u8);
    }
}

/// v2.41.0: note source `id` dropped.
///
/// # Safety
/// `player` comes from `fw_new`.
#[no_mangle]
pub unsafe extern "C" fn fw_note_source_remove(player: *mut Player, id: u32) {
    (*player).remove_note_source(id);
}

/// S14: the live instrument as the subtractive synth (kind 1) or the drum synth (2), `count` values in the core's
/// order for it.
///
/// # Safety
/// `player` must come from `fw_player_new`; `values` must hold `count` floats.
#[no_mangle]
pub unsafe extern "C" fn fw_live_instrument(player: *mut Player, kind: u32, values: *const f32, count: usize) {
    if let Some(kind) = crate::instruments::Kind::from_code(kind) {
        let values = if count == 0 { &[][..] } else { slice::from_raw_parts(values, count) };
        (*player).set_live_instrument(kind, values);
    }
}

/// v2.39.0: one zone of the live sampler over source `source` (loaded with `fw_load_wav`), its `count` values in
/// `multisample::FIELDS` order, the source mixed to mono; 0 when the source is not held whole. `fw_live_sampler`
/// then plays the zones staged so far.
///
/// # Safety
/// `player` must come from `fw_player_new`; `values` must hold `count` floats.
#[no_mangle]
pub unsafe extern "C" fn fw_live_sampler_source(player: *mut Player, source: u32, values: *const f32, count: usize) -> u32 {
    let values = if count == 0 { &[][..] } else { slice::from_raw_parts(values, count) };
    (*player).stage_live_zone_from_source(source, values) as u32
}

/// v2.39.0: the live instrument as the sampler of the zones staged with `fw_live_sampler_source`.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_live_sampler(player: *mut Player, attack: f32, release: f32) {
    (*player).set_live_sampler(attack, release);
}

/// Releases every live note.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_live_all_off(player: *mut Player) {
    (*player).live_all_off();
}

/// P1: the live pitch bend in semitones.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_live_bend(player: *mut Player, semitones: f32) {
    (*player).live_bend(semitones);
}

/// P1: the live mod wheel, 0 to 1.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_live_modulation(player: *mut Player, depth: f32) {
    (*player).live_modulation(depth);
}

/// How many live voices are sounding.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_live_sounding(player: *mut Player) -> u32 {
    (*player).live_sounding() as u32
}

/// The live instrument alone while stopped, into `frames` floats at each of `left` and `right`.
///
/// # Safety
/// `player` must come from `fw_player_new`; `left` and `right` must hold `frames` floats each.
#[no_mangle]
pub unsafe extern "C" fn fw_render_idle(player: *mut Player, left: *mut f32, right: *mut f32, frames: usize) {
    (*player).render_idle(slice::from_raw_parts_mut(left, frames), slice::from_raw_parts_mut(right, frames));
}

/// PT-42: the bus's format, 0 for 5.1 and 1 for first-order ambisonics.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_set_surround_format(player: *mut Player, format: u32) {
    (*player).set_surround_format(format.min(255) as u8);
}

/// The six channels' peaks since the last call (L R C LFE Ls Rs) into `out`.
///
/// # Safety
/// `player` must come from `fw_player_new`; `out` must hold six floats.
#[no_mangle]
pub unsafe extern "C" fn fw_take_peaks_51(player: *mut Player, out: *mut f32) {
    for (k, v) in (*player).take_peaks_51().into_iter().enumerate() {
        *out.add(k) = v;
    }
}

/// The master's phase correlation since the last call (AA-02); NaN with nothing playing.
///
/// # Safety
/// `player` must come from `fw_player_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn fw_take_correlation(player: *mut Player) -> f32 {
    (*player).take_correlation()
}

#[no_mangle]
pub unsafe extern "C" fn fw_take_track_peaks(player: *mut Player, out: *mut f32, max_tracks: u32) -> u32 {
    let buf = std::slice::from_raw_parts_mut(out, max_tracks as usize * 2);
    (*player).take_track_peaks(buf) as u32
}

#[no_mangle]
pub unsafe extern "C" fn fw_take_bus_peaks(player: *mut Player, out: *mut f32, max_buses: u32) -> u32 {
    let buf = std::slice::from_raw_parts_mut(out, max_buses as usize * 2);
    (*player).take_bus_peaks(buf) as u32
}

#[no_mangle]
pub unsafe extern "C" fn fw_loudness_reset(player: *mut Player, rate: u32) {
    (*player).reset_loudness(rate);
}

/// Writes momentary, short-term and integrated loudness (LUFS) to `out[0..3]`; -inf where not yet measured.
#[no_mangle]
pub unsafe extern "C" fn fw_loudness(player: *mut Player, out: *mut f32) {
    let (m, s, i) = (*player).loudness();
    for (k, v) in [m, s, i].into_iter().enumerate() {
        *out.add(k) = v.map_or(f32::NEG_INFINITY, |x| x as f32);
    }
}

#[no_mangle]
pub unsafe extern "C" fn fw_clear_envelopes(player: *mut Player) {
    (*player).clear_envelopes();
}

/// Sets the master fader in dB (0 turns the master stage off).
#[no_mangle]
pub unsafe extern "C" fn fw_set_master_db(player: *mut Player, db: f64) {
    (*player).set_master_db(db);
}

/// Sets the master's volume automation to an envelope from fw_add_envelope (0 for none).
#[no_mangle]
pub unsafe extern "C" fn fw_set_master_envelope(player: *mut Player, id: u32) {
    (*player).set_master_envelope(id);
}

/// Adds an envelope from `count` (time, value) f64 pairs at `points`; `db` != 0 means dB values. Returns its 1-based index.
#[no_mangle]
pub unsafe extern "C" fn fw_add_envelope(player: *mut Player, points: *const f64, count: u32, db: u32) -> u32 {
    let raw = std::slice::from_raw_parts(points, count as usize * 2);
    let pairs: Vec<(u64, f64)> = raw.chunks_exact(2).map(|p| (p[0].max(0.0) as u64, p[1])).collect();
    (*player).add_envelope(&pairs, db != 0)
}
