"""Resolve producer/name/consumer pairs through the run-ticket-lane's own contract readers (MSGR-1.10-SERVER).

Usage: python3 resolve_pair.py <gantry engine dir> <isolated instance dir> <producer key> <name> [<name> ...]

Prints JSON {name: {"consumers": [{"key", "requires"}], "producers": [{"key", "type", "spec"}]}} from
Lane.consumers_of and Lane.producers_of over the isolated store, so a receipt states which consumer records
contract_gate.py had to check and which producer spec the lane parsed. Read-only: it never writes the store.
Used by scripts/contract-receipts.mjs (MSGR-1.10), scripts/contract-receipts-lib.mjs (MSGR-1.13-SERVER),
scripts/group-contract-receipts.mjs (MSGR-1.14-SERVER), scripts/attachment-contract-receipts.mjs (MSGR-1.15-SERVER)
and scripts/backup-contract-receipts.mjs (MSGR-1.12-SERVER).
"""
import json
import sys

engine, instance, producer, names = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
sys.path.insert(0, engine)
from lane_lib import Lane  # noqa: E402

lane = Lane(instance)
out = {}
for name in names:
    out[name] = {
        "consumers": [{"key": c["key"], "requires": c.get("requires") or {}}
                      for c in lane.consumers_of(name, exclude=producer)],
        "producers": sorted(({"key": p["key"], "type": p.get("type", "mock"), "spec": p.get("spec") or {}}
                             for p in lane.producers_of(name)), key=lambda p: p["key"]),
    }
print(json.dumps(out, sort_keys=True))
