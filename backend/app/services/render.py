import math
import struct

from ..core.paths import media_dir
from . import media


class RenderError(ValueError):
    pass


#: Track effect kinds, as the core's stage codes (formwav-dsp fx.rs).
FX_KINDS = {"highpass": 1, "lowpass": 2, "peak": 3, "lowshelf": 4, "highshelf": 5, "compressor": 6, "denoise": 7, "reverb": 8, "echo": 9, "chorus": 10, "limiter": 11, "tremolo": 12, "gate": 13, "phaser": 14, "flanger": 15, "voice": 16, "dehum": 17, "declick": 18, "dereverb": 19, "processor": 20, "plugin": 21, "rack": 22}
#: The stages that must see a track's sum, so a track carrying one plays through a bus of its own: every kind but the
#: five filters, which are linear and run per clip.
ON_THE_SUM = (6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22)
#: v2.42.0: a rack in the core's stream: RACK (the mix), each chain's RACK_CHAIN (gain dB, pan, 1 muted) and its
#: stages, then RACK_END; the core makes it one stage of the chain (formwav-dsp fx.rs Rack).
RACK, RACK_CHAIN, RACK_END = 22, 23, 24
#: The session's pan law for a mono source (the core's codes; absent is the balance every session had).
PAN_LAWS = {"-3": 1, "-4.5": 2, "-6": 3}


def _number(v: float) -> str:
    return str(int(v)) if float(v).is_integer() else repr(float(v))


def processor_spec(f: dict) -> str:
    """A processor entry as the core's spec, "id;param=value;...", numbers written as the browser writes them."""
    values = f.get("values") if isinstance(f.get("values"), dict) else {}
    parts = [str(f.get("id", ""))]
    parts += [f"{k}={_number(v)}" for k, v in values.items() if isinstance(k, str) and not set(k) & {";", "="} and isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)]
    return ";".join(parts)


def native_chains(chains: list[tuple]) -> tuple[list[tuple], list[str]]:
    """Chains as the core takes them: each processor stage's spec moved to a list the stage names by its place."""
    processors: list[str] = []
    out = []
    for ch in chains:
        if ch[2] == 20:
            processors.append(ch[3])
            ch = (*ch[:3], float(len(processors) - 1), *ch[4:])
        out.append(ch)
    return out, processors


def native_plugins(chains: list[tuple]) -> tuple[list[tuple], list[tuple]]:
    """S17: chains as the core takes them: each hosted plug-in stage's entry (21) moved to a list the stage names by its
    place, as (path, saved state bytes or None, [(parameter id, value)]); only a CLAP plug-in the scan found is loaded
    (plugins.live_insert, which raises MediaError otherwise)."""
    from . import plugins as hosted

    found: list[tuple] = []
    out = []
    for ch in chains:
        if ch[2] == 21:
            found.append(hosted.live_insert(ch[3]))
            ch = (*ch[:3], float(len(found) - 1), *ch[4:])
        out.append(ch)
    return out, found


def core_mix(native, hosted: list[tuple], *args) -> tuple:
    """The core's render of a plan. A plug-in that will not start, or stops halfway, ends it with a message that names
    the plug-in: a mix that lacks it from there on is not the mix asked for."""
    from . import plugins

    try:
        return native.render(*args)
    except ValueError as err:
        text = str(err)
        path = next((p for p, _, _ in hosted if text.startswith(f"{p}: ")), None)
        raise RenderError(text if path is None else plugins.insert_label(path) + text[len(path):]) from err


