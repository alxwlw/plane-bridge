---
'@alxwlw/plane-miro': patch
---

Binding a sticker to another work item of the same project after the service lost its database keeps the sticker's text. The comment with the text was dropped, because Plane keeps a comment's `external_id` unique across the project, and with `keepSource: false` the sticker was then deleted. The `external_id` of the comment is now `<work item id>:<board>:<item>`; comments with the old id are still recognised.
