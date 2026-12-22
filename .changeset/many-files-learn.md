---
'@alxwlw/plane-discord': patch
---

UUIDs in `tenants.json` may be written in any case. An upper-case `workspaceId` used to pass the config check and then refuse every Plane delivery with `unknown_workspace`; an upper-case id in `hiddenProjects` hid nothing, and in `channels` or `users` it matched no project or person.
