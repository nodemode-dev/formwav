"""The parts of formwav's bundle that no package manager lists, for scripts/notices.py: the code and data vendored into
the repository, and the shared libraries the helpers load, which the build copies from the build machine (on macOS
Homebrew's, on Windows the DLLs the build scripts gather) into the app. LICENSES.md says why each one is there."""

from __future__ import annotations

import glob
import json
import os
from typing import List, Optional, Tuple

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _pinned(name: str) -> str:
    with open(os.path.join(REPO, "backend", f"{name}.json"), encoding="utf-8") as handle:
        return json.load(handle)["version"]


# name, version, SPDX licence, source, the licence files in the repository, note
VENDORED = (
    ("libnyquist", "2.4.2", "LicenseRef-Nyquist (BSD-style)", "https://www.cs.cmu.edu/~music/nyquist/",
     ("native/formwav-nyquist/libnyquist/LICENSE.txt", "native/formwav-nyquist/libnyquist/nyquist/license.txt"),
     "Nyquist 3.15 and XLISP as vendored in the 2.4.2 libnyquist; built into the fwnyq helper, with its runtime files."),
    ("vamp-plugin-sdk", "2.10", "LicenseRef-Vamp (BSD-style)", "https://www.vamp-plugins.org/",
     ("native/formwav-vamp/sdk/COPYING",), "The Vamp host SDK, built into the fwvamp helper."),
    ("cmudict", "74790861", "LicenseRef-CMU (BSD-style)", "https://github.com/cmusphinx/cmudict",
     ("backend/app/services/cmudict/LICENSE",), "The dictionary file, unmodified, inside the engine."),
    ("vocalset", "1.2", "CC-BY-4.0", "https://doi.org/10.5281/zenodo.1442513", (),
     ("VocalSet: A Singing Voice Dataset, by Julia Wilkins, Prem Seetharaman, Alison Wahl and Bryan Pardo (Northwestern "
      "University, 2018). Two recordings, trimmed to six seconds, resampled to 24 kHz mono 16-bit and given prompt metadata "
      "made by formwav, are inside the engine. The licence is at https://creativecommons.org/licenses/by/4.0/legalcode.")),
    ("formsync", _pinned("formsync"), "Apache-2.0",
     f"https://github.com/nodemode-dev/formai-binaries/releases/tag/formsync-{_pinned('formsync')}", (),
     ("Fetched by setup/formsync.py, checked against the sha256 in backend/formsync.json, unpacked into "
      "backend/vendor/formsync and frozen into the engine. The same owner and licence as formwav: its licence text is "
      "formwav's LICENSE.")),
)

# name, SPDX licence, source, Homebrew formula, the licence files to read from its keg (globs), note
LIBRARIES = (
    ("libsndfile", "LGPL-2.1-or-later", "https://libsndfile.github.io/libsndfile/", "libsndfile", ("COPYING", "AUTHORS"), ""),
    ("libflac", "BSD-3-Clause", "https://xiph.org/flac/", "flac", ("COPYING.Xiph", "AUTHORS"),
     "Only the FLAC library ships (loaded by libsndfile); its command-line tools and their GPL licence do not."),
    ("libogg", "BSD-3-Clause", "https://xiph.org/ogg/", "libogg", ("COPYING", "AUTHORS"), ""),
    ("libvorbis", "BSD-3-Clause", "https://xiph.org/vorbis/", "libvorbis", ("COPYING", "AUTHORS"), ""),
    ("opus", "BSD-3-Clause", "https://opus-codec.org/", "opus", ("COPYING", "AUTHORS"), ""),
    ("mpg123", "LGPL-2.1-only", "https://www.mpg123.de/", "mpg123", ("COPYING", "AUTHORS"), ""),
    ("lame", "LGPL-2.0-or-later", "https://lame.sourceforge.io/", "lame", ("COPYING", "LICENSE"), ""),
    ("portaudio", "MIT", "https://www.portaudio.com/", "portaudio", ("LICENSE.txt",), ""),
    ("lilv", "ISC", "https://drobilla.net/software/lilv", "lilv", ("COPYING", "AUTHORS"), ""),
    ("serd", "ISC", "https://drobilla.net/software/serd", "serd", ("COPYING", "AUTHORS"), ""),
    ("sord", "ISC", "https://drobilla.net/software/sord", "sord", ("COPYING", "AUTHORS"), ""),
    ("sratom", "ISC", "https://drobilla.net/software/sratom", "sratom", ("COPYING",), ""),
    ("zix", "ISC", "https://gitlab.com/drobilla/zix", "zix", ("COPYING",), ""),
)
LIBRARY_NOTE = ("A separate shared library the helpers load, copied from the build machine: on macOS into "
                "formwav.app/Contents/Frameworks, on Windows beside the helpers; on Linux the system's copy is used and "
                "not bundled. It can be replaced with another build of the same library.")
LINUX_ONLY = (
    ("webkitgtk", "LGPL-2.1-or-later", "https://webkitgtk.org/"),
    ("gtk", "LGPL-2.1-or-later", "https://www.gtk.org/"),
    ("glib", "LGPL-2.1-or-later", "https://gitlab.gnome.org/GNOME/glib"),
)
LINUX_NOTE = ("Carried by the Linux AppImage only, as the build machine's separate shared libraries; their licence files "
              "travel with that distribution's packages. The LGPL-2.1 text is at "
              "https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt and among the shared texts below.")


def _read(path: str) -> str:
    with open(path, encoding="utf-8", errors="replace") as handle:
        return handle.read()


def vendored(repo: str) -> List[Tuple[str, str, str, str, List[Tuple[str, str]], str]]:
    rows = []
    for name, version, licence, source, rels, note in VENDORED:
        files = [(rel, _read(os.path.join(repo, rel))) for rel in rels if os.path.isfile(os.path.join(repo, rel))]
        rows.append((name, version, licence, source, files, note))
    return rows


def keg(formula: str) -> Optional[str]:
    """The Homebrew keg of a formula on this machine, or None without Homebrew or that formula."""
    for prefix in (os.environ.get("HOMEBREW_PREFIX"), "/opt/homebrew", "/usr/local"):
        if prefix and os.path.isdir(os.path.join(prefix, "opt", formula)):
            return os.path.realpath(os.path.join(prefix, "opt", formula))
    return None


def library_files(folder: str, patterns: Tuple[str, ...]) -> List[Tuple[str, str]]:
    files = []
    for pattern in patterns:
        for path in sorted(glob.glob(os.path.join(folder, pattern))):
            if os.path.isfile(path):
                files.append((os.path.basename(path), _read(path)))
    return files
