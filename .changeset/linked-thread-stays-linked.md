---
'@alxwlw/plane-discord': patch
---

A `/plane-link` typed while the bot is opening a forum post or a thread is no longer lost. A deleted thread is unbound as soon as Discord says it is gone, for notifications and comments alike. A 404 without Discord's "unknown channel" code no longer opens a second forum post: that notification is dropped with `job.dropped`. After a tenant id changes in the tenants file, a thread can be linked again. A bot mention made outside a comment now reaches a channel where the item has a thread. `/plane-link` on a thread linked before projects were recorded names the key of the item that holds it, unless that item is hidden. In the log, the bot's own change to an item with a hidden label now has the reason `own` instead of `hidden_label`, and `thread.not_bound` is a new line.
