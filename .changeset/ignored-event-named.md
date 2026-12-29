---
'@alxwlw/plane-discord': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-miro': patch
---

The `plane.ignored` line of a signed webhook now names it: `on` is the event and `action` the action. A name longer than 40 characters is left out, and no other value of the body is logged.
