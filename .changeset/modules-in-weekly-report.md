---
'@alxwlw/plane-hooks': minor
---

A new optional key inside `weeklyReport`, `modules` (`{ "unfiledAfterDays": 7 }`): the weekly page then also tells what is out of order in the modules of the projects at the time of the build, namely the open work items that are in no module and were created more than that long ago, the open modules with no open work items and the closed modules with open ones. To turn it on, tick **Modules** (Read) in the Plane App form first and save, then add the key and restart; in the other order the whole report stops until the tick is saved. Without the key nothing changes and nothing has to be done. A version without this key does not start with it in `tenants.json`, so remove `modules` before going back.
