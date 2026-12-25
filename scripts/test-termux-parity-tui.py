#!/usr/bin/env python3
"""Desktop-parity TUI interaction test for the staged Termux build.

Drives the real launcher, local egress bridge, staged engine, built-in parity
plugin and a local trace stub through the same mouse/keyboard flows the desktop
renderer exposes:

  * footer pills: Auto JB toggle + edit, masked IP / eye toggle, quick rotate
    with toasts, shared config file and bridge history
  * Auto JB dialog: editor autofocus, multiline text, save-as-preset, picker
    switching (Empty <-> preset), Save/Cancel, slash command `/autojb`
  * Usage Shield dialog: Simple hero/switches/cards, custom proxy overlay and
    Add Proxies, Advanced switch and all five tabs, worker template toggle and
    copy, worker/SSH input overlays, WireGuard textarea overlay, Proxy Pool &
    Tor controls, Activity Log entry + Clear Log, slash command `/shield`
  * launcher reaps bridge + engine on exit

Everything runs in an isolated temporary ARCODE_TERMUX_ROOT; no live config,
process or quota is touched.

Usage:
  python3 scripts/test-termux-parity-tui.py [path/to/bin/arcode] [--keep]
"""

import http.server
import json
import os
import re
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
WG_CONF_LINES = [
    "[Interface]",
    "PrivateKey = AAAABBBBCCCC",
    "Address = 10.2.0.2/32",
    "",
    "[Peer]",
    "PublicKey = DDDDEEEE",
    "Endpoint = vpn.example.com:51820",
    "AllowedIPs = 0.0.0.0/0",
]
WG_CONF = "\n".join(WG_CONF_LINES)
AUTOJB_TEXT = "PARITY-ONE\nPARITY-TWO"
AUTOJB_PRESET = "Parity Preset"


class TraceState:
    def __init__(self):
        self.lock = threading.Lock()
        self.count = 0

    def next(self) -> str:
        with self.lock:
            self.count += 1
            return f"198.51.100.{self.count}"


TRACE = TraceState()


class TraceHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        ip = TRACE.next()
        body = f"ip={ip}\nloc=SG\ncolo=SIN\nwarp=off\n".encode()
        self.send_response(200)
        self.send_header("content-type", "text/plain")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def lines(session):
    return session.screen.render().split("\n")


