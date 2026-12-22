---
'@alxwlw/plane-hooks': patch
'@alxwlw/plane-discord': patch
'@alxwlw/plane-miro': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-mcp': patch
---

A stop (`SIGTERM` or `SIGINT`: a new image, a restart) now waits up to 8 s for the requests in flight and the queued jobs (plane-mcp has no jobs; it also waits for a tool call whose client has hung up). Before, plane-hooks, plane-discord, plane-miro and plane-graph waited up to 10 s for their jobs and not for the requests, and plane-mcp waited with no limit for the calls whose client was still connected, so a long call could hold the stop until the container was killed. Do not set `stop_grace_period` below 10 s.

The stop logs `stopped` with `"drained":true`, or a `warn` with `"drained":false` when the work did not finish in time. A step of the stop that fails logs `stop.failed`, and the exit code is then 1.

The `server.error`, `unhandled.rejection`, `stop.failed`, `prune.failed`, `watchdog.failed`, `warm.failed` and `reconcile.failed` lines that an app writes carry the error class, its `code` when that is a word of text (a numeric code is left out), and `at`, the place in the code, when it is known. plane-hooks no longer puts the error message into `server.error`, `unhandled.rejection`, `prune.failed` and the `watchdog.failed` of a check run that failed as a whole.

`/healthz` answers `GET` and `HEAD`, any other method gets 405. plane-hooks and plane-mcp did not answer `HEAD` before; plane-discord, plane-miro and plane-graph answered any method.

plane-discord, plane-miro and plane-graph now remove old webhook delivery records at the start and once a day (before, not at the start: plane-discord and plane-miro once a day, plane-graph once an hour).
