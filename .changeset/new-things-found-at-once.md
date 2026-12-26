---
'@alxwlw/plane-miro': patch
'@alxwlw/plane-discord': patch
---

A lookup of something just created in Plane no longer fails for up to 10 minutes: when a list the app keeps does not have it, the app asks Plane for that list again, at most once in 30 seconds, so something created right after such a reload can still be missed until the 30 seconds pass. When a reload fails, only the lookups waiting for it fail: what the app already had is still answered, and the next lookup it cannot answer asks again at once. The project pickers (the `Create Plane work item` form and the Miro panel) still list a new project only after the next reload, up to 10 minutes.

plane-miro: the search finds the work items of a new project, and a card shows the name of a new state and of a new assignee. A card written with "—" or without a name, before this update or within those 30 seconds, stays so until the next change of its work item.

plane-discord: when `/plane-link` is refused because the thread already holds a work item of a new project, the answer names that work item. A new workspace member is named by their name instead of "someone".

While something looked up is not in Plane at all (a member who left and is still an assignee, say), this costs at most one extra reload of that list every 30 seconds while Plane answers.
