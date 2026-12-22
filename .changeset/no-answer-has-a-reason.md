---
'@alxwlw/plane-discord': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-hooks': patch
'@alxwlw/plane-mcp': patch
'@alxwlw/plane-miro': patch
---

A Plane request that gets no answer is logged with its method, path and reason, e.g. `Plane GET /projects/ → 0 (ECONNREFUSED)`. A Plane list that announces a next page without a usable cursor is an error; plane-hooks, plane-discord and plane-miro used to take the part they had for the whole list.
