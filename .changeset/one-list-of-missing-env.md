---
'@alxwlw/plane-discord': patch
'@alxwlw/plane-graph': patch
'@alxwlw/plane-hooks': patch
'@alxwlw/plane-mcp': patch
'@alxwlw/plane-miro': patch
---

Start errors: missing variables are now one list at the start of the message, the secrets of the tenants included, and some messages are worded differently.

plane-discord, plane-graph, plane-hooks and plane-miro no longer start with `"tenants": []`: the error is `tenants file lists no tenant`. plane-mcp already refused it. List a tenant in the file, or stop the container if the service has nothing to serve.

plane-graph, plane-hooks and plane-mcp now read an installation id of a UUID shape in lower case.
