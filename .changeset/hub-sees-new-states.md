---
'@alxwlw/plane-hooks': patch
---

A work item in a state created in Plane less than 10 minutes ago is moved. Before, the hub did not know the state until its list of states was read again, answered `unknown state` and skipped the move for good. Now a state the list does not have makes the hub read the list again, at most once in 30 seconds per project.
