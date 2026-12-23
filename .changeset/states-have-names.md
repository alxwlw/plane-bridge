---
'@alxwlw/plane-graph': patch
---

`snapshot.json` carries `stateName`, the name of the work item's state in Plane, next to `stateGroup`: two states of one group can now be told apart. The SQLite file gets one new column at the first start; the field is `null` until the first sync, which runs at start. Nothing has to be done by hand.
