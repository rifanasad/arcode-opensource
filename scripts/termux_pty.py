"""Shared PTY + tiny screen harness for the Termux TUI tests.

No third-party modules: it only needs the Python standard library. The screen
emulator covers the cursor, erase and line-drawing sequences the OpenTUI
renderer emits, which is enough to assert on dialogs, prompts and responses.
"""

import fcntl
import http.server
import json
import os
import pty
import re
import select
import signal
import socketserver
import struct
import subprocess
import termios
import threading
import time
import urllib.request

ANSI_RE = re.compile(
    rb"\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]"
)


def strip_ansi(data: bytes) -> str:
    return ANSI_RE.sub(b"", data).decode("utf-8", "replace")


class Screen:
    """A minimal VT screen good enough for OpenTUI frames."""

    def __init__(self, rows: int, cols: int):
        self.rows = rows
        self.cols = cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.saved = (0, 0)
        self.buf = ""

    def clear(self):
        self.grid = [[" "] * self.cols for _ in range(self.rows)]

    def feed(self, data: str):
        text = self.buf + data
        self.buf = ""
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    self.buf = text[i:]
                    break
                nxt = text[i + 1]
                if nxt == "[":
                    j = i + 2
                    while j < n and not ("@" <= text[j] <= "~"):
                        j += 1
                    if j >= n:
                        self.buf = text[i:]
                        break
                    self._csi(text[i + 2 : j], text[j])
                    i = j + 1
                    continue
                if nxt == "]":
                    j = i + 2
                    while j < n:
                        if text[j] == "\x07":
                            j += 1
                            break
                        if text[j] == "\x1b" and j + 1 < n and text[j + 1] == "\\":
                            j += 2
                            break
                        j += 1
                    else:
                        self.buf = text[i:]
                        break
                    i = j
                    continue
                if nxt in "()":
                    if i + 2 >= n:
                        self.buf = text[i:]
                        break
                    i += 3
                    continue
                i += 2
                continue
            if ch == "\r":
                self.c = 0
            elif ch == "\n":
                self.r = min(self.rows - 1, self.r + 1)
            elif ch == "\b":
                self.c = max(0, self.c - 1)
            elif ch == "\t":
                self.c = min(self.cols - 1, (self.c // 8 + 1) * 8)
            elif ord(ch) >= 32:
                if 0 <= self.r < self.rows and 0 <= self.c < self.cols:
                    self.grid[self.r][self.c] = ch
                self.c += 1
                if self.c >= self.cols:
                    self.c = self.cols - 1
            i += 1

    def _csi(self, params: str, final: str):
        if params.startswith("?") or params.startswith(">") or params.startswith("="):
            return
        clean = params.lstrip("?>=")
        nums = [int(x) if x.isdigit() else 0 for x in clean.split(";")] if clean else []
        n = nums[0] if nums else 0
        if final in ("H", "f"):
            row = (nums[0] if len(nums) > 0 and nums[0] else 1) - 1
            col = (nums[1] if len(nums) > 1 and nums[1] else 1) - 1
            self.r = max(0, min(self.rows - 1, row))
            self.c = max(0, min(self.cols - 1, col))
        elif final == "A":
            self.r = max(0, self.r - (n or 1))
        elif final == "B":
            self.r = min(self.rows - 1, self.r + (n or 1))
        elif final == "C":
            self.c = min(self.cols - 1, self.c + (n or 1))
        elif final == "D":
            self.c = max(0, self.c - (n or 1))
        elif final == "G":
            self.c = max(0, min(self.cols - 1, (n or 1) - 1))
        elif final == "d":
            self.r = max(0, min(self.rows - 1, (n or 1) - 1))
        elif final == "J":
            if n in (2, 3):
                self.clear()
            elif n == 0:
                for cc in range(self.c, self.cols):
                    self.grid[self.r][cc] = " "
                for rr in range(self.r + 1, self.rows):
                    self.grid[rr] = [" "] * self.cols
            elif n == 1:
                for rr in range(0, self.r):
                    self.grid[rr] = [" "] * self.cols
                for cc in range(0, self.c + 1):
                    self.grid[self.r][cc] = " "
        elif final == "K":
            if n == 0:
                for cc in range(self.c, self.cols):
                    self.grid[self.r][cc] = " "
            elif n == 1:
                for cc in range(0, self.c + 1):
                    self.grid[self.r][cc] = " "
            elif n == 2:
                self.grid[self.r] = [" "] * self.cols
        elif final == "s":
            self.saved = (self.r, self.c)
        elif final == "u":
            self.r, self.c = self.saved

    def render(self) -> str:
        lines = ["".join(row).rstrip() for row in self.grid]
        while lines and not lines[-1]:
            lines.pop()
        return "\n".join(lines)


def wait_for(predicate, timeout, interval=0.05):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return None


def get_json(url: str, timeout=10):
    with urllib.request.urlopen(url, timeout=timeout) as res:
        return json.loads(res.read().decode())


def post_json(url: str, payload, timeout=10):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode())


def service_responds(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=3) as res:
            return res.status == 200
    except Exception:
        return False


def process_descendants(pid: int):
    children = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return []
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            stat = open(f"/proc/{entry}/stat", "rb").read().decode("utf-8", "replace")
        except OSError:
            continue
        close = stat.rfind(")")
        fields = stat[close + 2 :].split()
        if len(fields) < 2:
            continue
        ppid = int(fields[1])
        children.setdefault(ppid, []).append(int(entry))
    out = []
    stack = [pid]
    seen = set()
    while stack:
        current = stack.pop()
        for child in children.get(current, []):
            if child in seen:
                continue
            seen.add(child)
            out.append(child)
            stack.append(child)
    return out


def process_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        stat = open(f"/proc/{pid}/stat", "rb").read().decode("utf-8", "replace")
    except OSError:
        return False
    close = stat.rfind(")")
    fields = stat[close + 2 :].split()
    if len(fields) < 1 or fields[0] == "Z":
        return False
    return True


class TtySession:
    def __init__(self, binary: str, root: str, workspace: str, env_extra=None, rows=40, cols=120):
        self.binary = binary
        self.root = root
        self.workspace = workspace
        self.env_extra = env_extra or {}
        self.rows = rows
        self.cols = cols
        self.master = None
        self.proc = None
        self.raw = bytearray()
        self.screen = Screen(rows, cols)
        self._stop = threading.Event()
        self._thread = None

    def start(self):
        env = os.environ.copy()
        env.update(
            {
                "ARCODE_TERMUX_ROOT": self.root,
                "TERM": "xterm-256color",
                "OPENCODE_DISABLE_MODELS_FETCH": "1",
                "COLUMNS": str(self.cols),
                "LINES": str(self.rows),
            }
        )
        env.update(self.env_extra)
        env.pop("ARCODE_BRIDGE_URL", None)
        env.pop("ARCODE_TERMUX_NO_BRIDGE", None)
        env.pop("OPENCODE_CONFIG_DIR", None)
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", self.rows, self.cols, 0, 0))
        self.proc = subprocess.Popen(
            [self.binary],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            cwd=self.workspace,
            env=env,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave)
        self.master = master
        os.set_blocking(master, False)
        self._thread = threading.Thread(target=self._reader, daemon=True)
        self._thread.start()

    def _reader(self):
        while not self._stop.is_set():
            try:
                ready, _, _ = select.select([self.master], [], [], 0.1)
            except (OSError, ValueError):
                break
            if not ready:
                continue
            try:
                chunk = os.read(self.master, 65536)
            except OSError:
                break
            if not chunk:
                break
            self.raw.extend(chunk)
            self.screen.feed(chunk.decode("utf-8", "replace"))

    def text(self) -> str:
        return strip_ansi(bytes(self.raw))

    def send(self, data):
        if isinstance(data, str):
            data = data.encode()
        os.write(self.master, data)

    def descendants(self):
        if not self.proc:
            return []
        return process_descendants(self.proc.pid)

    def stop(self):
        self._stop.set()
        if self.proc is not None:
            try:
                os.killpg(self.proc.pid, signal.SIGINT)
            except ProcessLookupError:
                pass
            try:
                self.proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    self.proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
        if self._thread is not None:
            self._thread.join(timeout=2)
        if self.master is not None:
            try:
                os.close(self.master)
            except OSError:
                pass
            self.master = None


class ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server(handler):
    server = ThreadedServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
