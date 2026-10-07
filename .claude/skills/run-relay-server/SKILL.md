---
name: run-relay-server
description: Use when starting the msgr relay server locally to see a change working end to end - builds, starts it on PORT, and probes GET /healthz.
disable-model-invocation: true
---

!`node --version && git rev-parse --short HEAD`

Starts a real listening process, so run it only when asked.

```bash
npm run build
PORT=${PORT:-8080} MSGR_BUILD_SHA=$(git rev-parse --short HEAD) npm start   # run in the background
curl -fsS http://127.0.0.1:${PORT:-8080}/healthz   # expect {"ok":true}
```

Start the server with `run_in_background` and wait for the port with Monitor, not a sleep loop. Any other env the server needs comes from the shell or a local .env copied from .env.example - never write real secret values into a tracked file. Stop the process when done and report the /healthz response.