def find_point(session, text, last=False):
    screen = lines(session)
    order = range(len(screen) - 1, -1, -1) if last else range(len(screen))
    for row in order:
        col = screen[row].find(text)
        if col >= 0:
            return (col + max(1, len(text) // 2) + 1, row + 1)
    return None


def require_point(session, text, last=False):
    point = find_point(session, text, last=last)
    if point is None:
        raise AssertionError(f"screen is missing {text!r}\n{session.screen.render()}")
    return point


def click(session, point):
    x, y = point
    session.send(f"\x1b[<0;{x};{y}M\x1b[<0;{x};{y}m")


def click_text(session, text, last=False):
    # Let the renderer process the previous response and clear its saving guard
    # before clicking the next control.
    time.sleep(0.25)
    point = require_point(session, text, last=last)
    click(session, point)
    return point


def wait_screen(session, text, timeout=10, present=True):
    if present:
        found = wait_for(lambda: text in session.screen.render(), timeout)
    else:
        found = wait_for(lambda: text not in session.screen.render(), timeout)
    if not found:
        state = "missing" if present else "still present"
        raise AssertionError(f"screen {state}: {text!r}\n{session.screen.render()}")
    return find_point(session, text) if present else None


def footer_lines(session):
    return [line for line in lines(session) if "Auto JB" in line]


def footer_line(session):
    found = footer_lines(session)
    return found[-1] if found else ""


def main():
    args = sys.argv[1:]
    keep = "--keep" in args
    args = [arg for arg in args if arg != "--keep"]
    binary = os.path.abspath(args[0] if args else DEFAULT_BIN)
    if not os.path.isfile(binary):
        print(f"missing staged launcher: {binary}", file=sys.stderr)
        print("run scripts/build-termux.sh first", file=sys.stderr)
        return 2

    trace_server = start_server(TraceHandler)
    trace_port = trace_server.server_address[1]
    base = tempfile.mkdtemp(prefix="arcode-parity-", dir=os.environ.get("TMPDIR") or None)
    root = os.path.join(base, "root")
    workspace = os.path.join(base, "workspace")
    config_dir = os.path.join(root, "config", "opencode")
    os.makedirs(config_dir, exist_ok=True)
    os.makedirs(workspace, exist_ok=True)
    with open(os.path.join(config_dir, "opencode.json"), "w") as fh:
        json.dump(
            {
                "$schema": "https://opencode.ai/config.json",
                "model": "stub/stub-model",
                "providers": {
                    "stub": {
                        "name": "Stub Provider",
                        "env": ["STUB_API_KEY"],
                        "package": "@opencode/ai/providers/openai-compatible",
                        "settings": {"baseURL": "http://127.0.0.1:9/v1"},
                        "models": {"stub-model": {"name": "Stub Model"}},
                    }
                },
            },
            fh,
            indent=2,
        )

    session = TtySession(
        binary,
        root,
        workspace,
        {
            "STUB_API_KEY": "stub-key",
            "ARCODE_TRACE_URL": f"http://127.0.0.1:{trace_port}/cdn-cgi/trace",
        },
        rows=48,
        cols=150,
    )
    session.start()

    bridge_url = None
    failure = None
    descendants = []
    facts = {}
    try:
        wait_for(lambda: "Ask anything" in session.text(), 60)
        lock = os.path.join(root, "state", "arcode-backend", "bridge.json")
        saved = wait_for(lambda: os.path.exists(lock) and json.load(open(lock, encoding="utf-8")) or None, 15)
        if not saved or not saved.get("url"):
            raise AssertionError("bridge lock file missing")
        bridge_url = saved["url"]
        if not wait_for(lambda: service_responds(bridge_url + "/_arcodeapp/egress"), 30):
            raise AssertionError("bridge did not answer /_arcodeapp/egress")

        def egress():
            try:
                return get_json(bridge_url + "/_arcodeapp/egress")
            except Exception:
                return None

        def wait_egress(predicate, timeout=10, what="egress state"):
            def check():
                data = egress()
                if not data:
                    return None
                try:
                    return data if predicate(data) else None
                except Exception:
                    return None

            got = wait_for(check, timeout)
            if not got:
                data = egress() or {}
                raise AssertionError(
                    f"timed out waiting for {what}: config={json.dumps(data.get('config'))} "
                    f"state={json.dumps(data.get('state'))}"
                )
            return got

        def bridge_get(path):
            return get_json(bridge_url + "/_arcodeapp" + path)

        def abliterated():
            return bridge_get("/abliterated")

        def abliterated_content():
            return bridge_get("/abliterated/content")

        def wait_auto_jb(predicate, timeout=8, what="Auto JB state"):
            got = wait_for(
                lambda: (lambda d: d if d and predicate(d) else None)(abliterated()),
                timeout,
            )
            if not got:
                raise AssertionError(f"timed out waiting for {what}: {abliterated()}")
            return got

        auto_jb_file = os.path.join(config_dir, "arcode-auto-jb.json")

        initial = post_json(
            bridge_url + "/_arcodeapp/egress/config",
            {
                "enabled": True,
                "mode": "auto",
                "activeMethod": "direct",
                "autoRotateOnLimit": True,
                "autoResumeOnRotate": True,
                "probe": True,
                "cloudflareWorkers": [],
                "wireguardProfiles": [],
                "sshTunnels": [],
                "proxies": [],
            },
        )
        if not initial.get("ok"):
            raise AssertionError(f"egress config failed: {initial}")
        post_json(bridge_url + "/_arcodeapp/egress/clear-history", {})
        time.sleep(3.0)

        # 1. Both footer instances (composer + home) show armed label, masked IP, colo, eye + rotate.
        def footers_ready():
            found = footer_lines(session)
            return len(found) == 2 and all(
                "Auto-Reset" in line and "•••••••• · SIN" in line and "[◌]" in line and "[↻]" in line
                for line in found
            )

        if not wait_for(footers_ready, 15):
            raise AssertionError(f"footers did not show armed Shield: {footer_lines(session)!r}")
        facts["footer_initial"] = footer_line(session).strip()

        # 2. Eye toggles are local to each footer instance: revealing the upper
        #    footer leaves the lower one masked, then each can be shown/hidden.
        click_text(session, "[◌]")
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and "198.51.100.1" in footer_lines(session)[0]
            and "[◉]" in footer_lines(session)[0]
            and "•••••••• · SIN" in footer_lines(session)[-1]
            and "[◌]" in footer_lines(session)[-1],
            8,
        ):
            raise AssertionError(f"upper eye toggle leaked into lower footer: {footer_lines(session)!r}")
        click_text(session, "[◌]", last=True)
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and "198.51.100.1" in footer_lines(session)[-1]
            and "[◉]" in footer_lines(session)[-1],
            8,
        ):
            raise AssertionError(f"lower eye toggle did not reveal IP: {footer_lines(session)!r}")
        click_text(session, "[◉]", last=True)
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and "•••••••• · SIN" in footer_lines(session)[-1]
            and "198.51.100.1" in footer_lines(session)[0],
            8,
        ):
            raise AssertionError(f"lower eye toggle did not re-mask only lower footer: {footer_lines(session)!r}")
        facts["eye_local"] = True

        # 3. Footer quick rotation through the trace stub (upper footer button).
        before = egress()
        from_ip = ((before.get("state") or {}).get("currentIp")) or ""
        expected_ip = f"198.51.100.{TRACE.count + 1}"
        click_text(session, "[↻]")
        wait_screen(session, "IP Switched (Direct)", timeout=15)
        rotated = wait_egress(
            lambda d: (d.get("state") or {}).get("history")
            and d["state"]["history"][0].get("toIp") == expected_ip,
            20,
            "footer quick rotation history",
        )
        entry = rotated["state"]["history"][0]
        facts["rotation"] = entry
        if entry.get("method") != "direct" or entry.get("ok") is not True:
            raise AssertionError(f"unexpected rotation entry: {entry}")
        if entry.get("reason") != "quick pill rotation":
            raise AssertionError(f"rotation reason missing: {entry}")
        if entry.get("fromIp") != from_ip or entry.get("toIp") != expected_ip or entry.get("colo") != "SIN":
            raise AssertionError(f"rotation IP transition wrong: {entry}")
        if not isinstance(entry.get("latencyMs"), (int, float)):
            raise AssertionError(f"rotation latencyMs missing: {entry}")
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and expected_ip in footer_lines(session)[0]
            and "•••••••• · SIN" in footer_lines(session)[-1],
            10,
        ):
            raise AssertionError(f"footers did not update after rotation: {footer_lines(session)!r}")

        # 4. Auto JB footer toggle persists through the shared config file + bridge.
        click_text(session, "Auto JB")
        wait_auto_jb(lambda d: d.get("enabled") is True, what="Auto JB enabled")
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and all("Auto JB ●" in line for line in footer_lines(session)),
            8,
        ):
            raise AssertionError(f"footers did not flip Auto JB on: {footer_lines(session)!r}")
        if not wait_for(lambda: os.path.exists(auto_jb_file), 5):
            raise AssertionError("shared Auto JB config file was not created")
        if json.load(open(auto_jb_file, encoding="utf-8")).get("enabled") is not True:
            raise AssertionError(f"Auto JB file not enabled: {json.load(open(auto_jb_file))}")

        click_text(session, "Auto JB", last=True)
        wait_auto_jb(lambda d: d.get("enabled") is False, what="Auto JB disabled")
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and all("Auto JB ○" in line for line in footer_lines(session)),
            8,
        ):
            raise AssertionError(f"footers did not flip Auto JB off: {footer_lines(session)!r}")

        # 5. Auto JB edit dialog: autofocus editor, multiline editing, save preset,
        #    picker switching back and forth, then Save.
        click_text(session, "[✎]", last=True)
        wait_screen(session, "Auto JB instructions", timeout=10)
        time.sleep(0.7)
        session.send("PARITY-ONE")
        time.sleep(0.2)
        session.send("\r")
        time.sleep(0.3)
        session.send("PARITY-TWO")
        if not wait_for(lambda: "21 characters" in session.screen.render(), 5):
            raise AssertionError(f"multiline editor count wrong\n{session.screen.render()}")
        screen = session.screen.render()
        if "PARITY-ONE" not in screen or "PARITY-TWO" not in screen:
            raise AssertionError(f"multiline content not rendered\n{screen}")
        if "Instruction set: Unsaved edits" not in screen:
            raise AssertionError(f"edited custom content label wrong\n{screen}")

        click_text(session, "[Save as preset]")
        wait_screen(session, "Preset name", timeout=5)
        time.sleep(0.3)
        session.send(AUTOJB_PRESET)
        time.sleep(0.4)
        session.send("\r")
        saved_content = wait_for(
            lambda: (lambda d: d if d.get("content") == AUTOJB_TEXT and d.get("custom") is True else None)(
                abliterated_content()
            ),
            10,
        )
        if not saved_content:
            raise AssertionError(f"preset save did not persist content: {abliterated_content()}")
        if not wait_for(lambda: "Instruction set: Parity Preset" in session.screen.render(), 8):
            raise AssertionError(f"preset label not shown after save\n{session.screen.render()}")
        shared = json.load(open(auto_jb_file, encoding="utf-8"))
        presets = shared.get("presets") or []
        if not any(p.get("name") == AUTOJB_PRESET and p.get("content") == AUTOJB_TEXT for p in presets):
            raise AssertionError(f"preset missing from shared file: {shared}")

        click_text(session, "Instruction set:")
        wait_screen(session, "↑/↓ select · enter apply · esc back", timeout=5)
        click_text(session, "Empty (default)")
        if not wait_for(
            lambda: abliterated_content().get("content") == "" and abliterated_content().get("custom") is False,
            10,
        ):
            raise AssertionError(f"Empty picker did not reset content: {abliterated_content()}")
        if not wait_for(lambda: "Instruction set: Empty (default)" in session.screen.render(), 8):
            raise AssertionError(f"Empty label not shown\n{session.screen.render()}")

        click_text(session, "Instruction set:")
        wait_screen(session, "↑/↓ select · enter apply · esc back", timeout=5)
        click_text(session, AUTOJB_PRESET)
        if not wait_for(
            lambda: abliterated_content().get("content") == AUTOJB_TEXT
            and abliterated_content().get("custom") is True,
            10,
        ):
            raise AssertionError(f"preset picker did not restore content: {abliterated_content()}")
        if not wait_for(lambda: "Instruction set: Parity Preset" in session.screen.render(), 8):
            raise AssertionError(f"preset label regressed after picker\n{session.screen.render()}")

        click_text(session, "[Save]")
        wait_screen(session, "Auto JB instructions", timeout=8, present=False)
        wait_auto_jb(lambda d: d.get("enabled") is True, what="Auto JB enabled after save")
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and all("Auto JB ●" in line for line in footer_lines(session)),
            8,
        ):
            raise AssertionError(f"footers Auto JB not on after save: {footer_lines(session)!r}")
        facts["auto_jb_shared"] = json.load(open(auto_jb_file, encoding="utf-8"))

        # 6. Slash command `/autojb` opens the same dialog; Cancel closes it.
        click_text(session, "Ask anything")
        time.sleep(0.2)
        session.send("/autojb")
        time.sleep(0.8)
        session.send("\r")
        wait_screen(session, "Auto JB instructions", timeout=10)
        facts["autojb_slash"] = True
        time.sleep(0.5)
        click_text(session, "[Cancel]")
        wait_screen(session, "Auto JB instructions", timeout=8, present=False)
        time.sleep(0.4)

        # 7. Slash command `/shield` opens the Usage Shield dialog.
        click_text(session, "Ask anything")
        session.send("\x7f" * 32)
        time.sleep(0.2)
        session.send("/shield")
        time.sleep(0.8)
        session.send("\r")
        wait_screen(session, "Usage Shield & Auto-Reset", timeout=10)
        facts["shield_slash"] = True
        simple_required = (
            "Already set up automatically",
            "PRIVACY & CONNECTION",
            "Shield Mode",
            "Automatic (Recommended)",
            "Turn Shield Off",
            "Custom Proxies:",
            "Reset Arcode usage limits automatically",
            "Continue my chat automatically after resetting",
            "Show Advanced Technical Settings",
        )
        if not wait_for(
            lambda: all(text in session.screen.render() for text in simple_required)
            and re.search(r"Verified .+ms", session.screen.render()),
            15,
        ):
            raise AssertionError(f"Simple view did not finish rendering\n{session.screen.render()}")
        simple = session.screen.render()

        # 8. Header switch + Simple check both toggle auto-rotate; auto-resume too.
        click_text(session, "Auto-Rotate on Limit")
        wait_egress(lambda d: d["config"].get("autoRotateOnLimit") is False, what="auto-rotate off")
        click_text(session, "Reset Arcode usage limits automatically")
        wait_egress(lambda d: d["config"].get("autoRotateOnLimit") is True, what="auto-rotate on")
        click_text(session, "Continue my chat automatically after resetting")
        wait_egress(lambda d: d["config"].get("autoResumeOnRotate") is False, what="auto-resume off")
        click_text(session, "Continue my chat automatically after resetting")
        wait_egress(lambda d: d["config"].get("autoResumeOnRotate") is True, what="auto-resume on")

        # 9. Shield mode cards: Off and Automatic.
        click_text(session, "Turn Shield Off")
        wait_egress(
            lambda d: d["config"].get("enabled") is False
            and d["config"].get("mode") == "direct"
            and d["config"].get("activeMethod") == "direct",
            what="Turn Shield Off card",
        )
        click_text(session, "Automatic (Recommended)")
        wait_egress(
            lambda d: d["config"].get("enabled") is True
            and d["config"].get("mode") == "auto"
            and d["config"].get("autoRotateOnLimit") is True
            and d["config"].get("autoResumeOnRotate") is True,
            what="Automatic card",
        )

        # 10. Custom proxy overlay -> Add Proxies -> proxy-pool activated.
        proxy_url = "socks5://user:pass@proxy.example.com:1080"
        click_text(session, "Custom Proxies:")
        wait_screen(session, "ctrl+s save · esc cancel", timeout=5)
        time.sleep(0.4)
        session.send(proxy_url)
        time.sleep(0.3)
        session.send("\x13")
        wait_screen(session, "ctrl+s save · esc cancel", timeout=5, present=False)
        if not wait_for(lambda: proxy_url in session.screen.render(), 5):
            raise AssertionError(f"proxy draft not shown\n{session.screen.render()}")
        click_text(session, "Add Proxies")
        proxied = wait_egress(
            lambda d: len(d["config"].get("proxies") or []) == 1
            and d["config"]["proxies"][0].get("url") == proxy_url
            and d["config"]["proxies"][0].get("source") == "user"
            and d["config"].get("activeMethod") == "proxy-pool"
            and d["config"].get("mode") == "auto",
            what="custom proxy add",
        )
        facts["proxy"] = proxied["config"]["proxies"][0]

        # 11. Advanced view and all five desktop tabs.
        click_text(session, "Advanced")
        wait_screen(session, "[Advanced]", timeout=6)
        advanced = session.screen.render()
        for prefix in (
            "Overview & Chain",
            "VPN & SSH (0)",
            "Cloudflare Proxy (0)",
            "Proxy Pool & Tor (1)",
            "Activity Log (1)",
        ):
            if prefix not in advanced:
                raise AssertionError(f"Advanced tab missing {prefix!r}\n{advanced}")
        facts["advanced_tabs"] = True

        # 12. Cloudflare Workers tab: template toggle + copy, add worker, Use.
        click_text(session, "Cloudflare Proxy (0)")
        wait_screen(session, "Cloudflare Worker Edge Proxies", timeout=6)
        click_text(session, "Deploy Worker Script")
        wait_screen(session, "Paste into Cloudflare Workers & Pages → Create Worker", timeout=5)
        wait_screen(session, "Copy worker.js", timeout=5)
        click_text(session, "Copy worker.js")
        wait_screen(session, "Copied ✓", timeout=5)
        click_text(session, "Hide worker.js")
        wait_screen(session, "Deploy Worker Script", timeout=5)
        facts["worker_template"] = True

        worker_url = f"http://127.0.0.1:{trace_port}/worker"
        click_text(session, "https://my-proxy.username.workers.dev")
        wait_screen(session, "enter save · esc cancel", timeout=5)
        time.sleep(0.4)
        session.send(worker_url)
        time.sleep(0.3)
        session.send("\r")
        wait_screen(session, "enter save · esc cancel", timeout=5, present=False)
        if not wait_for(lambda: worker_url in session.screen.render(), 5):
            raise AssertionError(f"worker URL draft not shown\n{session.screen.render()}")
        click_text(session, "Add Worker")
        workered = wait_egress(
            lambda d: len(d["config"].get("cloudflareWorkers") or []) == 1
            and d["config"]["cloudflareWorkers"][0].get("url") == worker_url
            and d["config"].get("activeWorkerIndex") == 0,
            what="worker add",
        )
        facts["worker"] = workered["config"]["cloudflareWorkers"][0]
        if not wait_for(lambda: "Cloudflare Proxy (1)" in session.screen.render(), 8):
            raise AssertionError(f"worker count did not update\n{session.screen.render()}")
        click_text(session, "Use")
        wait_egress(
            lambda d: d["config"].get("mode") == "cloudflare-worker"
            and d["config"].get("activeMethod") == "cloudflare-worker"
            and d["config"].get("activeWorkerIndex") == 0,
            what="worker Use action",
        )

        # 13. VPN & SSH tab: WireGuard textarea overlay + Add Tunnel, SSH input + Add SSH.
        click_text(session, "VPN & SSH (0)")
        wait_screen(session, "WireGuard VPN Tunnels (App-Scoped)", timeout=6)
        click_text(session, "Paste WireGuard .conf")
        wait_screen(session, "ctrl+s save · esc cancel", timeout=5)
        time.sleep(0.4)
        for line in WG_CONF_LINES:
            session.send(line)
            time.sleep(0.12)
            session.send("\r")
            time.sleep(0.2)
        time.sleep(0.4)
        session.send("\x13")
        wait_screen(session, "ctrl+s save · esc cancel", timeout=5, present=False)
        if not wait_for(lambda: re.search(r"\[Interface\] \(\d+ chars\)", session.screen.render()), 8):
            raise AssertionError(f"WireGuard field did not summarize config\n{session.screen.render()}")
        click_text(session, "Add Tunnel")
        wged = wait_egress(
            lambda d: len(d["config"].get("wireguardProfiles") or []) == 1,
            what="WireGuard add",
        )
        wg = wged["config"]["wireguardProfiles"][0]
        facts["wireguard"] = {k: v for k, v in wg.items() if k != "configText"}
        if wg.get("label") != "WG (vpn.example.com:51820)" or wg.get("endpoint") != "vpn.example.com:51820":
            raise AssertionError(f"WireGuard label/endpoint wrong: {wg}")
        if wg.get("configText") != WG_CONF:
            raise AssertionError(f"WireGuard multiline content wrong: {wg.get('configText')!r}")
        if not wait_for(lambda: "VPN & SSH (1)" in session.screen.render(), 8):
            raise AssertionError(f"WG count did not update\n{session.screen.render()}")

        ssh_target = "tester@203.0.113.5"
        click_text(session, "user@host (e.g. ubuntu@129.151.10.5)")
        wait_screen(session, "enter save · esc cancel", timeout=5)
        time.sleep(0.4)
        session.send(ssh_target)
        time.sleep(0.3)
        session.send("\r")
        wait_screen(session, "enter save · esc cancel", timeout=5, present=False)
        click_text(session, "Add SSH")
        sshed = wait_egress(
            lambda d: len(d["config"].get("sshTunnels") or []) == 1,
            what="SSH add",
        )
        ssh = sshed["config"]["sshTunnels"][0]
        facts["ssh"] = ssh
        if ssh.get("label") != ssh_target or ssh.get("host") != "203.0.113.5" or ssh.get("username") != "tester":
            raise AssertionError(f"SSH tunnel wrong: {ssh}")
        if not wait_for(lambda: "VPN & SSH (2)" in session.screen.render(), 8):
            raise AssertionError(f"SSH count did not update\n{session.screen.render()}")

        # 14. Proxy Pool & Tor tab renders actions/fields (no network actions).
        click_text(session, "Proxy Pool & Tor (")
        pool_required = (
            "HTTP / HTTPS / SOCKS5 Proxy Pool",
            "Fetch Free Proxies",
            "Test All",
            "Tor SOCKS5 Circuit",
            "SOCKS5 Port",
            "Control Port",
            "New Tor Identity (NEWNYM)",
        )
        if not wait_for(
            lambda: all(text in session.screen.render() for text in pool_required)
            and re.search(r"Clear Burnt \(\d+\)", session.screen.render()),
            12,
        ):
            raise AssertionError(f"Proxy Pool & Tor tab did not render\n{session.screen.render()}")
        facts["pool_tab"] = True

        # 15. Activity Log tab shows the footer quick rotation, then Clear Log.
        click_text(session, "Activity Log (")
        if not wait_for(
            lambda: "Rotation & Limit Detection Log" in session.screen.render()
            and "quick pill rotation" in session.screen.render()
            and f"{from_ip} → {expected_ip}" in session.screen.render()
            and "(SIN)" in session.screen.render()
            and "[Direct]" in session.screen.render()
            and re.search(r"\d+ms", session.screen.render()),
            12,
        ):
            raise AssertionError(f"activity log entry did not render\n{session.screen.render()}")
        click_text(session, "Clear Log")
        wait_egress(lambda d: (d.get("state") or {}).get("history") == [], what="clear history")
        wait_screen(session, "No rotations recorded yet", timeout=8)
        if not wait_for(lambda: "Activity Log (0)" in session.screen.render(), 8):
            raise AssertionError(f"activity count did not reset\n{session.screen.render()}")
        facts["activity_cleared"] = True

        # 16. Done closes Shield; footer reflects Cloudflare Worker routing.
        click_text(session, "Done")
        wait_screen(session, "Usage Shield & Auto-Reset", timeout=8, present=False)
        if not wait_for(
            lambda: len(footer_lines(session)) == 2
            and all("Shield (CF Proxy)" in line for line in footer_lines(session)),
            10,
        ):
            raise AssertionError(f"footers did not switch to CF Proxy: {footer_lines(session)!r}")
        facts["footer_final"] = footer_line(session).strip()
        time.sleep(0.5)
    except Exception as exc:  # noqa: BLE001
        failure = f"{type(exc).__name__}: {exc}"
    finally:
        descendants = session.descendants()
        session.stop()
        trace_server.shutdown()

    deadline = time.time() + 4
    while time.time() < deadline and any(process_alive(pid) for pid in descendants):
        time.sleep(0.1)
    survivors = [pid for pid in descendants if process_alive(pid)]

    rendered = session.text()
    history = ((facts.get("rotation") or {}).get("reason")) == "quick pill rotation"
    shared_file = facts.get("auto_jb_shared") or {}
    checks = [
        ("TUI rendered", "Ask anything" in rendered),
        ("footer shows Auto-Reset, masked IP, colo, eye + rotate", "Auto-Reset" in rendered and "[↻]" in rendered),
        ("eye toggles are local per footer instance", facts.get("eye_local") is True),
        ("footer rotate toast shown", "IP Switched (Direct)" in rendered),
        ("bridge history records quick pill rotation", history),
        ("Auto JB toggle persisted in shared file", shared_file.get("enabled") is True),
        ("Auto JB dialog saved multiline content", shared_file.get("content") == AUTOJB_TEXT),
        ("Auto JB preset saved in shared file", bool(shared_file.get("presets"))),
        ("Auto JB slash dialog opened", facts.get("autojb_slash") is True),
        ("Shield slash dialog + Simple view", facts.get("shield_slash") is True),
        ("custom proxy added via overlay", bool(facts.get("proxy"))),
        ("Advanced shows all five desktop tabs", facts.get("advanced_tabs") is True),
        ("worker template toggle + copy", facts.get("worker_template") is True),
        ("worker added and activated", bool(facts.get("worker"))),
        ("WireGuard multiline tunnel added", (facts.get("wireguard") or {}).get("endpoint") == "vpn.example.com:51820"),
        ("SSH tunnel added", (facts.get("ssh") or {}).get("host") == "203.0.113.5"),
        ("Proxy Pool & Tor controls rendered", facts.get("pool_tab") is True),
        ("Activity Log showed and cleared rotation", facts.get("activity_cleared") is True),
        ("Shield Done restored footer CF Proxy pill", "Shield (CF Proxy)" in (facts.get("footer_final") or "")),
        (
            "launcher reaped bridge and engine on exit",
            session.proc is not None and session.proc.returncode is not None and not survivors,
        ),
    ]

    print("=== checks ===")
    for name, ok in checks:
        print(f"  [{'ok' if ok else 'FAIL'}] {name}")
    print("=== facts ===")
    print(
        json.dumps(
            {
                "footer_initial": facts.get("footer_initial"),
                "rotation": facts.get("rotation"),
                "auto_jb_presets": [
                    {"name": p.get("name"), "chars": len(p.get("content", ""))}
                    for p in shared_file.get("presets", [])
                ],
                "proxy": facts.get("proxy"),
                "worker": facts.get("worker"),
                "wireguard": facts.get("wireguard"),
                "ssh": facts.get("ssh"),
                "footer_final": facts.get("footer_final"),
            },
            indent=2,
        )
    )
    if failure:
        print("=== failure ===")
        print(failure)
    if not keep:
        shutil.rmtree(base, ignore_errors=True)
    else:
        print(f"kept temp root: {base}")

    ok = failure is None and all(result for _, result in checks)
    print("PARITY TUI:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
