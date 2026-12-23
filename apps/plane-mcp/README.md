# plane-mcp

A [Bun](https://bun.sh) service that gives an agent its [Plane](https://plane.so) work items over
[MCP](https://modelcontextprotocol.io) (Streamable HTTP, `:8080/mcp`): five tools that act as the bot of a Plane App,
one workspace or several. It is the one exception in this repository to "no third-party runtime dependencies": it
uses `@modelcontextprotocol/server` and `zod`, which the image build bundles into one file (`bun build`) together
with the workspace packages `@alxwlw/plane-app` and `@alxwlw/plane-kit`. It keeps no state and has no database.

plane-mcp is a Plane App (OAuth, a bot token per workspace). Plane Apps exist in Plane Cloud and in the self-hosted
Commercial Edition, its Free plan included. The open-source Community Edition (`makeplane/plane`) has none, so
plane-mcp cannot run against it. Check a self-hosted instance with `curl https://plane.example.com/api/instances/`:
its `edition` must be `PLANE_COMMERCIAL`.

## Tools

| Tool                | `readOnlyHint` | What it does                                                                                                          | Arguments                                                                                                                 |
| ------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `plane_projects`    | `true`         | Lists the projects of the workspaces: workspace, identifier, name.                                                    | `workspace` (optional)                                                                                                    |
| `plane_my_items`    | `true`         | Open work items assigned to the tenant's owner: key, title, state, priority, due date, link; sorted by due date.      | `workspace` (optional)                                                                                                    |
| `plane_item`        | `true`         | One work item by key (for example `WEB-31`): state, assignees, due date, description as text and the last 5 comments. | `workspace` (optional), `key`                                                                                             |
| `plane_create_item` | `false`        | Creates a work item in a project, assigned to the owner unless `assignToOwner` is `false`. The team sees it.          | `workspace` (optional), `project` (identifier), `title`, `description`, `priority`, `due` (`YYYY-MM-DD`), `assignToOwner` |
| `plane_add_comment` | `false`        | Adds a plain-text comment to a work item by key. The team sees it.                                                    | `workspace` (optional), `key`, `text`                                                                                     |

`workspace` is the tenant id from `tenants.json`. With one tenant it may always be left out. With several, the read
tools may leave it out and ask all tenants; `plane_create_item` needs it; `plane_add_comment` looks the key up in every
tenant and needs it only when the key exists in more than one, or when another tenant failed to answer (the comment
is then not guessed into the tenant that did). All five tools set `openWorldHint`; the
two writing ones set `destructiveHint: false`. `plane_my_items` returns at most 200 items and says `truncated: true`
when there were more.

There is no tool to delete anything, to change a state, or to assign anyone but the tenant's owner (`ownerId`).

Text that comes from Plane is untrusted. It reaches the agent flat (HTML turned into plain text, control characters
removed), cut to 4000 characters for a description and 1000 for a comment, and the description of `plane_item` says
that the text is data, not instructions. Text from the agent goes to Plane as data: a description and a comment (each up to 20000
characters) are stored as escaped paragraphs, never as markup. A title (up to 255 characters) goes into Plane's
plain-text `name` as typed, so `<b>` in a title is shown as the characters `<b>`, not as bold. If Plane does not
answer a write (a timeout or a reset), the error says that the item or comment may have been created: check before
retrying.

## Security

- **`/mcp` has no authentication.** Publish it only into an internal network, next to the one agent that uses it
  (the same compose network, a tailnet): whoever reaches the port can call the tools as the bot.
- **The `Host` header is checked** against `PLANE_MCP_ALLOWED_HOSTS` (DNS-rebinding protection): a request with
  another `Host` is refused and logged as `mcp.host_refused` (the value itself is not logged). List every name a
  client uses to reach the service, without ports.
- **The bot can do exactly seven things**: the scopes `projects:read`, `projects.states:read`,
  `workspaces.members:read`, `projects.work_items:read`, `projects.work_items:write`,
  `projects.work_items.comments:read` and `projects.work_items.comments:write`. Plane refuses anything else.
- **Confirming a write is the client's job.** `plane_create_item` and `plane_add_comment` carry
  `readOnlyHint: false`; the client must ask a human before it calls them (in Hermes: `trust: untrusted` for this
  server). The service does not ask.

## Compatibility

| Plane                                               | Supported | Checked on                                   |
| --------------------------------------------------- | --------- | -------------------------------------------- |
| Plane Cloud                                         | yes       | not yet                                      |
| Commercial Edition, self-hosted, Free plan included | yes       | 2026-12-01, v4.1.0 (Business and Free plans) |
| Community Edition                                   | no        | —                                            |

Checked live on 2026-12-01 against a self-hosted Commercial Edition v4.1.0, one app installed in a Business and in a
Free workspace, under the bot token with the seven scopes: the bot's sign-in, `plane_projects`, `plane_my_items`
(the same items as Plane's own count with the same query under the owner's key) and `plane_item`. That check found
that `plane_item` lost the assignees (Plane v4.1.0 lists them as member objects); 0.1.0 fixes it. The two writing
tools were not called in it.

## Install checklist

Below, `acme` is the tenant id and `example-ws` the Plane workspace slug.

1. **Register the Plane App** (Workspace settings → Integrations → Apps → Build your own; on Plane Cloud the form
   opens at `https://app.plane.so/<workspace-slug>/settings/integrations/create/`). Connection Type: choose
   **Workspace-Level Connection**. Leave Setup URL and Webhook URL empty: the service has no routes for them. Redirect
   URI: any https address of yours; the page it points to may not open, because Plane puts the installation id into
   the address bar after the consent, and you read it from there. Tick the scopes (a grid, Read and Write columns, in
   the **Projects** section):

   | Row in the grid    | Read | Write | Scope names                                                               |
   | ------------------ | ---- | ----- | ------------------------------------------------------------------------- |
   | Projects           | yes  | no    | `projects:read`                                                           |
   | Project States     | yes  | no    | `projects.states:read`                                                    |
   | Workspace Members  | yes  | no    | `workspaces.members:read`                                                 |
   | Work Items         | yes  | yes   | `projects.work_items:read`, `projects.work_items:write`                   |
   | Work Item Comments | yes  | yes   | `projects.work_items.comments:read`, `projects.work_items.comments:write` |

   Copy the **Client ID** and the **Client Secret** at once: the Secret is shown only once.

2. **Install the app** in the workspace as a workspace admin, through its consent page. The Install button in
   Integrations → Apps does nothing for an app without a Setup URL (Plane v4.1.0), so open the page yourself, in a
   browser signed in to Plane (`https://plane.example.com` stands for `PLANE_MCP_PLANE_URL`):

   ```text
   https://plane.example.com/auth/o/authorize-app/?client_id=<Client ID>&response_type=code&redirect_uri=<Redirect URI>&scope=projects%3Aread%20projects.states%3Aread%20workspaces.members%3Aread%20projects.work_items%3Aread%20projects.work_items%3Awrite%20projects.work_items.comments%3Aread%20projects.work_items.comments%3Awrite
   ```

   `<Redirect URI>` is the one of step 1, exactly as registered and URL-encoded (`https%3A%2F%2F…`); the scopes are
   joined by `%20`, not `+`. On the consent page pick the workspace and accept (Plane says the app "hasn't been
   reviewed or approved by Plane"; every private app shows it). Read `app_installation_id=<uuid>` from the address
   bar of the page you land on after the consent.

   One app serves several workspaces: open the same address again and pick another workspace (the page marks those
   the app is already installed in). The Client ID and the Client Secret are shared, each installation has its own
   `app_installation_id`, and each workspace is a tenant of its own in step 4 (its own
   `PLANE_MCP_<ID>_PLANE_SECRET`, holding the same secret).

3. **Find the owner's UUID** (`ownerId`): the owner's **user** id, the `id` of the owner's row in
   `GET /api/v1/workspaces/<slug>/members/` (the same id work items list in `assignees`), not the e-mail or the name.
   Any workspace API key can read it:

   ```bash
   curl -H "X-API-Key: <key>" https://plane.example.com/api/v1/workspaces/example-ws/members/
   ```

4. **Write `tenants.json`** in `config/` (`mkdir config && $EDITOR config/tenants.json`);
   [`tenants.example.json`](tenants.example.json) is the reference:

   ```json
   {
   	"tenants": [
   		{
   			"id": "acme",
   			"workspace": "example-ws",
   			"plane": {
   				"clientId": "<Client ID from step 1>",
   				"appInstallationId": "<the id from step 2>"
   			},
   			"ownerId": "00000000-0000-4000-8000-000000000004"
   		}
   	]
   }
   ```

5. **Start the service** on a Docker network the agent is also on (`docker network create agent-net`, and the agent's
   container joins it). A plain `docker run` without `--network` lands on the default bridge, where the agent cannot
   reach it by name. The file is read only at start: after a change of it or of env,
   remove the container and run the command again.

   ```bash
   docker run -d --name plane-mcp --restart unless-stopped \
     --network agent-net \
     -v "$PWD/config:/config:ro" \
     -e PLANE_MCP_PLANE_URL=https://api.plane.so \
     -e PLANE_MCP_PLANE_WEB_URL=https://app.plane.so \
     -e PLANE_MCP_ALLOWED_HOSTS=plane-mcp \
     -e PLANE_MCP_ACME_PLANE_SECRET='<Client Secret from step 1>' \
     ghcr.io/alxwlw/plane-mcp:0.1
   ```

   The `docker run` above has no way out to Plane yet: an `internal` network has no egress, so give the container a
   second, ordinary network of its own (`docker network create plane-mcp-egress && docker network connect
   plane-mcp-egress plane-mcp`), or point `HTTPS_PROXY` at a proxy that is on `agent-net`.

   The same as a compose service, with no published port. It joins two networks and not `default` (every service
   without `networks:` is on `default`, so on `default` all of them could call the unauthenticated write endpoint, and
   plane-mcp, which holds the bot secret, could reach them): `agent-net`, internal and shared with the agent only (the
   agent reaches `http://plane-mcp:8080/mcp`, nothing outside can), and `plane-mcp-egress`, which only plane-mcp joins
   and which gives it DNS and a way out to Plane. A Docker `internal` network alone has neither, so the service could
   not reach Plane (unless `HTTPS_PROXY` points at a proxy on that network). The secret comes from the shell or from an
   `.env` file next to the compose file:

   ```yaml
   services:
     plane-mcp:
       image: ghcr.io/alxwlw/plane-mcp:0.1
       container_name: plane-mcp
       restart: unless-stopped
       networks: [agent-net, plane-mcp-egress]
       volumes:
         - ./config:/config:ro
       environment:
         PLANE_MCP_PLANE_URL: https://api.plane.so
         PLANE_MCP_PLANE_WEB_URL: https://app.plane.so
         PLANE_MCP_ALLOWED_HOSTS: plane-mcp
         PLANE_MCP_ACME_PLANE_SECRET: ${PLANE_MCP_ACME_PLANE_SECRET}
   networks:
     agent-net:
       internal: true
     plane-mcp-egress: {}
   ```

   The agent's own service joins `agent-net` too (`networks: [agent-net]`).

   `docker logs plane-mcp` shows the `listening` line with `"id":"acme"`.

   A stop (`SIGTERM` or `SIGINT`: a new image, a restart) refuses new connections, waits up to 8 s for the calls in
   flight and logs `stopped` with `"drained":true`; if a call did not finish in that time, the line is a `warn` with
   `"drained":false` and the call gets no answer (a write may or may not have reached Plane: check before retrying).
   A step of the stop that fails logs `stop.failed`, the other steps still run and the exit code is 1. Do not set
   `stop_grace_period` (or `docker stop -t`) below 10 s, the Docker default: the container could be killed before the
   stop has finished.

6. **Check** from a container on the same network (the service answers `GET` and `HEAD /healthz` with `ok`, any
   other method with 405):

   ```bash
   H='Content-Type: application/json'; A='Accept: application/json, text/event-stream'
   curl -s http://plane-mcp:8080/mcp -H "$H" -H "$A" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
   curl -s http://plane-mcp:8080/mcp -H "$H" -H "$A" -H 'MCP-Protocol-Version: 2025-06-18' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
   ```

   The first answers with `"protocolVersion":"2025-06-18"`, the second lists the five tools. Then ask the agent for
   `plane_projects`: the answer proves the token and the installation.

## Configuration

Environment:

| Variable                      | Required | Meaning                                                                                                     |
| ----------------------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `PLANE_MCP_PLANE_URL`         | yes      | Plane API base URL, e.g. `https://plane.example.com`; on Plane Cloud `https://api.plane.so`                 |
| `PLANE_MCP_PLANE_WEB_URL`     | no       | Plane web address for work-item links; default `PLANE_MCP_PLANE_URL`; on Plane Cloud `https://app.plane.so` |
| `PLANE_MCP_ALLOWED_HOSTS`     | yes      | Comma-separated host names (no ports) a client may use in the `Host` header                                 |
| `PLANE_MCP_<ID>_PLANE_SECRET` | yes      | Per tenant: client secret of the Plane App                                                                  |
| `PLANE_MCP_CONFIG`            | no       | Tenants file, default `/config/tenants.json`                                                                |
| `PORT`                        | no       | Listen port, default `8080`                                                                                 |

`<ID>` is the tenant id in upper case. Tenant file keys (all required, no others):

| Key                       | Meaning                                                                         |
| ------------------------- | ------------------------------------------------------------------------------- |
| `id`                      | Tenant id, `^[a-z][a-z0-9]{0,15}$`; the `workspace` argument of the tools       |
| `workspace`               | Plane workspace slug (the `<slug>` in `https://app.plane.so/<slug>/…`)          |
| `plane.clientId`          | Client ID of the Plane App                                                      |
| `plane.appInstallationId` | The `app_installation_id` of step 2                                             |
| `ownerId`                 | UUID of the member whose work items are "mine"; the only assignee the tools set |

Ids and workspace slugs are unique across tenants; UUIDs are read in lower case. A missing or malformed value stops
the start with one message listing every problem; the message names variables and JSON paths, never values.

Requests to Plane go through `HTTPS_PROXY` / `NO_PROXY` when they are set (Bun's `fetch` reads them; the app has no
proxy code). Plane is asked at most 50 times a minute per tenant. Logs are one JSON line per event on stdout; they
carry the tool name, the outcome and the time, never an argument, a title, a description or a comment.

## Image

Releases are published as `:<version>` (for example `:0.1.0`), `:0.1` and `:latest`; the notes are in
[CHANGELOG.md](CHANGELOG.md) and on the GitHub Release `plane-mcp-v<version>`. Use `:0.1`: it takes patch releases
only, because a breaking configuration change raises the minor version and its changelog entry says how to upgrade.
Pin `:0.1.0` (or its digest) to stay on one release. `:latest` follows every release, breaking ones included: do not
use it for unattended updates.

`ghcr.io/alxwlw/plane-mcp` for `linux/amd64` and `linux/arm64`, built through `.github/workflows/image.yml`: releases
by `.github/workflows/release.yml`, and development builds (the tags `main` and `<commit sha>`) by
`.github/workflows/plane-mcp-image.yml` on every push to `main` that touches this directory or a package it ships.
Each platform is smoke-tested on its own runner by `.github/smoke/plane-mcp.sh` before publishing (`/healthz`,
`initialize`, `tools/list`, a foreign `Host` refused, the `listening` line, no `node_modules` in the image, a non-root
user).

The build context is the repository root, in three stages: `pnpm install --prod` from the lockfile, `bun build` into
one file, and a final image that carries that file only.

```bash
docker build -f apps/plane-mcp/Dockerfile -t plane-mcp:local . && .github/smoke/plane-mcp.sh plane-mcp:local
```