def _stage(f: dict) -> tuple | None:
    """An effect entry as a core stage (kind, a, b, c, d, e); None when bypassed or unknown. Filters carry frequency,
    gain and Q; the compressor carries threshold, ratio, attack and release (ms) and makeup gain."""
    kind = FX_KINDS.get(f.get("kind")) if isinstance(f, dict) else None
    if not kind or f.get("bypass"):
        return None
    if kind == RACK:  # v2.42.0: carried whole until _flat spells it out for the core
        return (RACK, f, 0.0, 0.0, 0.0, 0.0)
    if kind == 20:
        return (20, processor_spec(f), 0.0, 0.0, 0.0, 0.0)
    if kind == 21:  # S17: a hosted plug-in, its entry carried until native_plugins resolves it
        return (21, {"name": f.get("name"), "state": f.get("state"), "values": f.get("values") or {}}, 0.0, 0.0, 0.0, 0.0)
    if kind == 17:  # L6: de-hum, a = the hum in Hz, b = harmonics, c = Q
        return (17, float(f.get("baseHz", 60)), float(f.get("harmonics", 8)), float(f.get("q", 30)), 0.0, 0.0)
    if kind == 19:  # L6: de-reverb, a = reverb time T60 in s, b = the most taken down in dB
        return (19, float(f.get("t60", 0.8)), float(f.get("reductionDb", 6)), 0.0, 0.0, 0.0)
    if kind == 18:  # L6: de-click, a = threshold (times the residual's level), b = the longest click in ms
        return (18, float(f.get("sensitivity", 8)), float(f.get("maxMs", 1)), 0.0, 0.0, 0.0)
    if kind == 9:
        return (9, float(f.get("delayMs", 300)), float(f.get("feedback", 0.35)), float(f.get("mix", 0.4)), 0.0, 0.0)
    if kind == 10:
        return (10, float(f.get("rateHz", 0.8)), float(f.get("depthMs", 3)), float(f.get("mix", 0.5)), 0.0, 0.0)
    if kind == 11:
        return (11, float(f.get("ceilingDb", -1)), float(f.get("releaseMs", 80)), 0.0, 0.0, 0.0)
    if kind == 12:
        return (12, float(f.get("rateHz", 4)), float(f.get("depth", 0.5)), float(f.get("spread", 0)), 0.0, 0.0)
    if kind == 13:
        return (13, float(f.get("thresholdDb", -40)), float(f.get("releaseMs", 100)), float(f.get("rangeDb", -60)), 0.0, 0.0)
    if kind == 14:
        return (14, float(f.get("rateHz", 0.5)), float(f.get("depth", 1)), float(f.get("feedback", 0.5)), 0.0, 0.0)
    if kind == 15:
        return (15, float(f.get("rateHz", 0.25)), float(f.get("depthMs", 3)), float(f.get("feedback", 0.5)), 0.0, 0.0)
    if kind == 16:  # RX-16: the live dialogue isolate, its strength (0 to 1)
        return (16, float(f.get("strength", 1)), 0.0, 0.0, 0.0, 0.0)
    if kind == 8:  # PT-22: the realtime reverb, room size, damping, mix and width (each 0 to 1)
        return (8, float(f.get("room", 0.6)), float(f.get("damping", 0.5)), float(f.get("mix", 0.25)), float(f.get("width", 1.0)), 0.0)
    if kind == 7:  # RX-24, RX-40, RX-49: the denoiser, its reduction and sensitivity where filters carry frequency and gain
        return (7, float(f.get("reductionDb", 12)), float(f.get("sensitivityDb", 3)), 0.0, 0.0, 0.0)
    if kind == 6:
        return (6, float(f.get("thresholdDb", -20)), float(f.get("ratio", 4)), float(f.get("attackMs", 10)), float(f.get("releaseMs", 150)), float(f.get("makeupDb", 0)))
    return (kind, float(f.get("freq") or 1000), float(f.get("gainDb") or 0), float(f.get("q") or 0.707), 0.0, 0.0)


def _flat(stage: tuple) -> list[tuple]:
    """A stage as the core's stream takes it: a rack spelled out (RACK, each chain's RACK_CHAIN and its live stages,
    RACK_END; a rack inside a chain is left out), any other stage as itself."""
    if stage[0] != RACK:
        return [stage]
    rack = stage[1]
    mix = rack.get("mix")
    out: list[tuple] = [(RACK, float(mix) if isinstance(mix, (int, float)) and not isinstance(mix, bool) else 1.0, 0.0, 0.0, 0.0, 0.0)]
    for chain in rack.get("chains") or []:
        if not isinstance(chain, dict):
            continue
        out.append((RACK_CHAIN, float(chain.get("gainDb") or 0), float(chain.get("pan") or 0), 1.0 if chain.get("mute") else 0.0, 0.0, 0.0))
        out.extend(s for s in (_stage(f) for f in (chain.get("fx") or []) if isinstance(f, dict) and f.get("kind") != "rack") if s)
    out.append((RACK_END, 0.0, 0.0, 0.0, 0.0, 0.0))
    return out


def _env_gain(points: list[tuple[int, float]], t: float) -> float:
    """A dB envelope's value at t, linear in gain between points and held outside them, as the core interpolates."""
    if t <= points[0][0]:
        return 10 ** (points[0][1] / 20)
    for (t0, d0), (t1, d1) in zip(points, points[1:]):
        if t <= t1:
            g0, g1 = 10 ** (d0 / 20), 10 ** (d1 / 20)
            return g1 if t1 == t0 else g0 + (g1 - g0) * (t - t0) / (t1 - t0)
    return 10 ** (points[-1][1] / 20)


def _clip_env_gain(points: list[tuple[int, float]], t: float) -> float:
    """AU-34: a clip envelope's gain at t, interpolated in dB between points (a 2.x .aup project's clip envelopes are exponential:
    halfway between gains of 1 and 0.25 its own render measures 0.5004) and held outside them."""
    if t <= points[0][0]:
        return 10 ** (points[0][1] / 20)
    for (t0, d0), (t1, d1) in zip(points, points[1:]):
        if t <= t1:
            return 10 ** ((d1 if t1 == t0 else d0 + (d1 - d0) * (t - t0) / (t1 - t0)) / 20)
    return 10 ** (points[-1][1] / 20)


