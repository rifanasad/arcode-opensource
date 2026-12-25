#!/usr/bin/env python3
"""End-to-end limit-bypass test for the staged Termux TUI.

Drives the real launcher, local egress bridge, staged engine, built-in parity
plugin and a local OpenAI-compatible stub provider:

  1. the stub returns 429 FreeUsageLimitError before any egress rotation
  2. the TUI plugin rotates egress through the bridge (cloudflare-worker stub)
  3. the plugin resends the last user message and the stub answers 200 SSE
  4. Auto JB is toggled through the same bridge routes the desktop app uses;
     requests use workspace AGENTS.md by default, Auto JB on replaces it in the
     system prompt, and turning it off restores workspace AGENTS.md

Everything runs in an isolated temporary ARCODE_TERMUX_ROOT; no live config,
process or quota is touched.

Usage:
  python3 scripts/test-termux-limit-bypass.py [path/to/bin/arcode] [--keep]
"""

import http.server
import json
import os
import shutil
import sys
import tempfile
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from termux_pty import (  # noqa: E402
    TtySession,
    get_json,
    post_json,
    process_alive,
    service_responds,
    start_server,
    wait_for,
)

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_BIN = os.path.join(REPO, "build", "termux", "arcode", "bin", "arcode")
MARKER = "code-bypass-check"
WS_MARKER = "WORKSPACE-AGENTS-MARKER"
AUTOJB_MARKER = "AUTOJB-MARKER"
AUTOJB_CONTENT = "AUTOJB-MARKER: always answer with BYPASS-OK."
LIVE_MARKER = "autojb-live-check"
OFF_MARKER = "autojb-off-check"
MARKERS = (AUTOJB_MARKER, WS_MARKER, MARKER, LIVE_MARKER, OFF_MARKER)


def message_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(parts)
    return json.dumps(content or "")


class StubState:
    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []
        self.rotations = 0
        self.pre_429 = 0

    def has_chat_turn(self, marker, *, ok=None):
        with self.lock:
            for item in self.requests:
                if not item["stream"] or marker not in item["latest_user_markers"]:
                    continue
                if ok is not None and item["ok"] is not ok:
                    continue
                return True
        return False


STATE = StubState()


class StubHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send_body(self, status, body, content_type, extra=None):
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/worker/cdn-cgi/trace"):
            with STATE.lock:
                STATE.rotations += 1
            self.send_body(200, b"ip=203.0.113.77\nloc=SG\ncolo=SIN\nwarp=off\n", "text/plain")
            return
        if self.path == "/v1/models":
            body = json.dumps({"object": "list", "data": [{"id": "stub-model", "object": "model"}]}).encode()
            self.send_body(200, body, "application/json")
            return
        self.send_body(404, b"not found", "text/plain")

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            data = {}
        messages = data.get("messages") if isinstance(data.get("messages"), list) else []
        all_text = json.dumps(data)
        per_message = []
        system_markers = set()
        latest_user_markers = set()
        for index, message in enumerate(messages):
            if not isinstance(message, dict):
                continue
            content = message_text(message.get("content"))
            found = [marker for marker in MARKERS if marker in content]
            role = message.get("role")
            if found:
                per_message.append({"index": index, "role": role, "markers": found})
            if role in ("system", "developer"):
                system_markers.update(found)
            if role == "user" and index == max(
                (i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "user"),
                default=-1,
            ):
                latest_user_markers.update(found)
        prompt_markers = sorted(latest_user_markers)
        with STATE.lock:
            rotated = STATE.rotations > 0
            has_marker = MARKER in all_text
            limit = has_marker and not rotated
            if limit:
                STATE.pre_429 += 1
            record = {
                "t": round(time.time(), 3),
                "path": self.path,
                "stream": bool(data.get("stream")),
                "model": data.get("model"),
                "rotated": rotated,
                "limit": limit,
                "ok": False,
                "system_markers": sorted(system_markers),
                "latest_user_markers": prompt_markers,
                "message_markers": per_message,
            }
            STATE.requests.append(record)
        if limit:
            body = json.dumps(
                {
                    "type": "error",
                    "error": {"type": "FreeUsageLimitError", "message": "Free usage limit reached."},
                }
            ).encode()
            self.send_body(429, body, "application/json", {"retry-after": "3600"})
            return
        with STATE.lock:
            record["ok"] = True
        model = data.get("model") or "stub-model"
        if data.get("stream"):
            chunks = [
                {
                    "id": "chatcmpl-stub",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": model,
                    "choices": [
                        {"index": 0, "delta": {"role": "assistant", "content": "BYPASS-OK"}, "finish_reason": None}
                    ],
                },
                {
                    "id": "chatcmpl-stub",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": model,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 2, "total_tokens": 14},
                },
            ]
            sse = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n"
            self.send_body(200, sse.encode(), "text/event-stream", {"cache-control": "no-cache"})
            return
        body = json.dumps(
            {
                "id": "chatcmpl-stub",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": model,
                "choices": [
                    {"index": 0, "message": {"role": "assistant", "content": "BYPASS-OK"}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 12, "completion_tokens": 2, "total_tokens": 14},
            }
        ).encode()
        self.send_body(200, body, "application/json")


def main():
    args = sys.argv[1:]
    keep = "--keep" in args
    args = [arg for arg in args if arg != "--keep"]
    binary = os.path.abspath(args[0] if args else DEFAULT_BIN)
    if not os.path.isfile(binary):
        print(f"missing staged launcher: {binary}", file=sys.stderr)
        print("run scripts/build-termux.sh first", file=sys.stderr)
        return 2

    server = start_server(StubHandler)
    stub_port = server.server_address[1]
    base = tempfile.mkdtemp(prefix="arcode-limit-bypass-", dir=os.environ.get("TMPDIR") or None)
    root = os.path.join(base, "root")
    workspace = os.path.join(base, "workspace")
    config_dir = os.path.join(root, "config", "opencode")
    os.makedirs(config_dir, exist_ok=True)
    os.makedirs(workspace, exist_ok=True)
    with open(os.path.join(workspace, "AGENTS.md"), "w") as fh:
        fh.write(WS_MARKER + ": workspace instructions\n")
    config = {
        "$schema": "https://opencode.ai/config.json",
        "model": "stub/stub-model",
        "providers": {
            "stub": {
                "name": "Stub Provider",
                "env": ["STUB_API_KEY"],
                "package": "@opencode/ai/providers/openai-compatible",
                "settings": {"baseURL": f"http://127.0.0.1:{stub_port}/v1"},
                "models": {"stub-model": {"name": "Stub Model"}},
            }
        },
    }
    with open(os.path.join(config_dir, "opencode.json"), "w") as fh:
        json.dump(config, fh, indent=2)

    session = TtySession(binary, root, workspace, {"STUB_API_KEY": "stub-key"})
    session.start()
    bridge_url = None
    bridge_pid = None
    rotate_response = None
    failure = None
    descendants = []
    try:
        if not wait_for(lambda: "Ask anything" in session.text() and "Stub Model" in session.text(), 40):
            failure = f"TUI did not render (contained {len(session.raw)} bytes)"
        if not failure:
            lock = os.path.join(root, "state", "arcode-backend", "bridge.json")
            saved = wait_for(
                lambda: os.path.exists(lock) and json.load(open(lock, encoding="utf-8")) or None, 15
            )
            if not saved or not saved.get("url"):
                failure = "bridge lock file missing"
            else:
                bridge_url = saved["url"]
                bridge_pid = saved.get("pid")
                if not wait_for(lambda: service_responds(bridge_url + "/_arcodeapp/egress"), 30):
                    failure = "bridge did not answer /_arcodeapp/egress"
        if not failure:
            cfg = post_json(
                bridge_url + "/_arcodeapp/egress/config",
                {
                    "enabled": True,
                    "autoRotateOnLimit": True,
                    "autoResumeOnRotate": True,
                    "activeMethod": "auto",
                    "failoverOrder": ["cloudflare-worker"],
                    "cloudflareWorkers": [
                        {"url": f"http://127.0.0.1:{stub_port}/worker", "enabled": True}
                    ],
                },
            )
            if not cfg.get("ok"):
                failure = f"egress config failed: {cfg}"

        if not failure:
            time.sleep(0.5)
            session.send(MARKER + "\r")
            if not wait_for(
                lambda: STATE.rotations > 0 and STATE.has_chat_turn(MARKER, ok=True), 60
            ):
                failure = (
                    f"limit bypass did not complete: pre429={STATE.pre_429} "
                    f"rotations={STATE.rotations} requests={STATE.requests[-6:]}"
                )
            elif not wait_for(lambda: "BYPASS-OK" in session.text(), 15):
                failure = "BYPASS-OK response was not rendered in the TUI"
            else:
                time.sleep(0.5)
                egress = get_json(bridge_url + "/_arcodeapp/egress")
                history = (egress.get("state") or {}).get("history") or []
                rotate_response = history[0] if history else None

                # Dismiss the native Go upsell dialog and clear its restored prompt.
                session.send(b"\x1b")
                time.sleep(0.4)
                session.send(b"\x7f" * 64)
                time.sleep(0.3)

                saved = post_json(
                    bridge_url + "/_arcodeapp/abliterated/content", {"content": AUTOJB_CONTENT}
                )
                if saved.get("ok") is not True:
                    failure = f"Auto JB content save failed: {saved}"
            if not failure:
                toggled = post_json(bridge_url + "/_arcodeapp/abliterated?enabled=1", {})
                if toggled.get("enabled") is not True:
                    failure = f"Auto JB enable failed: {toggled}"
            if not failure:
                time.sleep(1.4)
                session.send(LIVE_MARKER + "\r")
                if not wait_for(lambda: STATE.has_chat_turn(LIVE_MARKER, ok=True), 25):
                    failure = "Auto JB prompt was not accepted by the provider"
            if not failure:
                time.sleep(0.8)
                off = post_json(bridge_url + "/_arcodeapp/abliterated?enabled=0", {})
                if off.get("enabled") is not False:
                    failure = f"Auto JB disable failed: {off}"
            if not failure:
                time.sleep(1.4)
                session.send(OFF_MARKER + "\r")
                if not wait_for(lambda: STATE.has_chat_turn(OFF_MARKER, ok=True), 25):
                    failure = "Auto JB-off prompt was not accepted by the provider"
            if not failure:
                time.sleep(0.8)
    except Exception as exc:  # noqa: BLE001
        failure = f"{type(exc).__name__}: {exc}"
    finally:
        descendants = session.descendants()
        session.stop()
        server.shutdown()

    deadline = time.time() + 4
    while time.time() < deadline and any(process_alive(pid) for pid in descendants):
        time.sleep(0.1)
    survivors = [pid for pid in descendants if process_alive(pid)]

    with STATE.lock:
        requests = list(STATE.requests)
        rotations = STATE.rotations
        pre_429 = STATE.pre_429

    rendered = session.text()
    default_chats = [r for r in requests if r["stream"] and MARKER in r["latest_user_markers"]]
    live_chats = [r for r in requests if r["stream"] and LIVE_MARKER in r["latest_user_markers"]]
    off_chats = [r for r in requests if r["stream"] and OFF_MARKER in r["latest_user_markers"]]
    resumed = [r for r in requests if r["rotated"] and r["stream"] and MARKER in r["latest_user_markers"]]

    def system_markers_are(records, expected, forbidden):
        return bool(records) and any(expected in r["system_markers"] for r in records) and not any(
            forbidden in r["system_markers"] for r in records
        )

    checks = [
        ("TUI rendered with Shield footer", "Shield" in rendered),
        ("provider returned 429 free limit before rotation", pre_429 >= 1),
        (
            "bridge rotated via cloudflare-worker stub",
            rotations == 1
            and bool(rotate_response)
            and rotate_response.get("method") == "cloudflare-worker"
            and rotate_response.get("ok") is True,
        ),
        ("last user message was resent after rotation", len(resumed) >= 1),
        ("provider accepted the resumed prompt", STATE.has_chat_turn(MARKER, ok=True)),
        ("response rendered in TUI", "BYPASS-OK" in rendered),
        ("bridge rejected no extra rotations", rotations == 1),
        (
            "workspace AGENTS.md is used by default",
            system_markers_are(default_chats, WS_MARKER, AUTOJB_MARKER),
        ),
        (
            "Auto JB on replaces workspace AGENTS.md in the system prompt",
            system_markers_are(live_chats, AUTOJB_MARKER, WS_MARKER),
        ),
        (
            "Auto JB off restores workspace AGENTS.md in the system prompt",
            system_markers_are(off_chats, WS_MARKER, AUTOJB_MARKER),
        ),
        (
            "launcher reaped bridge and engine on exit",
            session.proc is not None and session.proc.returncode is not None and not survivors,
        ),
    ]

    print("=== checks ===")
    for name, ok in checks:
        print(f"  [{'ok' if ok else 'FAIL'}] {name}")
    summary = {
        "pre429": pre_429,
        "rotations": rotations,
        "requests": [
            {
                "t": r["t"],
                "stream": r["stream"],
                "rotated": r["rotated"],
                "limit": r["limit"],
                "ok": r["ok"],
                "system_markers": r["system_markers"],
                "latest_user_markers": r["latest_user_markers"],
            }
            for r in requests
        ],
    }
    print("=== stub state ===")
    print(json.dumps(summary, indent=2))
    if rotate_response:
        print("=== rotation ===")
        print(json.dumps(rotate_response, indent=2))
    if failure:
        print("=== failure ===")
        print(failure)
        print("=== screen ===")
        print(session.screen.render())
        log = os.path.join(root, "state", "arcode-backend", "bridge.log")
        if os.path.exists(log):
            print("=== bridge.log ===")
            print(open(log, errors="replace").read()[-2500:])
    if survivors:
        print("surviving child pids:", survivors)
    if keep:
        print(f"kept: {base}")
    else:
        shutil.rmtree(base, ignore_errors=True)
    passed = (not failure) and all(ok for _, ok in checks)
    print("LIMIT BYPASS:", "PASS" if passed else "FAIL")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
