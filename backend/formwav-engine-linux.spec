# -*- mode: python ; coding: utf-8 -*-
import os
import re

from PyInstaller.utils.hooks import collect_all

datas = [
    ("../frontend/dist", "frontend_dist"),
    ("../native/formwav-nyquist/runtime", "nyquist_runtime"),
    ("../THIRD-PARTY-NOTICES.txt", "."),
    ("app/headless.mjs", "app"),
    ("app/services/ezaudio_files.json", "app/services"),
    ("app/services/soulx_files.json", "app/services"),
    ("app/services/cmudict", "app/services/cmudict"),
    ("app/services/singers", "app/services/singers"),
]
binaries = []
hiddenimports = ["app.main", "formsync"]
for package in ("uvicorn", "formwav_dsp", "app", "keyring"):
    found = collect_all(package)
    datas += found[0]
    binaries += found[1]
    hiddenimports += found[2]

a = Analysis(
    ["desktop_entry.py"],
    pathex=["vendor"],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)

SYSTEM_ONLY = re.compile(r"^lib(stdc\+\+|gcc_s)\.so(\..*)?$")
a.binaries = [entry for entry in a.binaries if not SYSTEM_ONLY.match(os.path.basename(entry[0]))]

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="formwav-engine",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
