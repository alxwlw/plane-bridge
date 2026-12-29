---
'@alxwlw/plane-discord': patch
---

A message in the thread of a work item that was transferred while its event was lost is no longer dropped when the bot can find the item in another project: Plane answers 403 for the read through the former project, and the bot now looks for the item in the other projects on a 403 as on a 404.
