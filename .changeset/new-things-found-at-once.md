---
'@alxwlw/plane-miro': patch
'@alxwlw/plane-discord': patch
---

What was just created in Plane no longer stays unknown for up to 10 minutes: when something is missing from a list the app keeps, it asks Plane for that list again, at most once in 30 seconds. Something created less than 30 seconds after such a reload can still be missing until that time is over.

plane-miro: the search finds the work items of a new project, and a card shows the name of a new state and of a new assignee. A card that already shows "—" or misses a name is corrected at the next change of its work item.

plane-discord: when `/plane-link` is refused because the thread already holds a work item of a new project, the answer names that work item. A new workspace member is named by their name instead of "someone".

While something looked up is not in Plane at all (a member who left and is still an assignee, say), this costs at most one extra request per list every 30 seconds.
