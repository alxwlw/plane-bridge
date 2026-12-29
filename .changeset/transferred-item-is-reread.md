---
'@alxwlw/plane-graph': patch
---

A work item transferred to another project is re-read as soon as its webhook arrives, so the graph shows its new key at once instead of after the nightly reconcile. An item moved into a project the copy does not know yet is left out until the reconcile that the read asks for.
