---
'@alxwlw/plane-hooks': patch
---

A successful Vercel production deploy is marked once, when traffic moves (`deployment.promoted`). Failed GitHub deploys in the environments of the repository's `delivery.repos` rule and failed builds of the apps in `dokploy.apps` are marked, previews are not. Vercel and Dokploy are answered `202` and their incidents are retried from the inbox, so a failed Dokploy build is no longer lost while Plane is down. A Vercel or Dokploy event that still fails after the retries stays `failed` in the inbox, and `scripts/inbox.ts retry` runs it again at the next start; Vercel used to send it again itself. The mark is a line of its own, `deploy.marked`, with the same fields.
