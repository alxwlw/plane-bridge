---
'@alxwlw/plane-hooks': patch
---

A Vercel production deploy is marked once, when traffic moves (`deployment.promoted`). Failed GitHub deploys and failed builds of the apps in `dokploy.apps` are marked, previews are not. Vercel and Dokploy are answered `202` and their incidents are retried from the inbox, so a failed Dokploy build is no longer lost while Plane is down. The mark is a line of its own, `deploy.marked`, with the same fields.
