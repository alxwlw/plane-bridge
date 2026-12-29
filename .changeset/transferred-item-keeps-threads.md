---
'@alxwlw/plane-discord': patch
---

A work item transferred to another project keeps its Discord threads: the service records the new project for them and for the messages turned into the item. A request accepted in Intake and moved before its decision was told is told with its new key. Nothing is posted about the transfer itself; the threads of an item moved into a hidden project stop being synced, and the decision on a request moved there is not told. In the log a transfer of an item with threads is `thread.moved`.
