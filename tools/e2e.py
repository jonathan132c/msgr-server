"""MSGR Lab two-emulator messaging check: real app, real server, real Signal-protocol encryption, driven by adb.

Precondition: both emulators run the lab app, registered (see RUNBOOK "Register"), and the two accounts already have
an accepted 1:1 conversation (Daniel Test <-> Jon Test). Each round sends a unique text A->B and B->A and waits until the
other emulator's UI shows the decrypted text (read from the accessibility tree; the app never sees this script).

  python -I tools/e2e.py                       # one round, both directions
  python -I tools/e2e.py --restart-server      # round, `docker compose restart server`, round
  python -I tools/e2e.py --relaunch            # round, force-stop + relaunch both apps, check history, round
Exit 0 only if every expected message arrived. Prints a JSON summary (no codes, keys or identifiers).
"""
import json
import os
import subprocess
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ui  # noqa: E402

PKG = "app.msgr.android.lab"
A = ("emulator-5554", "Daniel Test")
B = ("emulator-5556", "Jon Test")
# The conversation title is the peer's profile name once their encrypted profile arrived, else their username.
TITLE = {"Daniel Test": r"(Daniel Test|danieltest\.\d+)", "Jon Test": r"(Jon Test|jontest\.\d+)"}
TIMEOUT = 60


def launch(serial):
    ui.adb(serial, "shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1", check=False)


def open_conversation(serial, peer_name):
    """Gets `serial` into its conversation with `peer_name` from wherever the app is."""
    launch(serial)
    deadline = time.time() + 30
    while time.time() < deadline:
        title = "^" + TITLE[peer_name] + "$"
        if in_conversation(serial) and ui.find(serial, title):
            return
        for back in (r"^Back to chats$", r"^Back to privacy$", r"^Back to settings$"):
            n = ui.find(serial, back)
            if n and not in_conversation(serial):
                ui.adb(serial, "shell", "input", "tap", str(n["cx"]), str(n["cy"]))
                time.sleep(1)
        if not in_conversation(serial):
            # A leftover chat-list search filters the list down to nothing: clear it.
            search = next((x for x in ui.nodes(serial) if x["cls"].endswith("EditText") and x["text"]), None)
            if search:
                ui.adb(serial, "shell", "input", "tap", str(search["cx"]), str(search["cy"]))
                clear_composer(serial)
                ui.adb(serial, "shell", "input", "keyevent", "KEYCODE_ESCAPE")
        n = ui.find(serial, title)
        if n and not in_conversation(serial):
            ui.adb(serial, "shell", "input", "tap", str(n["cx"]), str(n["cy"]))
        time.sleep(1.5)
    raise SystemExit(f"{serial}: could not open the conversation with {peer_name}")


def clear_composer(serial):
    # One adb call: cursor to the end, then enough deletes for any leftover draft.
    ui.adb(serial, "shell", "input", "keyevent", "KEYCODE_MOVE_END", *(["KEYCODE_DEL"] * 80),
           "KEYCODE_MOVE_HOME", *(["KEYCODE_FORWARD_DEL"] * 80))


def in_conversation(serial):
    return ui.find(serial, r"^Add attachment$") is not None


def composer(serial):
    """The conversation's message field (the chat list's search box is an EditText too, so require the attach button)."""
    nodes = ui.nodes(serial)
    if not any(x["label"] == "Add attachment" for x in nodes):
        return None
    return next((x for x in nodes if x["cls"].endswith("EditText")), None)


def send(serial, text):
    for _attempt in range(3):
        field = composer(serial)
        if field is None:
            raise SystemExit(f"{serial}: no message composer on screen")
        # Focus the composer itself (its "Message" label disappears once a draft exists), clear any draft, type.
        ui.adb(serial, "shell", "input", "tap", str(field["cx"]), str(field["cy"]))
        time.sleep(0.5)
        clear_composer(serial)
        # Short chunks: after an emulator reboot the IME was seen dropping the tail of one long `input text`.
        for i in range(0, len(text), 8):
            ui.adb(serial, "shell", "input", "text", text[i:i + 8].replace(" ", "%s"))
            time.sleep(0.2)
        # `input text` returns before the app has consumed every key event: poll until the draft is complete.
        deadline = time.time() + 8
        field = composer(serial)
        while time.time() < deadline and not (field and field["text"].strip() == text):
            time.sleep(0.5)
            field = composer(serial)
        if field and field["text"].strip() == text:
            break
    else:
        raise SystemExit(f"{serial}: could not type into the composer")
    s = ui.find(serial, r"^Send$")
    if not s:
        raise SystemExit(f"{serial}: no Send button")
    ui.adb(serial, "shell", "input", "tap", str(s["cx"]), str(s["cy"]))


def wait_for(serial, text):
    t0 = time.time()
    while time.time() - t0 < TIMEOUT:
        if ui.find(serial, "^" + text + "$"):
            return round(time.time() - t0, 1)
        time.sleep(0.5)
    return None


def round_trip(label):
    tag = uuid.uuid4().hex[:6]
    out = {"round": label}
    for (src, src_name), (dst, dst_name) in ((A, B), (B, A)):
        text = f"lab {label} {tag} from {src_name.split()[0]}"
        send(src, text)
        secs = wait_for(dst, text)
        out[f"{src_name} -> {dst_name}"] = {"text": text, "received_after_s": secs}
        if secs is None:
            out["ok"] = False
            return out
    out["ok"] = True
    return out


def restart_server():
    cmd = ("export PATH=$PATH:/share/ZFS1_DATA/.qpkg/container-station/bin; export HOME=/tmp DOCKER_CONFIG=/tmp/.docker; "
           "cd /share/Container/msgr-lab && export MSGR_BUILD_SHA=$(cat src/.lab-source-sha) && "
           "docker compose -p msgr-lab --env-file secrets/lab.env -f src/deploy/compose.yml -f lab/compose.lab.yml "
           "restart server && for i in $(seq 1 30); do docker inspect -f '{{.State.Health.Status}}' msgr-lab-server-1 "
           "| grep -qx healthy && exit 0; sleep 2; done; exit 1")
    r = subprocess.run(["ssh", "-o", "BatchMode=yes", "nas", cmd], capture_output=True, text=True)
    return r.returncode == 0


def main():
    args = set(sys.argv[1:])
    results = []
    for serial, peer in ((A[0], B[1]), (B[0], A[1])):
        open_conversation(serial, peer)
    results.append(round_trip("r1"))
    if "--restart-server" in args:
        results.append({"server_restarted_healthy": restart_server()})
        time.sleep(5)  # the client's reconnect backoff
        results.append(round_trip("after-restart"))
    if "--relaunch" in args:
        before = [r for r in results if "ok" in r][-1]
        for serial, _ in (A, B):
            ui.adb(serial, "shell", "am", "force-stop", PKG)
        time.sleep(2)
        for serial, peer in ((A[0], B[1]), (B[0], A[1])):
            open_conversation(serial, peer)
        persisted = {}
        for k, v in before.items():
            if isinstance(v, dict):
                persisted[k] = bool(ui.find(A[0], "^" + v["text"] + "$")) and bool(ui.find(B[0], "^" + v["text"] + "$"))
        results.append({"history_visible_after_relaunch": persisted})
        results.append(round_trip("after-relaunch"))
    ok = all(r.get("ok", True) for r in results) and all(
        all(v.values()) for r in results for k, v in r.items() if k == "history_visible_after_relaunch") and all(
        r.get("server_restarted_healthy", True) for r in results)
    print(json.dumps({"ok": ok, "results": results}, indent=2))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
