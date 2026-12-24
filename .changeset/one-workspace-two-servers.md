---
'@alxwlw/plane-discord': minor
---

Several Discord servers can share one Plane workspace. Two new tenant keys: `projects` lists the projects a server sees (required when tenants share a workspace, and no project may be in two lists), `hiddenLabels` hides single work items by label. A mention of the agent gets one answer per workspace. A tenants file without the new keys behaves as before.
