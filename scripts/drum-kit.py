#!/usr/bin/env python3
"""Writes the beat maker's drum kit: eleven one-shot samples synthesized from sine sweeps, square-wave clusters and
band-limited noise, so the kit is formwav's own (Apache-2.0) and carries no recording. The noise is seeded, so a run
writes the same files. Mono, 44.1 kHz, 16-bit, each normalized to a 0.89 peak with a 5 ms fade at its end, into
frontend/public/kits/formwav/, which Vite copies into frontend/dist. Needs numpy. Run from anywhere:

    python3 scripts/drum-kit.py
"""
from __future__ import annotations

import wave
from pathlib import Path

import numpy as np

SR = 44100
OUT = Path(__file__).resolve().parent.parent / "frontend" / "public" / "kits" / "formwav"
rng = np.random.default_rng(48)


def t(sec: float) -> np.ndarray:
    return np.arange(int(SR * sec)) / SR


def env(x: np.ndarray, a: float, d: float) -> np.ndarray:
    n = len(x)
    e = np.exp(-np.arange(n) / (SR * d))
    k = int(SR * a)
    if k:
        e[:k] *= np.linspace(0, 1, k)
    return x * e


def hp(x: np.ndarray, c: float = 0.9) -> np.ndarray:
    y = np.zeros_like(x)
    prev = 0.0
    px = 0.0
    for i, v in enumerate(x):
        prev = c * (prev + v - px)
        px = v
        y[i] = prev
    return y


def bp_noise(n: int, lo: float, hi: float) -> np.ndarray:
    spec = np.fft.rfft(rng.standard_normal(n))
    f = np.fft.rfftfreq(n, 1 / SR)
    spec[(f < lo) | (f > hi)] = 0
    x = np.fft.irfft(spec, n)
    return x / (np.abs(x).max() + 1e-9)


def save(name: str, x: np.ndarray, peak: float = 0.89) -> None:
    x = x / (np.abs(x).max() + 1e-9) * peak
    fade = min(len(x), int(SR * 0.005))
    x[-fade:] *= np.linspace(1, 0, fade)
    with wave.open(str(OUT / f"{name}.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((x * 32767).astype("<i2").tobytes())


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    tt = t(0.6)
    f = 48 + 110 * np.exp(-tt * 30)
    save("kick", env(np.sin(2 * np.pi * np.cumsum(f) / SR), 0.001, 0.22) + 0.15 * env(bp_noise(len(tt), 1000, 5000), 0, 0.004))
    tt = t(0.35)
    body = env(np.sin(2 * np.pi * 185 * tt) + 0.5 * np.sin(2 * np.pi * 330 * tt), 0.001, 0.07)
    save("snare", 0.6 * body + env(bp_noise(len(tt), 1500, 9000), 0.001, 0.09))
    n = int(SR * 0.4)
    clap = np.zeros(n)
    nz = bp_noise(n, 900, 3500)
    for k, off in enumerate([0, 0.011, 0.022, 0.033]):
        s = int(SR * off)
        seg = env(nz[s:], 0.0005, 0.12 if k == 3 else 0.006)
        clap[s:] += seg[: n - s]
    save("clap", clap)
    save("closed-hat", env(bp_noise(int(SR * 0.12), 7000, 16000), 0.0005, 0.025))
    save("open-hat", env(bp_noise(int(SR * 0.6), 6500, 16000), 0.0005, 0.22))
    for name, f0, d in [("low-tom", 98, 0.25), ("high-tom", 165, 0.2)]:
        tt = t(0.7)
        f = f0 * (1 + 0.6 * np.exp(-tt * 25))
        save(name, env(np.sin(2 * np.pi * np.cumsum(f) / SR), 0.001, d) + 0.05 * env(bp_noise(len(tt), 800, 4000), 0, 0.01))
    tt = t(0.12)
    save("rim", env(np.sin(2 * np.pi * 1700 * tt) + 0.6 * bp_noise(len(tt), 2000, 8000), 0.0003, 0.012))
    tt = t(0.5)
    square = lambda fr: np.sign(np.sin(2 * np.pi * fr * tt))
    save("cowbell", env(hp(0.5 * square(562) + 0.5 * square(845), 0.97), 0.001, 0.09))
    tt = t(1.8)
    metal = sum(np.sign(np.sin(2 * np.pi * fr * tt)) for fr in [205, 304, 369, 522, 540, 800])
    save("crash", env(0.6 * bp_noise(len(tt), 3000, 15000) + 0.4 * hp(metal / 6, 0.6), 0.001, 0.55))
    tt = t(1.2)
    ride = sum(np.sin(2 * np.pi * fr * tt) for fr in [3150, 4260, 5310, 6720])
    save("ride", env(0.5 * ride / 4 + 0.35 * bp_noise(len(tt), 5000, 14000), 0.0005, 0.4))
    print(f"wrote {len(list(OUT.glob('*.wav')))} samples to {OUT}")


if __name__ == "__main__":
    main()
