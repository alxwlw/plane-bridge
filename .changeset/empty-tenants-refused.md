---
'@alxwlw/plane-discord': minor
'@alxwlw/plane-graph': minor
'@alxwlw/plane-hooks': minor
'@alxwlw/plane-miro': minor
---

**Breaking:** the service no longer starts with `"tenants": []`: the error is `tenants file lists no tenant`. Before you upgrade, list a tenant in the file, or stop the container if the service has nothing to serve.
