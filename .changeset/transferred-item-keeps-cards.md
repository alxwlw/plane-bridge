---
'@alxwlw/plane-miro': patch
---

A work item transferred to another project keeps its Miro cards: they show the new key as soon as the webhook arrives, the panel still reads them, and "To Plane" on the sticker finds the same work item instead of making a second one in the former project. When the webhook was lost, the panel reads the cards again once a Miro link is added to the work item in its new project; when it came while a card was being put, "To Plane" on the sticker again does that. The cards of an item moved into a hidden project turn `disabled`, and nothing else of it is sent to Miro.
