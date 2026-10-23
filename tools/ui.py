"""Minimal adb + uiautomator driver for MSGR Lab (stdlib only, no app changes, no test hooks).

  python ui.py <serial> dump                    # list visible text/desc nodes with bounds
  python ui.py <serial> tap <regex>             # tap the first node whose text/content-desc matches
  python ui.py <serial> type <text>             # type into the focused field
  python ui.py <serial> wait <regex> [secs]     # wait until a node matches (exit 1 on timeout)
  python ui.py <serial> key <KEYCODE>
Reads the accessibility tree via `uiautomator dump`, so it works on FLAG_SECURE screens (which screencap blacks out).
"""
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

ADB = os.path.join(os.environ.get("ANDROID_HOME") or os.path.join(os.environ["LOCALAPPDATA"], "Android", "Sdk"),
                   "platform-tools", "adb.exe" if os.name == "nt" else "adb")


def adb(serial, *args, check=True):
    r = subprocess.run([ADB, "-s", serial, *args], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if check and r.returncode != 0:
        raise SystemExit(f"adb {' '.join(args)} failed: {r.stderr.strip()}")
    return r.stdout


def nodes(serial):
    for _ in range(3):
        out = adb(serial, "exec-out", "uiautomator", "dump", "/dev/tty", check=False)
        i = out.find("<?xml")
        if i >= 0:
            xml = out[i:out.rfind(">") + 1]
            try:
                root = ET.fromstring(xml)
                break
            except ET.ParseError:
                pass
        time.sleep(1)
    else:
        return []
    found = []
    for n in root.iter("node"):
        label = (n.get("text") or "") or (n.get("content-desc") or "")
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
        if m:
            x1, y1, x2, y2 = map(int, m.groups())
            found.append({"label": label, "text": n.get("text") or "", "desc": n.get("content-desc") or "",
                          "cls": n.get("class") or "", "focused": n.get("focused") == "true",
                          "clickable": n.get("clickable") == "true", "cx": (x1 + x2) // 2, "cy": (y1 + y2) // 2})
    return found


def find(serial, pattern):
    rx = re.compile(pattern, re.I)
    for n in nodes(serial):
        if n["label"] and rx.search(n["label"]):
            return n
    return None


def main():
    serial, cmd, *rest = sys.argv[1:]
    if cmd == "dump":
        for n in nodes(serial):
            if n["label"] or n["cls"].endswith("EditText"):
                print(f'{n["cls"].split(".")[-1]:<14} {"F" if n["focused"] else " "} ({n["cx"]},{n["cy"]}) {n["label"]!r}')
    elif cmd == "tap":
        n = find(serial, rest[0])
        if not n:
            raise SystemExit(f"no node matches {rest[0]!r}")
        adb(serial, "shell", "input", "tap", str(n["cx"]), str(n["cy"]))
        print(f'tapped {n["label"]!r}')
    elif cmd == "tapxy":
        adb(serial, "shell", "input", "tap", rest[0], rest[1])
    elif cmd == "type":
        # `input text` needs spaces as %s; keep to safe characters.
        text = rest[0].replace(" ", "%s")
        adb(serial, "shell", "input", "text", text)
    elif cmd == "key":
        adb(serial, "shell", "input", "keyevent", rest[0])
    elif cmd == "wait":
        deadline = time.time() + (float(rest[1]) if len(rest) > 1 else 30)
        while time.time() < deadline:
            n = find(serial, rest[0])
            if n:
                print(f'found {n["label"]!r}')
                return
            time.sleep(1)
        raise SystemExit(f"timeout waiting for {rest[0]!r}")
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
