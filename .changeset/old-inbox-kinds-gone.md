---
'@alxwlw/plane-hooks': patch
---

An unfinished event of Vercel or Dokploy, and an incident still to be resolved, that 0.1.0 left in the inbox is not carried over by the upgrade: it ends as `failed` with `inbox kind … is unknown to this build`, and `scripts/inbox.ts retry` does not help. Before you upgrade from 0.1.0, let the queue finish and check that `scripts/inbox.ts failed` lists nothing you still need.
