---
'@alxwlw/plane-hooks': patch
---

A failed or timed-out check run of a `checks.runs` rule becomes a GitHub Deployment with a `failure` status and opens the deploy incident like any failed GitHub deployment; the next successful run resolves it. The `checks.recorded` log line carries the run's `conclusion`.
