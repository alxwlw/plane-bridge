---
'@alxwlw/plane-discord': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-miro': patch
---

The `plane.rejected` line of a signed webhook whose `event` or `action` is not a string now says in `detail` what the body looks like: the types of the two and the names of the fields, never a value.