def _clip_envelope(own: list[tuple[int, float]], track: list[tuple[int, float]]) -> list[tuple[int, float]]:
    """A clip's envelope multiplied with the track's volume automation. The core interpolates in gain, so the clip's dB
    curve is sampled in steps of at most 0.1 dB, and with automation the product also at both sets of breakpoints and
    eight times inside each span; points before the session start fold into one at 0. The browser planner does the
    same, rounding halves up as JavaScript's Math.round does (floor(x + 0.5), not Python's round)."""
    times = {t for t, _ in own} | {t for t, _ in track}
    ordered = sorted(times)
    for a, b in zip(ordered, ordered[1:]):
        rise = abs(20 * math.log10(_clip_env_gain(own, b) / _clip_env_gain(own, a)))
        steps = max(8 if track else 1, math.ceil(rise / 0.1))
        times.update(math.floor(a + (b - a) * k / steps + 0.5) for k in range(1, steps))
    at = sorted({t for t in times if t >= 0} | ({0} if ordered[0] < 0 else set()))
    return [(t, 20 * math.log10(max(_clip_env_gain(own, t) * (_env_gain(track, t) if track else 1.0), 1e-6))) for t in at]


def track_volume(track: dict, vca: dict | None) -> list[tuple[int, float]] | None:
    """S9, as the browser's trackVolume: the track's fader or volume lane times its VCA's fader or lane times its trim
    lane, -300 dB where its mute lane is on; the volume lane alone (or nothing) when there is no VCA, trim or mute lane.
    Sampled at every breakpoint and eight times inside each span, a mute step two points at its time."""
    lanes = {} if track.get("autoOff") else (track.get("automation") or {})

    def pts(lane):
        return [(int(p["time"]), float(p["value"])) for p in lane] if lane else None

    volume, vca_lane, trim = pts(lanes.get("volume")), pts((vca or {}).get("automation")), pts(lanes.get("trim"))
    mute = lanes.get("mute") or None
    if not vca_lane and not trim and not mute:
        return volume
    base = sorted({t for lane in (volume, vca_lane, trim) if lane for t, _ in lane})
    times = set(base)
    for a, b in zip(base, base[1:]):
        times.update(math.floor(a + (b - a) * k / 8 + 0.5) for k in range(1, 8))
    if not times:
        times.add(0)
    steps: dict[int, tuple[bool, bool]] = {}
    for prev, cur in zip(mute or [], (mute or [])[1:]):
        if cur["value"] != prev["value"]:
            steps[int(cur["time"])] = (prev["value"] >= 0.5, cur["value"] >= 0.5)
    times.update(steps)

    def muted(t: int) -> bool:
        if not mute:
            return False
        on = mute[0]["value"] >= 0.5
        for p in mute:
            if p["time"] <= t:
                on = p["value"] >= 0.5
        return on

    track_gain = 10 ** (float(track.get("gainDb", 0)) / 20)
    vca_gain = 10 ** (float((vca or {}).get("gainDb", 0)) / 20)

    def gain(t: int) -> float:
        return (_env_gain(volume, t) if volume else track_gain) * (_env_gain(vca_lane, t) if vca_lane else vca_gain) * (_env_gain(trim, t) if trim else 1)

    def db(g: float, off: bool) -> float:
        return -300.0 if off else 20 * math.log10(max(g, 1e-15))

    out: list[tuple[int, float]] = []
    for t in sorted(times):
        g = gain(t)
        if t in steps:
            out += [(t, db(g, steps[t][0])), (t, db(g, steps[t][1]))]
        else:
            out.append((t, db(g, muted(t))))
    return out


def keyed_stages(fx: object) -> list[tuple[int, str]]:
    """A chain's sidechains: each live compressor or gate naming a key (a track's or a bus's id), by its place among the
    chain's live stages as _stage builds them."""
    live = [f for f in (fx if isinstance(fx, list) else []) if _stage(f)]
    return [(si, f["key"]) for si, f in enumerate(live) if f.get("kind") in ("compressor", "gate") and isinstance(f.get("key"), str) and f["key"]]


def key_refs(doc: dict) -> set[str]:
    """The ids every sidechain in the session listens to."""
    chains = [t.get("fx") for t in doc.get("tracks") or [] if isinstance(t, dict)] + [b.get("fx") for b in doc.get("buses") or [] if isinstance(b, dict)]
    return {ref for fx in chains for _, ref in keyed_stages(fx)}


