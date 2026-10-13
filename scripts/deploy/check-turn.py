#!/usr/bin/env python3
"""Require a publicly trusted, hostname-valid TURN TLS listener after restart."""
import socket
import ssl
import sys
import time

context = ssl.create_default_context()
for attempt in range(30):
    try:
        with socket.create_connection((sys.argv[1], 5349), timeout=5) as raw:
            with context.wrap_socket(raw, server_hostname=sys.argv[1]):
                pass
        print("TURN TLS listener verified")
        break
    except (OSError, ssl.SSLError):
        if attempt == 29:
            raise SystemExit("TURN TLS listener failed verification; deployment marker unchanged")
        time.sleep(2)
