---
'@alxwlw/plane-hooks': minor
---

A new optional tenant key, `incidents.labels`: label names put on every new incident work item next to `alert` or `deploy-failed`, created when the project lacks them. A tenants file without the key behaves as before. A version before this one treats the key as unknown and does not start, so remove it from `tenants.json` before going back.
