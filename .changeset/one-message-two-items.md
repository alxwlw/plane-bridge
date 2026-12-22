---
'@alxwlw/plane-discord': patch
---

A Discord message added to a second work item of the same project is written there too. Plane keeps a comment's `external_id` unique across the project, so the second comment was dropped while the bot answered "→ comment in …"; the same happened to a message already synced from a bound thread. The `external_id` of a comment is now `<work item id>:<message id>`; comments with the old id are still recognised, so a repeat adds no second comment.
