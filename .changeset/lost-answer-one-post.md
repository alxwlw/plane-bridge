---
'@alxwlw/plane-discord': patch
---

A lost answer to the creation of a forum post no longer makes a second post. A comment that waited in the queue while its work item was linked to another thread goes to the new thread and not to the old one. A deleted thread is unbound also when a retry is the one to find it. A notification goes to the thread a person linked while the old one was being unbound, without an extra post. A webhook moved to another channel no longer unbinds threads: the channel gets a new one. In the log, `notify.post_dup_skipped` and `notify.thread_unlinked` are new lines.
