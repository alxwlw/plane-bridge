---
'@alxwlw/plane-graph': patch
---

A restart while Plane is silent no longer logs `plane.silent` a second time: the open alert is now kept in the SQLite file. The file gets one new column at the first start; nothing has to be done by hand.
