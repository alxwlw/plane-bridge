---
'@alxwlw/plane-discord': patch
---

UUIDs in `tenants.json` may be written in any case. An upper-case `workspaceId` used to pass the config check and then refuse every Plane delivery with `unknown_workspace`; an upper-case id in `hiddenProjects` hid nothing, an upper-case `projectId` of a channel or `plane` id of a user matched no project or person, and an upper-case `appInstallationId` was not found when Plane answered with a list of installations.
