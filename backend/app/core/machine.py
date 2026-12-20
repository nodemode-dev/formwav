"""The processor and system names `platform.machine()` and `platform.system()` give, without asking WMI on Windows.

On Windows, Python 3.12's platform module answers these through WMI queries that have no time limit, so one machine whose
WMI service never answers holds the caller for good. Windows sets the same names in the environment of every process.
`no_wmi` makes the platform module itself take the answers it gave before 3.12 (sys.getwindowsversion, `ver` and those
environment variables), so a library that asks it, such as onnxruntime at import, is not held either.
"""

from __future__ import annotations

import os
import platform
import sys


def machine() -> str:
    if sys.platform == "win32":
        return os.environ.get("PROCESSOR_ARCHITEW6432") or os.environ.get("PROCESSOR_ARCHITECTURE") or "AMD64"
    return platform.machine()


def system_name() -> str:
    if sys.platform == "win32":
        return "Windows"
    return platform.system()


def _not_asked(*_keys):
    raise OSError("WMI is not asked by the engine")


def no_wmi(on: str = sys.platform) -> bool:
    if on != "win32" or not hasattr(platform, "_wmi_query"):
        return False
    platform._wmi_query = _not_asked
    return True