def bus_order(doc: dict) -> list[dict]:
    """S10, as the browser plans it: the buses that sound (neither muted nor playing into a muted bus), each after
    every bus that plays into it (the longest way to the master first, the document's order kept among equals)."""
    buses = [b for b in doc.get("buses") or [] if isinstance(b, dict) and isinstance(b.get("id"), str)]
    by = {b["id"]: b for b in buses}

    def path(b: dict) -> list[dict]:
        out, at = [], b
        while at is not None and all(at["id"] != x["id"] for x in out):
            out.append(at)
            at = by.get(at.get("out"))
        return out

    live = [b for b in buses if not any(x.get("mute") for x in path(b))]
    return sorted(live, key=lambda b: -len(path(b)))


def bus_outs(doc: dict) -> list[tuple[int, int]]:
    """Each routed bus's core id and the core id of the bus it plays into, ids as plan gives them (1, 2, ...)."""
    order = bus_order(doc)
    ids = {b["id"]: i + 1 for i, b in enumerate(order)}
    return [(ids[b["id"]], ids[b["out"]]) for b in order if b.get("out") in ids]


def master_lane(doc: dict) -> tuple[float, list[tuple[int, float]] | None]:
    """S9: the master fader in dB and its volume lane, which replaces it (the fader then 0 dB) while present."""
    pts = doc.get("masterAutomation") or []
    if pts:
        return 0.0, [(int(p["time"]), float(p["value"])) for p in pts]
    return float(doc.get("masterGainDb") or 0), None


FADE_SHAPES = {"linear": 0, "equal-power": 1, "s-curve": 2, "exponential": 3, "logarithmic": 4}


def _fade_code(clip: dict) -> int:
    """The core's fade code for a clip's two edges, as the browser's fadeCode: the fade-in's shape, and the fade-out's
    (plus one) in the high four bits when it has one of its own that differs (render.rs fade_shapes)."""
    a = FADE_SHAPES.get(clip.get("fadeShape") or "linear", 0)
    b = FADE_SHAPES.get(clip.get("fadeOutShape") or "", a)
    return a if b == a else a + 16 * (b + 1)


