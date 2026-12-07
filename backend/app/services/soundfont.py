"""v2.38.0, issue #34: SoundFont 2 and SFZ instruments as the multi-sample sampler's zones.

An SF2 file is read whole: its presets are listed, and one preset's zones are resolved through its instruments (key
and velocity ranges intersected, the root key, coarse and fine tuning, attenuation, the loop and its mode, and the
volume envelope), each sample it uses imported once as session media. v2.39.0: the whole volume envelope, the
low-pass, the modulators that send velocity to the low-pass or the level, and both halves of a stereo pair are read
too. An SFZ file is text naming sample files; the page imports those files as media itself, then sends the text
with the paths' media ids, and the regions become zones. Only what the sampler can play is read; LFOs, the
modulation envelope and other controllers are left out.
"""

from __future__ import annotations

import functools
import io
import re
import struct
import wave

from . import media


class SoundFontError(ValueError):
    pass


# SF2 generator numbers (SoundFont 2.04, section 8.1.2)
_START_LOOP, _END_LOOP = 2, 3
_START_COARSE, _END_COARSE, _START_LOOP_COARSE, _END_LOOP_COARSE = 4, 12, 45, 50
_START_FINE, _END_FINE = 0, 1
_FILTER_FC, _FILTER_Q = 8, 9
_ATTACK_VOL_ENV, _HOLD_VOL_ENV, _DECAY_VOL_ENV, _SUSTAIN_VOL_ENV = 34, 35, 36, 37
_RELEASE_VOL_ENV = 38
_INSTRUMENT, _KEY_RANGE, _VEL_RANGE = 41, 43, 44
# a modulator's source: note-on velocity (from the general controller palette); bit 8 runs it from 1 down to 0
_SRC_VELOCITY, _SRC_NEGATIVE = 2, 0x100
_ATTENUATION = 48
_COARSE_TUNE, _FINE_TUNE, _SAMPLE_ID, _SAMPLE_MODES, _ROOT_KEY = 51, 52, 53, 54, 58


def _chunks(data: bytes, start: int, end: int):
    at = start
    while at + 8 <= end:
        tag, size = data[at : at + 4], struct.unpack_from("<I", data, at + 4)[0]
        yield tag, at + 8, size
        at += 8 + size + (size & 1)


def _sf2_parts(data: bytes) -> tuple[dict[bytes, tuple[int, int]], memoryview]:
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"sfbk":
        raise SoundFontError("not a SoundFont 2 file")
    found: dict[bytes, tuple[int, int]] = {}
    smpl = memoryview(b"")
    for tag, at, size in _chunks(data, 12, len(data)):
        if tag != b"LIST":
            continue
        kind = data[at : at + 4]
        for sub, sat, ssize in _chunks(data, at + 4, at + size):
            if kind == b"pdta":
                found[sub] = (sat, ssize)
            elif kind == b"sdta" and sub == b"smpl":
                smpl = memoryview(data)[sat : sat + ssize]
    for need in (b"phdr", b"pbag", b"pgen", b"inst", b"ibag", b"igen", b"shdr"):
        if need not in found:
            raise SoundFontError(f"the file has no {need.decode()} chunk")
    return found, smpl


