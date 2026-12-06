"""pytest plugin of the Foundry: records, per test file, the processes it starts and the TCP ports it listens on.

Loaded with PYTHONPATH and PYTEST_PLUGINS (see env.sh). Appends JSON lines to FACTORY_TEST_ACTIVITY_FILE; the file
comes from PYTEST_CURRENT_TEST. It never changes a call and never raises.
"""
import json
import os
import re
import socket
import subprocess

_MAX_LINES = 5000
_state = {"root": None, "lines": 0, "broken": False}


def pytest_configure(config):
    try:
        _state["root"] = str(config.rootpath)
    except Exception:
        _state["root"] = None


def _test_file():
    current = os.environ.get("PYTEST_CURRENT_TEST")
    if not current:
        return None
    path = current.split("::")[0]
    if not os.path.isabs(path):
        path = os.path.join(_state["root"] or os.getcwd(), path)
    return os.path.normpath(path)


def _record(kind):
    target = os.environ.get("FACTORY_TEST_ACTIVITY_FILE")
    try:
        if not target or not os.path.isabs(target) or _state["broken"] or _state["lines"] >= _MAX_LINES:
            return
        path = _test_file()
        if not path:
            return
        _state["lines"] += 1
        with open(target, "a", encoding="utf-8") as out:
            out.write(json.dumps({"file": path, "kind": kind, "pid": os.getpid()}) + "\n")
    except Exception:
        _state["broken"] = True


def _is_git(args, shell):
    """Whether a call runs git. Only a str, bytes, path or the first item of a list or tuple is looked at, so an
    iterator argument is never consumed: it reaches the real call unchanged, and counts as a generic spawn."""
    try:
        first = args[0] if isinstance(args, (list, tuple)) and args else args
        if isinstance(first, os.PathLike):
            first = os.fspath(first)
        if isinstance(first, bytes):
            first = first.decode()
        if not isinstance(first, str):
            return False
        if shell:
            return re.search(r"(^|[\s;&|(])git(\s|$)", first) is not None
        return os.path.basename(first).lower() in ("git", "git.exe")
    except Exception:
        return False


def _install():
    if getattr(subprocess.Popen, "_factory_activity", False):
        return
    popen_init = subprocess.Popen.__init__

    def init(self, args, *a, **kw):
        _record("git" if _is_git(args, kw.get("shell")) else "spawn")
        return popen_init(self, args, *a, **kw)

    subprocess.Popen.__init__ = init
    subprocess.Popen._factory_activity = True

    system = os.system

    def patched_system(command):
        _record("git" if _is_git(command, True) else "spawn")
        return system(command)

    os.system = patched_system

    listen = socket.socket.listen

    def patched_listen(self, *a, **kw):
        try:
            if self.family in (socket.AF_INET, socket.AF_INET6):
                _record("listen")
        except Exception:
            pass
        return listen(self, *a, **kw)

    socket.socket.listen = patched_listen


if os.environ.get("FACTORY_TEST_ACTIVITY_FILE"):
    try:
        _install()
    except Exception:
        pass
