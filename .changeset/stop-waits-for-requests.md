---
'@alxwlw/plane-hooks': patch
'@alxwlw/plane-discord': patch
'@alxwlw/plane-miro': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-mcp': patch
---

A stop (`SIGTERM` or `SIGINT`: a new image, a restart) now lets the requests in flight finish, together with the jobs they queued (plane-mcp has no jobs), and waits up to 8 s for them. Before, plane-hooks, plane-discord, plane-miro and plane-graph did not wait for requests in flight, and plane-mcp waited for its calls with no limit, so a long call held the stop until the container was killed. Do not set `stop_grace_period` below 10 s.

The stop logs `stopped` with `"drained":true`, or a `warn` with `"drained":false` when the work did not finish in time. A step of the stop that fails logs `stop.failed`, and the exit code is then 1.

Log lines about an unexpected failure (`server.error`, `unhandled.rejection`, a failed background run and the like) carry the error class, its `code` when it has one, and `at`, the place in the code, when it is known. plane-hooks no longer puts the error message into `server.error`, `unhandled.rejection`, `prune.failed` and the general `watchdog.failed` line. plane-mcp now logs `server.error` for a request that failed unexpectedly.

`/healthz` answers `GET` and `HEAD`, any other method gets 405. plane-hooks and plane-mcp did not answer `HEAD` before; plane-discord, plane-miro and plane-graph answered any method.

plane-discord, plane-miro and plane-graph now remove old webhook delivery records at the start and once a day (before, not at the start: plane-discord and plane-miro once a day, plane-graph once an hour).
