---
'@alxwlw/plane-hooks': patch
---

A successful Vercel production deploy is marked once, when traffic moves (`deployment.promoted`), so a Vercel webhook without that event no longer marks successful production deploys. Failed GitHub deploys in the environments of the repository's `delivery.repos` rule and failed builds of the apps in `dokploy.apps` are marked, previews are not. Vercel and Dokploy are answered `202` and their incidents are retried from the inbox, so a failed Dokploy build is no longer lost while Plane is down. What still fails after the retries, from GitHub, Vercel or Dokploy, stays `failed` in the inbox, and `scripts/inbox.ts retry` runs it again at the next start. Vercel no longer resends a failed deploy whose incident was not written, and a GitHub Redeliver of a delivery that is done no longer reruns its failed incident. The mark is a line of its own, `deploy.marked`, with the same fields.
