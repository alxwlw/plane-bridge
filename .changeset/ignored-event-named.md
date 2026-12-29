---
'@alxwlw/plane-discord': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-miro': patch
---

The `plane.ignored` line of a signed webhook now names it: `on` is the event and `action` the action. The `plane.rejected` line of a signed webhook whose event the service knows but cannot read (`bad_payload`) names them too, and `data` lists the field names of its `data`. A name longer than 40 characters is left out, and no other value of the body is logged.
