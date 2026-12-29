---
'@alxwlw/plane-discord': patch
---

A message written in a thread reaches the work item even when the event about its transfer was lost, when the bot can see the new project: the service reads the item before the comment and, when the recorded project no longer shows it, finds the project that does (`thread.moved`). An old thread without a recorded project is now found in any project, not only in the first one Plane lists. Every message in a bound thread now costs a read of the work item, and when the recorded project does not show it, the other projects are read too, at most once in ten minutes for an item none of them shows (an archived one, a request not yet accepted).