def plan(doc: object, own_buses: list | None = None, routes: list | None = None, keys: list | None = None) -> tuple[int, dict[str, int], list[tuple], int, int]:
    """The session as the core's lists. `own_buses` collects each placed track's own bus (its core id, the track's
    index); `routes` each own bus of a track routed to a user bus (its core id, the user bus's), C7: pass them to the
    core with bus_outs. `keys` collects the sidechains (bus core id, stage, key bus core id, 0 for silence)."""
    own_buses = [] if own_buses is None else own_buses
    routes = [] if routes is None else routes
    keys = [] if keys is None else keys
    if not isinstance(doc, dict) or not isinstance(doc.get("tracks"), list) or not isinstance(doc.get("media"), dict):
        raise RenderError("not a session document")
    rate = doc.get("sampleRate")
    if not isinstance(rate, int) or rate <= 0:
        raise RenderError("the session has no valid sample rate")
    tracks = [t for t in doc["tracks"] if isinstance(t, dict)]
    soloed = any(t.get("solo") and not t.get("inactive") for t in tracks)
    buses: dict[str, tuple[int, float, float]] = {}
    muted_buses: set[str] = set()
    bus_chains: list[tuple] = []
    # sidechains as (bus core id, stage, the id the key names), resolved once every bus has its core id
    keyed: list[tuple[int, int, str]] = []
    refs = key_refs(doc)
    live = bus_order(doc)
    muted_buses.update(b["id"] for b in doc.get("buses") or [] if isinstance(b, dict) and isinstance(b.get("id"), str) and b not in live)
    for bus in live:
        buses[bus["id"]] = (len(buses) + 1, math.pow(10, float(bus.get("gainDb", 0)) / 20), float(bus.get("pan") or 0))
        # A bus's own effects (a routing folder processes the summed stem) run on its sum, in order.
        bus_chains.extend((1, len(buses) - 1, *x) for s in (_stage(f) for f in (bus.get("fx") or [])) if s for x in _flat(s))
        keyed.extend((len(buses), si, ref) for si, ref in keyed_stages(bus.get("fx")))
    sources: dict[str, int] = {}
    clips: list[tuple] = []
    owners: list[int] = []  # PT-38, AA-11: each clip's track (its index in tracks), for the 5.1 bus's placements
    envelopes: list[tuple] = []
    fx: list[tuple] = []
    fx_auto: list[tuple] = []
    comps: list[tuple] = []  # PT-33: (clip index, filters ahead of it, threshold dB, ratio, attack ms, release ms, makeup dB)
    bus_auto: list[tuple] = []  # (bus index, stage, param, envelope): a track's filter automation on its own bus
    chains: list[tuple] = list(bus_chains)
    end = 0
    skipped = 0
    vcas = {v["id"]: v for v in (doc.get("vcas") or []) if isinstance(v, dict) and isinstance(v.get("id"), str)}
    for track in tracks:
        # A VCA master scales and mutes its members without carrying their audio.
        vca = vcas.get(track.get("vcaId"))
        silent = bool(track.get("inactive") or track.get("mute") or (vca and vca.get("mute")) or (soloed and not track.get("solo") and not track.get("soloSafe")) or track.get("busId") in muted_buses)
        # a muted or soloed-away track a sidechain listens to still plays into its own bus, silent there, as the key
        if silent and (track.get("inactive") or track.get("id") not in refs):
            continue
        bus_index = buses[track["busId"]][0] if track.get("busId") in buses else 0
        # automation Off plays the static fader and pan and the filters as set, the lanes kept
        off = bool(track.get("autoOff"))
        automation = {} if off else (track.get("automation") or {})
        # input trim and polarity come before the inserts: in the clip's gain, which reaches a track's own bus first
        trim_db = float(track.get("trimDb") or 0)
        polarity = -1.0 if track.get("invert") else 1.0
        gain_env = pan_env = 0
        volume_pts = track_volume(track, vca)
        folded = bool(vca and vca.get("automation")) or bool(automation.get("trim") or automation.get("mute"))
        if volume_pts:
            envelopes.append((volume_pts, True))
            gain_env = len(envelopes)
        if automation.get("pan"):
            envelopes.append(([(int(p["time"]), float(p["value"])) for p in automation["pan"]], False))
            pan_env = len(envelopes)
        track_db = (0.0 if gain_env else float(track.get("gainDb", 0))) + (float(vca.get("gainDb", 0)) if vca and not folded else 0.0)
        track_pan = 0.0 if pan_env else float(track.get("pan") or 0)

        stages = [s for s in (_stage(f) for f in (track.get("fx") or [])) if s]
        fader_db = 0.0  # S17: the part of the track's level its own bus applies after the inserts
        if any(s[0] in ON_THE_SUM for s in stages) or track.get("id") in refs:  # a sidechain's key, a compressor, a reverb's tail (PT-22), the stages that delay their signal (RX-16: buses are where the core cancels latency), a processor
            # A compressor is nonlinear, so it must see the track's sum: the track plays through a bus of its own
            # (centre) whose chain is the track's whole chain, in order; C7: a track routed to a user bus has one too,
            # playing into that bus. S17: the bus plays at the track's fader (and its VCA's), so the fader comes after
            # the inserts; a volume lane still rides the clips, ahead of them.
            user_bus = bus_index
            if not doc.get("fadersBeforeInserts"):  # a session mixed before v2.18.5 keeps its faders on the clips
                fader_db, track_db = track_db, 0.0
            buses[f"__track:{track.get('id')}"] = (len(buses) + 1, 0.0 if silent else math.pow(10, fader_db / 20), 0.0)
            bus_index = len(buses)
            keyed.extend((bus_index, si, ref) for si, ref in keyed_stages(track.get("fx")) if ref != track.get("id"))
            if user_bus:
                routes.append((bus_index, user_bus))
            elif isinstance(track.get("surround"), dict):
                own_buses.append((bus_index, tracks.index(track)))
            chains.extend((1, bus_index - 1, *x) for s in stages for x in _flat(s))
            # the filters' automation (PT-19) goes with them onto the bus, numbered by the bus chain's stages
            live = [f for f in (track.get("fx") or []) if _stage(f)]
            for si, f in enumerate([] if off else live):
                if FX_KINDS.get(f.get("kind")) not in (1, 2, 3, 4, 5):
                    continue
                for param, key in enumerate(("freq", "gain", "q")):
                    pts = (f.get("automation") or {}).get(key)
                    if pts:
                        envelopes.append(([(int(p["time"]), float(p["value"])) for p in pts], False))
                        bus_auto.append((bus_index - 1, si, param, len(envelopes)))
            stages = []
        else:
            # Only filters are left here: linear, they run per clip.
            stages = [s[:4] for s in stages if s[0] not in (6, 8, 16, 20)]
        # The filters' parameter automation (PT-19), numbered by the clip stages above (bypassed, unknown, compressor,
        # reverb and dialogue isolate entries skipped, as the browser's flatFxAuto does); each becomes one envelope
        # (natural units) for the track.
        auto_envs: list[tuple[int, int, int]] = []
        if stages and not off:
            filters = [f for f in (track.get("fx") or []) if (_stage(f) or (6,))[0] not in (6, 8, 16, 20)]
            for si, f in enumerate(filters):
                for param, key in enumerate(("freq", "gain", "q")):
                    pts = (f.get("automation") or {}).get(key)
                    if pts:
                        envelopes.append(([(int(p["time"]), float(p["value"])) for p in pts], False))
                        auto_envs.append((si, param, len(envelopes)))
        for clip in track.get("clips", []):
            if clip.get("mute"):
                continue
            if clip.get("gainBypass"):
                clip = {**clip, "gainDb": 0, "envelope": []}
            # A pitched clip plays its derived render (non-destructive pitch; same length as the original).
            play_id = clip.get("pitchMediaId") if clip.get("pitchMediaId") in doc["media"] else clip.get("mediaId")
            info = doc["media"].get(play_id)
            if not isinstance(info, dict):
                continue
            if info.get("sampleRate") != rate:
                skipped += 1
                continue
            source = sources.setdefault(play_id, len(sources) + 1)
            gain = polarity * math.pow(10, (track_db + trim_db + float(clip.get("gainDb", 0))) / 20)
            start, length = int(clip["start"]), int(clip["length"])
            fade_shape = _fade_code(clip)
            clip_env = gain_env
            main_pts = volume_pts or []
            own_line: list[tuple[int, float]] = []
            if clip.get("envelope"):
                own = [(start + int(p["at"]) - int(clip.get("sourceIn", 0)), float(p["db"])) for p in clip["envelope"]]
                own_line = own
                main_pts = _clip_envelope(own, volume_pts or [])
                envelopes.append((main_pts, True))
                clip_env = len(envelopes)
            clips.append((source, start, int(clip.get("sourceIn", 0)), length, gain, track_pan, int(clip.get("fadeIn") or 0), int(clip.get("fadeOut") or 0), fade_shape, bus_index, clip_env, pan_env))
            owners.append(tracks.index(track))
            # PT-33, as the player's clipChain: the clip's own filters, then its own compressor (its threshold lowered by
            # the clip gain, which the core applies after the chain), then the track's filters, whose automation moves
            # past the clip's stages
            own = [s for s in (_stage(f) for f in (clip.get("fx") or [])) if s]
            own_filters = [s[:4] for s in own if s[0] not in (6, 8, 16, 20, 21)]  # a plug-in plays on a track's sum only
            own_comp = next((s for s in own if s[0] == 6), None)
            ahead = len(own_filters) + (1 if own_comp else 0)
            chain = own_filters + stages
            comp = (len(own_filters), own_comp[1] - float(clip.get("gainDb") or 0), *own_comp[2:6]) if own_comp else None

            def add_chain(index: int) -> None:
                fx.extend((index, *stage) for stage in chain)
                fx_auto.extend((index, si + ahead, param, env) for si, param, env in auto_envs)
                if comp:
                    comps.append((index, *comp))

            add_chain(len(clips) - 1)
            # PT-18, post-fader sends (as the player plans them): the clip again into the send's bus at the send level,
            # with its own copy of the inserts and their automation
            main = clips[-1]
            for send in [] if silent else track.get("sends") or []:
                if send.get("busId") not in buses or send.get("busId") in muted_buses or send.get("mute"):
                    continue
                # S10: a pre-fader send takes the clip before the track's fader, volume lane and VCA (after trim,
                # polarity and the clip's own gain and line); a send's own pan replaces the track's
                pre = bool(send.get("pre"))
                base_gain = polarity * math.pow(10, (trim_db + float(clip.get("gainDb", 0))) / 20) if pre else main[4] * math.pow(10, fader_db / 20)
                base_pts = (_clip_envelope(own_line, []) if own_line else []) if pre else main_pts
                lane = [] if off else [(int(p["time"]), float(p["value"])) for p in (send.get("automation") or [])]
                level = 1.0 if lane else 10 ** (float(send.get("gainDb", 0.0)) / 20)
                send_env = main[10]
                if pre:
                    send_env = 0
                    if base_pts:
                        envelopes.append((base_pts, True))
                        send_env = len(envelopes)
                if lane:
                    envelopes.append((_clip_envelope(lane, base_pts), True))
                    send_env = len(envelopes)
                has_pan = isinstance(send.get("pan"), (int, float))
                send_pan = float(send["pan"]) if has_pan else main[5]
                clips.append((*main[:4], base_gain * level, send_pan, *main[6:9], buses[send["busId"]][0], send_env, 0 if has_pan else main[11]))
                owners.append(tracks.index(track))
                add_chain(len(clips) - 1)
            if not silent:
                end = max(end, start + length)
    # a key naming a playing track's or bus's id listens to its bus; one naming a muted bus or a silenced track hears
    # silence; one naming nothing in the session (a removed track) is left out, the stage hearing its own signal
    named = {b["id"] for b in doc.get("buses") or [] if isinstance(b, dict)} | {t.get("id") for t in tracks}
    for bus_id, si, ref in keyed:
        if ref in named:
            keys.append((bus_id, si, (buses.get(ref) or buses.get(f"__track:{ref}") or (0,))[0]))
    return rate, sources, clips, end, skipped, list(buses.values()), envelopes, fx, chains, fx_auto, comps, owners, bus_auto


