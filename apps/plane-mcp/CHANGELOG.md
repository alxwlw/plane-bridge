# Changelog

All notable changes to `plane-mcp` are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Releases are tagged `plane-mcp-v<version>`; how a
release is cut: [RELEASING.md](../../RELEASING.md).

## [Unreleased]

### Added

- `plane_projects`: lists the projects of the Plane workspaces.
- `plane_my_items`: lists the open work items assigned to the tenant's owner, sorted by due date.
- `plane_item`: one work item by key, with its description as text and the last comments.
- `plane_create_item`: creates a work item, assigned to the owner unless the agent says otherwise.
- `plane_add_comment`: adds a plain-text comment to a work item.
- The `Host` header of `/mcp` is checked against `PLANE_MCP_ALLOWED_HOSTS` (DNS-rebinding protection).
- The tenant file `tenants.json` and the per-tenant secret `PLANE_MCP_<ID>_PLANE_SECRET`.
- The image `ghcr.io/alxwlw/plane-mcp` for `linux/amd64` and `linux/arm64`.
