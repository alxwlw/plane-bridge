---
'@alxwlw/plane-hooks': patch
---

Plane releases (`release: true`) are created under a token of their own with the releases scopes of Plane v4.2. An app that was not granted them works as before: the deploy is delivered and one `warn` line names the refusal.
