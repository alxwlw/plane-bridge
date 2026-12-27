---
'@alxwlw/plane-hooks': minor
---

A new optional tenant key, `weeklyReport` (`collection`, `readers`, `from`, `timeZone`): the service files one locked page per finished week into a private wiki collection, with the work closed and started per project and what each person did, and `scripts/weekly-report.ts` builds a week by hand. To turn it on, tick the report's scopes in the Plane App form first (see the README). A tenants file without the key behaves as before and nothing has to be done. A version before this one treats the key as unknown and does not start, so remove `weeklyReport` from `tenants.json` before going back.
