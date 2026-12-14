"""Coordinate collector file writers across threads and processes."""

import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path


def lock_path(path: Path) -> Path:
    return path.with_name(f".{path.name}.lock")


@contextmanager
def writer_lock(path: Path) -> Iterator[None]:
    """Keep a stable lock file while the destination is atomically replaced."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_file = lock_path(path)
    if lock_file.is_symlink():
        raise ValueError("The writer lock cannot be a symbolic link.")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(lock_file, flags, 0o600), "r+b") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or (os.name != "nt" and info.st_mode & 0o022):
            raise ValueError("The writer lock must be a regular file writable only by its owner.")
        if os.name == "nt":
            import msvcrt

            if not info.st_size:
                handle.write(b"\0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(handle, fcntl.LOCK_EX)
        # The handle releases the lock at close, including on process exit.
        if path.is_symlink():
            raise ValueError("Update the file at its target path, away from symbolic links.")
        yield
