---
'@alxwlw/plane-discord': patch
---

A work item transferred to another project keeps its Discord threads: the service records the new project for them and for the messages turned into the item. Nothing is posted about the transfer; the threads of an item moved into a hidden project stop being synced. In the log this is `thread.moved`.
