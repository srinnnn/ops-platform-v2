import os
from pathlib import Path
from contextlib import contextmanager
from .domain import GenerationError

@contextmanager
def exclusive_process_lock(path: Path):
    if os.name=='nt':
        import msvcrt
    else:
        import fcntl
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a+b') as stream:
        stream.seek(0)
        if not stream.read(1):
            stream.write(b'0')
            stream.flush()
        stream.seek(0)
        try:
            if os.name=='nt':msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:fcntl.flock(stream.fileno(),fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise GenerationError('PROCESS_OR_PROFILE_ALREADY_OWNED') from exc
        try:
            yield
        finally:
            stream.seek(0)
            if os.name=='nt':msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:fcntl.flock(stream.fileno(),fcntl.LOCK_UN)
