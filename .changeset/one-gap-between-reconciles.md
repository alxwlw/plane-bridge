---
'@alxwlw/plane-graph': patch
---

A reconcile that succeeds less than 10 minutes before 03:00 UTC is no longer repeated at 03:00: the next one is at 03:00 the following night.

A failed reconcile is always one `sync.failed` line, also when it fails after the new copy is already in place, and no `sync.done` is written for it. A request that Plane refused or did not answer, and a failed token request, keep their message there; everything else, an answer that cannot be read included, is logged as its class, its `code` when that is a word of text, and `at`, the place in the code, when it is known, without the message. The `reconcile.failed` and `sync.enqueue_failed` lines are gone.

A stop (`SIGTERM` or `SIGINT`) no longer starts a reconcile that was waiting in the queue.
