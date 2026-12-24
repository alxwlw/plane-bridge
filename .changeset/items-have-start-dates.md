---
'@alxwlw/plane-graph': patch
---

`snapshot.json` carries `startDate`, the start date of the work item in Plane (`YYYY-MM-DD`, or `null`): an agent can now tell an item that is not due to start yet. The SQLite file gets one new column at the first start; the field is `null` until the first sync, which runs at start. Nothing has to be done by hand.
