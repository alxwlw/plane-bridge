---
'@alxwlw/plane-graph': minor
---

A new tenant key in `tenants.json`, `silenceHours`: the hours without a Plane delivery before `plane.silent`, an integer 1..720, default 72. A version before this one treats the key as unknown and does not start, so remove it from `tenants.json` before going back.
