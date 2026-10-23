"""Registers one emulator's lab app through the app's normal flow (phone -> SMS code from the dev log -> profile name ->
username), then optionally opens a chat with a peer username. The verification code goes server log -> adb input via
tools/enter-code.sh and is never printed.

  python -I tools/register.py daniel            # emulator-5554, +1 604 555 0101, "Daniel Test", username danieltest
  python -I tools/register.py jon               # emulator-5556, +1 604 555 0102, "Jon Test",    username jontest
  python -I tools/register.py daniel --chat jontest.29   # then start a chat with that username
  python -I tools/register.py jon --accept "Daniel Test" # then accept the message request from that name
555-01xx numbers are reserved for fiction; they reach no one (VERIFICATION_SENDER=log sends nothing).
"""
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ui  # noqa: E402

USERS = {
    "daniel": ("emulator-5554", "6045550101", "Daniel Test", "danieltest"),
    "jon": ("emulator-5556", "6045550102", "Jon Test", "jontest"),
}
PKG = "app.msgr.android.lab"
HERE = os.path.dirname(os.path.abspath(__file__))


def tap(serial, pattern, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        n = ui.find(serial, pattern)
        if n:
            ui.adb(serial, "shell", "input", "tap", str(n["cx"]), str(n["cy"]))
            return n
        time.sleep(1)
    raise SystemExit(f"{serial}: timed out waiting for {pattern!r}")


def edit_field(serial, label):
    """Taps the EditText whose accessible label matches (the field, not its floating-label TextView)."""
    for n in ui.nodes(serial):
        if n["cls"].endswith("EditText") or n["cls"] == "android.view.View":
            if n["label"] == label and n["cls"] != "android.widget.TextView":
                ui.adb(serial, "shell", "input", "tap", str(n["cx"]), str(n["cy"]))
                return
    tap(serial, "^" + label + "$")


def typ(serial, text):
    ui.adb(serial, "shell", "input", "text", text.replace(" ", "%s"))


def enter_code(serial, since="3m"):
    """Same as tools/enter-code.sh: newest log-sender code -> adb input, never printed."""
    remote = ("export PATH=$PATH:/share/ZFS1_DATA/.qpkg/container-station/bin; export HOME=/tmp DOCKER_CONFIG=/tmp/.docker; "
              f"docker logs --since {since} msgr-lab-server-1 2>&1 | grep -o '\"verificationCode\":\"[0-9]*\"' | tail -1 "
              "| grep -o '[0-9]\\{6\\}'")
    deadline = time.time() + 30
    code = ""
    while time.time() < deadline and len(code) != 6:
        code = subprocess.run(["ssh", "-o", "BatchMode=yes", "nas", remote], capture_output=True, text=True).stdout.strip()
        if len(code) != 6:
            time.sleep(2)
    if len(code) != 6:
        raise SystemExit(f"{serial}: no verification code in the server log")
    ui.adb(serial, "shell", "input", "text", code)
    del code


def register(serial, number, name, username):
    # No on-screen keyboard: with hw.keyboard=yes the IME would otherwise cover the bottom-sheet buttons.
    ui.adb(serial, "shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "0")
    ui.adb(serial, "shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1", check=False)
    tap(serial, r"^Phone number$")
    typ(serial, number)
    tap(serial, r"^Continue$")
    tap(serial, r"^Verification code$")
    enter_code(serial)
    tap(serial, r"^Verify$")
    tap(serial, r"^Not now$", 60)
    # Live delivery starts on an app foreground (LiveDelivery.foregroundObserver); a fresh registration has had none
    # since the credential appeared, so background + foreground once (upstream behaviour, recorded in the runbook).
    ui.adb(serial, "shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(1)
    ui.adb(serial, "shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1", check=False)
    profile(serial, name, username)


def profile(serial, name, username):
    # A cleared app asks for POST_NOTIFICATIONS again (pm clear drops the install-time -g grant).
    deadline = time.time() + 10
    while time.time() < deadline and not ui.find(serial, r"^Settings$"):
        allow = ui.find(serial, r"^Allow$")
        if allow:
            ui.adb(serial, "shell", "input", "tap", str(allow["cx"]), str(allow["cy"]))
        time.sleep(1)
    tap(serial, r"^Settings$")
    tap(serial, r"^Profile$")
    edit_field(serial, "Name")
    typ(serial, name)
    tap(serial, r"^Save$")
    ui.find(serial, "Profile saved") or time.sleep(2)
    tap(serial, r"^Back to settings$")
    tap(serial, r"^Privacy$")
    tap(serial, r"^Username$")
    time.sleep(1)
    current = next((n for n in ui.nodes(serial) if n["cls"].endswith("EditText")), None)
    if current and current["text"] and current["text"] != "Your username":
        print(f"{serial}: username already set ({current['text']})")
    else:
        ui.adb(serial, "shell", "input", "tap", str(current["cx"]), str(current["cy"]))
        typ(serial, username)
        tap(serial, r"^Save$")
        tap(serial, r"^Confirm$")
        time.sleep(2)
    link = next((n["label"] for n in ui.nodes(serial) if "/u/" in n["label"]), "")
    print(f"{serial}: registered as {name}, username {link.rsplit('/u/', 1)[-1] or '?'}")
    tap(serial, r"^Back to privacy$")
    tap(serial, r"^Back to chats$")


def chat(serial, peer_username):
    tap(serial, r"^New message$")
    tap(serial, r"^Username, phone number")
    typ(serial, peer_username)
    tap(serial, r"^Start chat$")
    tap(serial, r"^Message$")
    typ(serial, "hello from the lab")
    tap(serial, r"^Send$")
    print(f"{serial}: chat started with {peer_username}")


def accept(serial, peer_name):
    tap(serial, r"message request", 60)
    tap(serial, "^" + peer_name + "$")
    tap(serial, r"^Accept$")
    print(f"{serial}: accepted {peer_name}")


def main():
    who = sys.argv[1]
    serial, number, name, username = USERS[who]
    if "--accept" in sys.argv:
        accept(serial, sys.argv[sys.argv.index("--accept") + 1])
        return
    if "--profile-only" in sys.argv:
        profile(serial, name, username)
    elif "--chat-only" not in sys.argv:
        register(serial, number, name, username)
    if "--chat" in sys.argv:
        chat(serial, sys.argv[sys.argv.index("--chat") + 1])


if __name__ == "__main__":
    main()
