---
'@alxwlw/plane-discord': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-hooks': patch
'@alxwlw/plane-mcp': patch
'@alxwlw/plane-miro': patch
---

A Plane API request that gets no answer now says why, e.g. `Plane GET /projects/ → 0 (ECONNREFUSED)`: plane-mcp shows it in the tool's answer, the other apps in the log lines that carry the error text. For such a request `warm.failed` and `ix.failed` of plane-discord and `watchdog.failed` of plane-hooks carry `status` and `reason` instead of the text. The request for the bot token is unchanged: it says `Plane token request → 0`, with no reason. A Plane list that announces a next page without a usable cursor is an error; plane-hooks, plane-discord and plane-miro used to take the part they had for the whole list.
