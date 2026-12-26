---
'@alxwlw/plane-miro': patch
---

A card deleted by hand on the board comes back: "To Plane" on its sticker again, or a new link to the board in the work item, puts a new card instead of answering with the deleted one. Both also bring an existing card up to date. Repeating a conversion on a board that has become read-only now says that the app cannot write to it, not that Miro did not answer. In the log, `card.gone` also comes from conversions and board links, `miro.not_connected` is one line per event, and a reply of Miro without a card id is `link.card_failed` instead of `job.dropped`. A new link to a board that has become read-only is `link.card_failed`, and the service adds no link of its own to the work item. The database gets one column when the service starts; the former image still works with it, but converting again a sticker first converted by this version would put a second card.