def _records(data: bytes, part: tuple[int, int], fmt: str) -> list[tuple]:
    at, size = part
    step = struct.calcsize(fmt)
    return [struct.unpack_from(fmt, data, at + i * step) for i in range(size // step)]


def _name(raw: bytes) -> str:
    return raw.split(b"\0", 1)[0].decode("latin-1").strip()


def _gens(gens: list[tuple], first: int, last: int) -> dict[int, int]:
    """A zone's generators (the later of a repeated one wins); a range keeps its two bytes as lo | hi << 8."""
    out: dict[int, int] = {}
    for oper, amount in gens[first:last]:
        out[oper] = amount
    return out


def _zones(bags: list[tuple], gens: list[tuple], first: int, last: int, terminal: int) -> tuple[dict[int, int], list[dict[int, int]]]:
    """A preset's or an instrument's global zone (one without its terminal generator, first) and its other zones."""
    zones = [_gens(gens, bags[b][0], bags[b + 1][0]) for b in range(first, last)]
    glob = zones[0] if zones and terminal not in zones[0] else {}
    return glob, [z for z in zones if terminal in z]


def _zone_mods(bags: list[tuple], mods: list[tuple], first: int, last: int, gens: list[tuple], terminal: int) -> tuple[dict, list[dict]]:
    """The modulators of `_zones`' global zone and of each other zone, in the same order, keyed by (source,
    destination, amount source) so a zone's own replaces the global zone's."""
    lists = []
    for b in range(first, last):
        lists.append(({(m[0], m[1], m[3]): m[2] for m in mods[bags[b][1] : bags[b + 1][1]]}, terminal in _gens(gens, bags[b][0], bags[b + 1][0])))
    glob = lists[0][0] if lists and not lists[0][1] else {}
    return glob, [m for m, has in lists if has]


def _velocity_mods(mods: dict) -> tuple[float | None, float | None]:
    """What velocity does by these modulators: the cents a low-pass falls at velocity 0 and how far the level follows
    velocity (0 to 1), each None where no modulator says (SoundFont's defaults then hold)."""
    cutoff = level = None
    for (src, dest, amount_src), amount in mods.items():
        if src & 0xFF != _SRC_VELOCITY or src & 0x80 or amount_src & 0xFF:
            continue
        amount = _signed(amount)
        falling = bool(src & _SRC_NEGATIVE)
        if dest == _FILTER_FC:
            cutoff = float(amount if falling else -amount)
        elif dest == _ATTENUATION:
            level = min(1.0, max(0.0, abs(amount) / 960)) if falling else 0.0
    return cutoff, level


def _gen(g: dict[int, int], pg: dict[int, int], n: int, default: int) -> int:
    """An instrument zone's value of generator `n` (or the default), plus the preset zone's, which is relative."""
    return _signed(g.get(n, default & 0xFFFF)) + _signed(pg.get(n, 0))


def _seconds(timecents: int) -> float:
    return round(min(100.0, 2 ** (timecents / 1200)), 4)


def _range(g: dict[int, int], gen: int) -> tuple[int, int]:
    v = g.get(gen)
    return (0, 127) if v is None else (v & 0xFF, (v >> 8) & 0xFF)


def _signed(v: int) -> int:
    return v - 0x10000 if v >= 0x8000 else v


def presets(data: bytes) -> list[dict]:
    """The file's presets, as the sampler offers them: their index here, name, bank and program."""
    found, _ = _sf2_parts(data)
    phdr = _records(data, found[b"phdr"], "<20sHHHIII")
    out = [{"index": i, "name": _name(p[0]), "bank": p[2], "program": p[1]} for i, p in enumerate(phdr[:-1])]
    return sorted(out, key=lambda p: (p["bank"], p["program"]))


def _wav(samples: bytes, rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(samples)
    return buf.getvalue()


def load_sf2(data: bytes, preset: int | None = None, label: str = "SoundFont") -> dict:
    """Preset `preset` (its index in the file, the first by bank and program when None) as zones over imported media:
    {name, preset, presets, zones, release, skipped}."""
    found, smpl = _sf2_parts(data)
    phdr = _records(data, found[b"phdr"], "<20sHHHIII")
    pbag = _records(data, found[b"pbag"], "<HH")
    pgen = [(o, a) for o, a in _records(data, found[b"pgen"], "<HH")]
    inst = _records(data, found[b"inst"], "<20sH")
    ibag = _records(data, found[b"ibag"], "<HH")
    igen = [(o, a) for o, a in _records(data, found[b"igen"], "<HH")]
    shdr = _records(data, found[b"shdr"], "<20sIIIIIBbHH")
    pmod = _records(data, found[b"pmod"], "<HHHHH") if b"pmod" in found else []
    imod = _records(data, found[b"imod"], "<HHHHH") if b"imod" in found else []
    listed = presets(data)
    if not listed:
        raise SoundFontError("the file has no presets")
    index = listed[0]["index"] if preset is None else int(preset)
    if not 0 <= index < len(phdr) - 1:
        raise SoundFontError(f"no preset {index} in the file")
    p_glob, p_zones = _zones(pbag, pgen, phdr[index][3], phdr[index + 1][3], _INSTRUMENT)
    pm_glob, pm_zones = _zone_mods(pbag, pmod, phdr[index][3], phdr[index + 1][3], pgen, _INSTRUMENT) if pmod else ({}, [{} for _ in p_zones])
    imported: dict[int, str] = {}
    zones: list[dict] = []
    releases: list[float] = []
    skipped = 0
    for pz, pm in zip(p_zones, pm_zones, strict=False):
        pg = {**p_glob, **pz}
        i = pz[_INSTRUMENT]
        if not 0 <= i < len(inst) - 1:
            continue
        i_glob, i_zones = _zones(ibag, igen, inst[i][1], inst[i + 1][1], _SAMPLE_ID)
        im_glob, im_zones = _zone_mods(ibag, imod, inst[i][1], inst[i + 1][1], igen, _SAMPLE_ID) if imod else ({}, [{} for _ in i_zones])
        pk, pv = _range(pg, _KEY_RANGE), _range(pg, _VEL_RANGE)
        for iz, im in zip(i_zones, im_zones, strict=False):
            g = {**i_glob, **iz}
            s = g[_SAMPLE_ID]
            if not 0 <= s < len(shdr) - 1:
                continue
            name, start, end, loop_start, loop_end, rate, original, correction, _link, kind = shdr[s]
            if kind & 0x8000:
                skipped += 1
                continue
            # v2.39.0: both halves of a stereo pair play, each at half its level, so the pair sounds as its mono mix
            pair_db = -6.02 if kind in (2, 4) else 0.0
            ik, iv = _range(g, _KEY_RANGE), _range(g, _VEL_RANGE)
            lo, hi = max(pk[0], ik[0]), min(pk[1], ik[1])
            vlo, vhi = max(pv[0], iv[0]), min(pv[1], iv[1])
            if lo > hi or vlo > vhi:
                continue
            start += _signed(g.get(_START_FINE, 0)) + 32768 * _signed(g.get(_START_COARSE, 0))
            end += _signed(g.get(_END_FINE, 0)) + 32768 * _signed(g.get(_END_COARSE, 0))
            loop_start += _signed(g.get(_START_LOOP, 0)) + 32768 * _signed(g.get(_START_LOOP_COARSE, 0))
            loop_end += _signed(g.get(_END_LOOP, 0)) + 32768 * _signed(g.get(_END_LOOP_COARSE, 0))
            if not 0 <= start < end <= len(smpl) // 2:
                skipped += 1
                continue
            if s not in imported:
                info = media.import_wav(f"{label} {_name(name) or s}.wav", _wav(bytes(smpl[2 * start : 2 * end]), int(rate)))
                imported[s] = info["id"]
            root = g.get(_ROOT_KEY)
            root = original if root is None or root > 127 else root
            tune = 100 * (_signed(g.get(_COARSE_TUNE, 0)) + _signed(pg.get(_COARSE_TUNE, 0))) + _signed(g.get(_FINE_TUNE, 0)) + _signed(pg.get(_FINE_TUNE, 0)) + correction
            # centibels; 0.4 of them, as FluidSynth and most players take the attenuation, or every SoundFont is quiet
            gain_db = -(g.get(_ATTENUATION, 0) + pg.get(_ATTENUATION, 0)) / 10 * 0.4 + pair_db
            mode = g.get(_SAMPLE_MODES, 0) & 3
            gen = functools.partial(_gen, g, pg)
            rel = gen(_RELEASE_VOL_ENV, -12000)
            releases.append(2 ** (rel / 1200))
            # v2.39.0: the volume envelope, the low-pass and what velocity does to them
            sustain_cb = min(1440, max(0, gen(_SUSTAIN_VOL_ENV, 0)))
            fc = gen(_FILTER_FC, 13500)
            vel_cutoff, vel_track = _velocity_mods({**pm_glob, **pm, **im_glob, **im})
            cutoff = 0.0
            if fc < 13500:
                cutoff = round(8.176 * 2 ** (max(1500, fc) / 1200), 2)
            zones.append({
                "media": imported[s], "root": int(min(127, max(0, root))), "tune": float(tune), "lo": lo, "hi": hi, "velLo": vlo, "velHi": vhi,
                "loopStart": max(0, loop_start - start), "loopEnd": max(0, min(end, loop_end) - start), "loopMode": mode if mode in (1, 3) else 0, "gainDb": round(max(-96.0, gain_db), 2),
                "attack": _seconds(gen(_ATTACK_VOL_ENV, -12000)), "hold": _seconds(gen(_HOLD_VOL_ENV, -12000)) if _HOLD_VOL_ENV in g or _HOLD_VOL_ENV in pg else 0.0,
                "decay": _seconds(gen(_DECAY_VOL_ENV, -12000)) if _DECAY_VOL_ENV in g or _DECAY_VOL_ENV in pg else 0.0, "sustain": round(10 ** (-sustain_cb / 200), 4), "release": _seconds(rel),
                "cutoff": cutoff, "resonance": round(min(40.0, max(0.0, gen(_FILTER_Q, 0) / 10)), 2), "velCutoff": (-2400.0 if vel_cutoff is None else vel_cutoff) if cutoff else 0.0,
                "velTrack": 1.0 if vel_track is None else vel_track,
                "name": _name(name) or f"Sample {s}",
            })
    if not zones:
        raise SoundFontError("the preset has no sample this sampler can play")
    release = sorted(releases)[len(releases) // 2] if releases else 0.3
    chosen = next(p for p in listed if p["index"] == index)
    return {"name": f"{label}: {chosen['name']}", "preset": index, "presets": listed, "zones": zones, "release": round(min(20.0, max(0.01, release)), 3), "skipped": skipped}


# ---- SFZ ----

_NOTE = re.compile(r"^([a-gA-G])([#b]?)(-?\d)$")
# the numeric opcodes v2.39.0 reads beyond the ones above
_SFZ_NUMBERS = (
    "offset", "ampeg_attack", "ampeg_hold", "ampeg_decay", "ampeg_sustain", "ampeg_release", "cutoff", "resonance", "fil_veltrack",
    "amp_veltrack", "pitch_keytrack", "lorand", "hirand", "seq_length", "seq_position", "group", "off_by",
)
_HEADER = re.compile(r"<(\w+)>")


def _key(value: str) -> int | None:
    value = value.strip()
    if re.fullmatch(r"-?\d+", value):
        return int(value)
    m = _NOTE.match(value)
    if not m:
        return None
    base = {"c": 0, "d": 2, "e": 4, "f": 5, "g": 7, "a": 9, "b": 11}[m.group(1).lower()]
    return base + {"#": 1, "b": -1, "": 0}[m.group(2)] + 12 * (int(m.group(3)) + 1)


def _opcodes(body: str) -> dict[str, str]:
    """`key=value` pairs; a value runs to the next key, so a sample path may hold spaces."""
    out: dict[str, str] = {}
    parts = re.split(r"(\b[A-Za-z_][\w]*=)", body)
    for i in range(1, len(parts) - 1, 2):
        out[parts[i][:-1]] = parts[i + 1].strip()
    return out


def _sfz_sections(text: str) -> list[tuple[str, dict[str, str]]]:
    text = re.sub(r"//[^\n]*", "", text)
    text = re.sub(r"^\s*#\w+[^\n]*", "", text, flags=re.MULTILINE)
    pieces = _HEADER.split(text)
    return [(pieces[i].lower(), _opcodes(pieces[i + 1])) for i in range(1, len(pieces) - 1, 2)]


def _sfz_regions(text: str) -> list[dict[str, str]]:
    """Each region with the opcodes of its <global>, <master> and <group> before it, and <control>'s default_path."""
    glob: dict[str, str] = {}
    master: dict[str, str] = {}
    group: dict[str, str] = {}
    path = ""
    regions = []
    for header, ops in _sfz_sections(text):
        if header == "control":
            path = ops.get("default_path", path).replace("\\", "/")
        elif header == "global":
            glob, master, group = ops, {}, {}
        elif header == "master":
            master, group = ops, {}
        elif header == "group":
            group = ops
        elif header == "region":
            region = {**glob, **master, **group, **ops}
            if "sample" in region:
                region["sample"] = (path + region["sample"].replace("\\", "/")).lstrip("./")
                regions.append(region)
    return regions


def sfz_samples(text: str) -> list[str]:
    """The sample paths an SFZ names, each once, in order."""
    seen: list[str] = []
    for r in _sfz_regions(text):
        if r["sample"] not in seen:
            seen.append(r["sample"])
    return seen


def load_sfz(text: str, sample_media: dict[str, str], label: str = "SFZ") -> dict:
    """The SFZ's regions as zones over the media the page imported for its samples (by path, or by file name when the
    path's folders differ): {name, zones, release, skipped}."""
    by_name = {p.rsplit("/", 1)[-1].lower(): m for p, m in sample_media.items()}
    zones = []
    releases = []
    skipped = 0
    for r in _sfz_regions(text):
        media_id = sample_media.get(r["sample"]) or by_name.get(r["sample"].rsplit("/", 1)[-1].lower())
        if not media_id:
            skipped += 1
            continue
        key = _key(r.get("key", "")) if "key" in r else None
        lo = _key(r.get("lokey", "")) if "lokey" in r else key
        hi = _key(r.get("hikey", "")) if "hikey" in r else key
        root = _key(r.get("pitch_keycenter", "")) if "pitch_keycenter" in r else key
        lo, hi, root = (0 if lo is None else lo), (127 if hi is None else hi), (60 if root is None else root)
        if r.get("trigger", "attack") not in ("attack", "first", "legato"):
            # a region sounded when a key is let go: the sampler plays notes as they start
            skipped += 1
            continue
        try:
            tune = float(r.get("tune", 0)) + 100 * float(r.get("transpose", 0))
            loop_start = int(float(r.get("loop_start", r.get("loopstart", 0))))
            loop_end = int(float(r.get("loop_end", r.get("loopend", 0))))
            gain_db = float(r.get("volume", 0))
            vlo, vhi = int(r.get("lovel", 1)), int(r.get("hivel", 127))
            if "ampeg_release" in r:
                releases.append(float(r["ampeg_release"]))
            num = {k: float(r[k]) for k in _SFZ_NUMBERS if k in r}
        except ValueError:
            skipped += 1
            continue
        mode = {"loop_continuous": 1, "loop_sustain": 3}.get(r.get("loop_mode", r.get("loopmode", "")), 0)
        zone = {
            "media": media_id, "root": min(127, max(0, root)), "tune": tune, "lo": min(127, max(0, lo)), "hi": min(127, max(0, hi)), "velLo": min(127, max(0, vlo)), "velHi": min(127, max(0, vhi)),
            # an SFZ's loop_end is the loop's last sample; the sampler's is the sample after it
            "loopStart": max(0, loop_start), "loopEnd": max(0, loop_end + 1) if loop_end else 0, "loopMode": mode if loop_end > loop_start else 0, "gainDb": max(-96.0, min(24.0, gain_db)),
            "name": r["sample"].rsplit("/", 1)[-1][:80],
        }
        # v2.39.0: the envelope, the low-pass, velocity and key tracking, random and round-robin layers, and chokes
        if "offset" in num:
            zone["offset"] = int(max(0, num["offset"]))
        if any(k.startswith("ampeg_") and k != "ampeg_release" for k in num):
            zone.update(attack=min(100.0, max(0.0, num.get("ampeg_attack", 0))), hold=min(100.0, max(0.0, num.get("ampeg_hold", 0))),
                        decay=min(100.0, max(0.0, num.get("ampeg_decay", 0))), sustain=min(1.0, max(0.0, num.get("ampeg_sustain", 100) / 100)))
            zone["release"] = min(100.0, max(0.0, num.get("ampeg_release", 0.001)))
        elif "ampeg_release" in num:
            zone.update(attack=0.0, release=min(100.0, max(0.0, num["ampeg_release"])))
        if "cutoff" in num and r.get("fil_type", r.get("filtype", "lpf_2p")).startswith("lpf"):
            # an SFZ's cutoff is the cutoff at velocity 0; fil_veltrack raises it by velocity 127
            track = num.get("fil_veltrack", 0)
            zone.update(cutoff=min(100000.0, max(1.0, num["cutoff"] * 2 ** (track / 1200))), velCutoff=max(-12000.0, min(12000.0, -track)), resonance=min(40.0, max(0.0, num.get("resonance", 0))))
        if "amp_veltrack" in num:
            zone["velTrack"] = min(1.0, max(0.0, num["amp_veltrack"] / 100))
        if "pitch_keytrack" in num:
            zone["keyTrack"] = min(1200.0, max(-1200.0, num["pitch_keytrack"]))
        if "lorand" in num or "hirand" in num:
            zone.update(randLo=min(1.0, max(0.0, num.get("lorand", 0))), randHi=min(1.0, max(0.0, num.get("hirand", 1))))
        if "seq_length" in num:
            zone.update(seqLength=int(min(128, max(1, num["seq_length"]))), seqPosition=int(min(128, max(1, num.get("seq_position", 1)))))
        if "group" in num or "off_by" in num:
            zone.update(group=int(max(0, num.get("group", 0))), offBy=int(max(0, num.get("off_by", 0))))
        zones.append(zone)
    if not zones:
        raise SoundFontError("none of the SFZ's regions has a sample here")
    release = sorted(releases)[len(releases) // 2] if releases else 0.3
    return {"name": label, "zones": zones, "release": round(min(20.0, max(0.01, release)), 3), "skipped": skipped}
