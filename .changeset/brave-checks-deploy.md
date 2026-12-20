---
'@alxwlw/plane-hooks': patch
---

A check run of a deploy service (`checks.runs`, e.g. Cloudflare Workers Builds) on the rule's branch becomes a GitHub Deployment and moves work items like any deploy; the App asks for `checks: read` and the `check_run` event.