#: Sample data past this many bytes cannot be sized in a RIFF header's 32 bits, so the file is written as RF64.
RF64_ABOVE = 0xFFFFFFFF - 36


def wav_head(chunks: bytes, data_bytes: int, frames: int, after: int = 0, wide: bytes = b"RF64") -> bytes:
    """A WAV up to its first sample: `chunks` ahead of `data_bytes` of samples, with `after` bytes of chunks to come
    behind them. Where 32 bits cannot hold the size (EBU Tech 3306, and ITU-R BS.2088 with `wide` BW64), both sizes read
    0xFFFFFFFF and a ds64 chunk holds them, with the frame count, in 64 bits."""
    size = 4 + len(chunks) + 8 + data_bytes + after
    if size - 36 > RF64_ABOVE:
        ds64 = b"ds64" + struct.pack("<IQQQI", 28, size + 36, data_bytes, frames, 0)
        return wide + struct.pack("<I", 0xFFFFFFFF) + b"WAVE" + ds64 + chunks + b"data" + struct.pack("<I", 0xFFFFFFFF)
    return b"RIFF" + struct.pack("<I", size) + b"WAVE" + chunks + b"data" + struct.pack("<I", data_bytes)


def float32_head(data_bytes: int, rate: int, channels: int = 2) -> bytes:
    fmt = b"fmt " + struct.pack("<IHHIIHH", 16, 3, channels, rate, rate * 4 * channels, 4 * channels, 32)
    return wav_head(fmt, data_bytes, data_bytes // (4 * channels))


def wav_float32_stereo(interleaved: bytes, rate: int, channels: int = 2) -> bytes:
    return float32_head(len(interleaved), rate, channels) + interleaved


def as_bytes(samples) -> memoryview:
    """An array's samples as little-endian 32-bit float bytes, frame by frame, without another copy where it holds them so."""
    import numpy as np

    return np.ascontiguousarray(samples, dtype="<f4").reshape(-1).view(np.uint8).data


#: Frames worked on at once where a whole mix would need several times its size beside it.
BLOCK = 1 << 18


def _speeds(doc: dict):
    """AU-36: the time track as playback speed at session positions (linear between its points, or a steady ratio with
    timeTrackLog, held outside them), as playback reads it; None without one."""
    import numpy as np

    curve = [(float(p.get("at", 0)), float(p.get("speed", 1))) for p in (doc.get("timeTrack") or [])]
    if not curve:
        return None
    at = np.array([a for a, _ in curve])
    speed = np.clip(np.array([s for _, s in curve]), 0.25, 4.0)
    if doc.get("timeTrackLog"):
        return lambda pos: np.exp(np.interp(pos, at, np.log(speed)))
    return lambda pos: np.interp(pos, at, speed)


def _output_times(speeds, length: int):
    """The output time of session positions, the integral of 1 / speed, block by block: each block's first position, and
    the times of its positions and of the one after them."""
    import numpy as np

    reached = 0.0
    for a in range(0, length, BLOCK):
        pos = np.arange(a, min(length, a + BLOCK), dtype=np.float64)
        times = np.cumsum(np.concatenate([[reached], 1.0 / speeds(pos)]))
        yield a, times
        reached = float(times[-1])


def check_range(start: int, stop: int | None) -> None:
    if start < 0 or (stop is not None and stop <= start):
        raise RenderError("the range must start at 0 or later and end after it starts")


def _output_length(speeds, length: int) -> int:
    return int([times[-2] for _, times in _output_times(speeds, length)][-1]) + 1


def mix_frames(doc: dict, start: int = 0, stop: int | None = None) -> int:
    """How many frames `render` gives for the session, or for a range of it, without rendering it."""
    check_range(start, stop)
    if stop is not None:
        return int(stop) - int(start)
    length, speeds = max(1, plan(doc)[3]), _speeds(doc)
    return (length if speeds is None else _output_length(speeds, length)) - int(start)


def output_frames(doc: dict, positions: list[int]) -> list[int]:
    """Where session positions lie in an export that follows the time track; the positions themselves without one."""
    import numpy as np

    speeds = _speeds(doc)
    if speeds is None or not positions:
        return list(positions)
    wanted = np.maximum(np.array(positions, dtype=np.int64), 0)
    out = np.zeros(len(wanted))
    for a, times in _output_times(speeds, int(wanted.max()) + 1):
        here = (wanted >= a) & (wanted < a + len(times) - 1)
        out[here] = times[wanted[here] - a]
    return [round(float(t)) for t in out]


def follow_time_track(doc: dict, mix):
    """AU-36: a mix (frames by channels) read at the time track's speed, pitch following, as playback plays it: output
    time to session position is inverted by interpolation, and the samples are read between frames the same way."""
    import numpy as np

    speeds = _speeds(doc)
    if speeds is None:
        return mix
    length = len(mix)
    frames = _output_length(speeds, length)
    out = np.empty((frames, mix.shape[1]), dtype="<f4")
    done = 0
    for a, times in _output_times(speeds, length):
        last = min(a + BLOCK, length - 1)
        times = times[: last - a + 1]
        until = frames if a + BLOCK >= length else min(frames, math.ceil(times[-1]))
        if until <= done:
            continue
        pos = np.arange(a, last + 1, dtype=np.float64)
        source = np.interp(np.arange(done, until, dtype=np.float64), times, pos)
        for c in range(mix.shape[1]):
            out[done:until, c] = np.interp(source, pos, mix[a : last + 1, c])
        done = until
    return out


def peak_of(samples) -> float:
    return max(float(samples.max()), -float(samples.min())) if samples.size else 0.0


def dbfs(peak: float) -> str:
    return f"{20 * math.log10(peak):.2f}" if peak > 0 else "-inf"


def render(doc: object, start: int = 0, stop: int | None = None) -> dict:
    """The session's stereo mix, or the frames from `start` to `stop` of it: a stop past the last clip renders on into
    the buses' tails, then silence."""
    native = media._require_core()
    own_buses: list = []
    routes: list = []
    keys: list = []
    rate, sources, clips, end, skipped, buses, envelopes, fx, chains, fx_auto, comps, owners, bus_auto = plan(doc, own_buses, routes, keys)
    check_range(start, stop)
    length = max(1, end) if stop is None or doc.get("timeTrack") else max(1, end, int(stop))
    loaded = []
    for media_id, source in sources.items():
        media._check_id(media_id)
        path = media_dir() / f"{media_id}.wav"
        if not path.exists():
            raise KeyError(media_id)
        loaded.append((source, path.read_bytes()))
    chains = chains + [(2, 0, *s) for s in (_stage(f) for f in (doc.get("masterFx") or [])) if s]
    # PT-38, AA-11: a session hearing its 5.1 as a fold-down plays the core's six-channel bus folded to stereo, here as
    # in playback, so the stereo mix and the 5.1 export's fold-down are the same computation
    from .surround import bus_places_for, layout_id, places_for

    # PT-42, S16: in the session's layout (5.1 when unset, first-order ambisonics folded through two cardioids)
    spatial = layout_id(doc)
    folding = isinstance(doc, dict) and bool(doc.get("surroundFold"))
    places = places_for(doc, owners) if folding else []
    on_buses = bus_places_for(doc, own_buses) if folding else []
    if folding and on_buses and not places:
        places = [(len(clips), [0.0, 1.0, 0.0, 100.0, 0.0, -120.0])]
    chains, processors = native_chains(chains)
    chains, hosted = native_plugins(chains)
    master_db, master_pts = master_lane(doc)
    if master_pts:
        envelopes.append((master_pts, True))
    interleaved, peak_left, peak_right = core_mix(native, hosted, loaded, clips, length, buses, envelopes, master_db, float(rate), fx, [], chains, fx_auto, comps, places, bool(places), spatial, processors, bus_auto, PAN_LAWS.get(doc.get("panLaw"), 0), len(envelopes) if master_pts else 0, bus_outs(doc) + routes, on_buses, hosted, keys)
    frames = length
    if doc.get("timeTrack"):
        import numpy as np

        warped = follow_time_track(doc, np.frombuffer(bytes(interleaved), dtype="<f4").reshape(-1, 2))
        interleaved = warped.tobytes()
        peak_left, peak_right = peak_of(warped[:, 0]), peak_of(warped[:, 1])
        frames = len(warped)
        del warped
    if start or stop is not None:
        import numpy as np

        mix = np.frombuffer(bytes(interleaved), dtype="<f4").reshape(-1, 2)
        a = min(int(start), len(mix))
        b = len(mix) if stop is None else int(stop)
        if b <= a:
            raise RenderError("the range starts after the session ends")
        part = np.zeros((b - a, 2), dtype=np.float32)
        part[: min(b, len(mix)) - a] = mix[a : min(b, len(mix))]
        del mix
        interleaved = part.tobytes()
        peak_left, peak_right = peak_of(part[:, 0]), peak_of(part[:, 1])
        frames = b - a
        del part
    loudness = native.loudness(interleaved, 2, rate)
    return {
        "wav": wav_float32_stereo(interleaved, rate),
        "frames": frames,
        "peakLeft": dbfs(peak_left),
        "peakRight": dbfs(peak_right),
        "loudness": f"{loudness:.2f}" if loudness is not None else "-inf",
        "skipped": skipped,
    }
