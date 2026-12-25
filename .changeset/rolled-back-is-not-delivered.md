---
'@alxwlw/plane-hooks': patch
---

A work item with several PRs no longer moves on when one of them was taken out of its environment by a Vercel promote of an older deploy. GitHub keeps no record of such a promote, so the hub used to count the PR as still deployed and moved the work item with the next deploy of another repository. Now the later of the two counts: the last deploy the hub handled or the last successful one on GitHub. A Vercel instant rollback still changes nothing: its event names no commit.
