"""Ends the engine when the app that started it closes the engine's stdin pipe.

On Windows nothing here ever waits in a read of stdin. The C runtime holds a lock on stdin for as long as a read waits,
and a library that looks at stdin while it loads (the Fortran runtime inside NumPy's OpenBLAS does) then waits for that
lock for good. The pipe is asked about instead, with a call that returns at once.
"""

from __future__ import annotations

import logging
import sys
import threading
import time

POLL = 0.25
STDIN_HANDLE = -10
CLOSED = {109, 232, 233}


def _windows_pipe():
    import ctypes

    lib = ctypes.WinDLL("kernel32", use_last_error=True)
    lib.GetStdHandle.restype = ctypes.c_void_p
    lib.GetStdHandle.argtypes = (ctypes.c_uint32,)
    lib.PeekNamedPipe.restype = ctypes.c_int
    lib.PeekNamedPipe.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32) + (ctypes.c_void_p,) * 3
    handle = lib.GetStdHandle(STDIN_HANDLE & 0xFFFFFFFF)

    def look() -> int:
        if lib.PeekNamedPipe(handle, None, 0, None, None, None):
            return 0
        return ctypes.get_last_error() or -1

    return look


def wait_closed_windows(look, pause=time.sleep) -> bool:
    """True when the pipe is closed, False when stdin is not a pipe that can be asked."""
    while True:
        error = look()
        if error in CLOSED:
            return True
        if error:
            logging.getLogger("formwav").warning("stdin cannot be watched (Windows error %s); the app's process is watched instead", error)
            return False
        pause(POLL)


def wait_closed() -> bool:
    if sys.platform == "win32":
        return wait_closed_windows(_windows_pipe())
    try:
        while sys.stdin.buffer.read(65536):
            pass
    except (OSError, ValueError):
        pass
    return True


def watch(leave) -> None:
    def run() -> None:
        if wait_closed():
            leave()

    threading.Thread(target=run, name="formwav-stdin-watch", daemon=True).start()
