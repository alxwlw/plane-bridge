---
'@alxwlw/plane-discord': minor
---

The message command can file into the Intake of a project instead of creating a work item. A new key `createIn`, `project` (the default) or `intake`, on a tenant or on a channel of its channel map. With `intake` the reply says that the decision will come there, and about five minutes after a decision (later with more than 20 requests waiting) the thread of the request, or a reply to the message, says accepted, declined or closed as a duplicate. To turn it on in a running installation, first move it to this release (the `:0.1` image tag does not reach it), then tick **Intakes** Read and Write in the form of the Plane app and save, then set `createIn` and restart: without the marks Plane issues that tenant no token. Without `createIn` nothing changes and nothing has to be done. A version before this one treats `createIn` as an unknown key and does not start, so restore the earlier `tenants.json` before going back.
