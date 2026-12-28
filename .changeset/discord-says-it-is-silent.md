---
'@alxwlw/plane-discord': patch
---

When Discord does not answer at all, the reply to a command says `Discord is not responding`; before, it said `Discord answered 0`. A request that Plane refuses to take in Intake leaves the status in the log: the `ix.failed` line now has `"error":"PlaneApiError"` and `"status":400`.
