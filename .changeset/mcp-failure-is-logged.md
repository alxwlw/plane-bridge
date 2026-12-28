---
'@alxwlw/plane-mcp': patch
---

A failure of the MCP handler itself, answered with a bare 500, now leaves a log line: `mcp.failed` with the class of the error and its place in the code, never its text. Before, nothing was logged.
