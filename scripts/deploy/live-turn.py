#!/usr/bin/env python3
"""Opt-in authenticated TURN packet proof using live-smoke's private credentials."""
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlsplit


def probe(credential, host, flags, denied=False):
    # Space packets for WAN permission setup; the default 20 ms can race channel binding.
    command = [
        "docker", "run", "--rm", "--entrypoint", "turnutils_uclient",
        "coturn/coturn:4.6", *flags, "-c", "-n", "5", "-m", "2", "-z", "500",
        "-u", credential["username"], "-w", credential["password"],
        host,
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=45)
    except subprocess.TimeoutExpired:
        # Do not print the exception: its command includes the expiring credential.
        raise SystemExit("TURN packet probe timed out") from None
    output = result.stdout + result.stderr
    if denied:
        if result.returncode == 0 or "403 (Forbidden IP)" not in output:
            raise SystemExit("TURN private-peer denial failed")
        return
    totals = re.findall(r"tot_send_msgs=(\d+), tot_recv_msgs=(\d+)", output)
    if result.returncode != 0 or not totals:
        raise SystemExit("TURN packet probe failed")
    sent, received = map(int, totals[-1])
    if sent != 10 or received != sent or "Total lost packets 0 " not in output:
        raise SystemExit(f"TURN packet loss: sent={sent}, received={received}")


def main():
    root = Path(os.environ["MSGR_LIVE_DIR"])
    credential = json.loads((root / "turn.json").read_text())
    config = json.loads((root / "ios-session.json").read_text())
    endpoint = urlsplit(config["baseURL"])
    if endpoint.scheme != "https" or not endpoint.hostname:
        raise SystemExit("The live relay must use HTTPS")
    for label, flags in [
        ("UDP", ["-y"]),
        ("TCP", ["-y", "-t"]),
        ("TLS", ["-y", "-t", "-S", "-E", "/etc/ssl/certs/ca-certificates.crt"]),
    ]:
        probe(credential, endpoint.hostname, flags)
        print(f"PASS TURN {label}: ten packets sent/received, zero loss", flush=True)
    peer = os.environ.get("MSGR_TURN_PRIVATE_PEER")
    if peer:
        probe(credential, endpoint.hostname, ["-e", peer], denied=True)
        print("PASS TURN: private peer remains denied", flush=True)


if __name__ == "__main__":
    main()
