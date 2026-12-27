# plane-bridge

Self-hosted integrations that connect a Plane workspace to GitHub, Grafana, Discord and Miro, draw the order its work can be done in, and give an agent its Plane work items over MCP.

plane-bridge is a community project. It is not affiliated with, endorsed by or supported by Plane Software, Inc.

## Integrations

### plane-hooks

![A Plane work item WEB-29 whose activity shows the plane-hooks bot moving it to In Progress when the pull request alxwlw/acme-web#3 was marked ready for review and to Done when it was merged, with the comments "Status → In Progress: alxwlw/acme-web#3" and "Status → Done: alxwlw/acme-web#3"](docs/images/plane-hooks.png)

- Moves a work item along by the facts of its pull requests and deploys (GitHub, Vercel, Dokploy): ready for review, merged, deployed.
- Opens incidents in a Plane project from Grafana alerts and from failed deploys, builds and backups.
- Comments the preview link of a Vercel preview on the work item.
- Where a tenant turns it on, files a weekly report of the work done as a page in a private wiki collection.

[README](apps/plane-hooks/README.md) · [Install checklist](apps/plane-hooks/README.md#install-checklist)

### plane-discord

![The Discord channel #acme-web: a "Work item created" post for WEB-30 "Sign-in: remember the last workspace" by the bot, and the /plane WEB-30 work item card under it](docs/images/plane-discord.png)

- Sends Plane events (a work item created or closed, an assignment, a mention) to Discord channels and DMs.
- Turns a Discord message into a work item, or into a comment on one.
- Where a server is set to, files the message into the Intake of a project instead and brings the decision back to its thread.
- `/plane KEY` answers in the channel with a card of the work item.

[README](apps/plane-discord/README.md) · [Install checklist](apps/plane-discord/README.md#install-checklist)

### plane-miro

![Three Miro stickies, each beside its plane-miro card for the work items WEB-31, WEB-32 and WEB-33, with the states Todo, In Progress and Backlog on the cards](docs/images/plane-miro.png)

- Turns the stickers of a Miro board into Plane work items, with a card of the work item next to each one.
- Shows the status of a work item on its cards, on every board that has one.
- A Miro link in a Plane comment puts the work item's card on that board.

[README](apps/plane-miro/README.md) · [Install checklist](apps/plane-miro/README.md#install-checklist)

### plane-graph

![plane-graph's demo page: the work order in waves with blocking edges, the filter bar, the agent-run note and the Can start now list](docs/images/plane-graph.png)

- Draws the order the work can be done in: work items joined by "blocks" in waves, the first of them ("Can start now") ready to start.
- Reports cycles, and flags tasks of one wave that share an area label as not parallel.
- Gives your own agent the data and a place to report back: `GET /t/<tenant>/snapshot.json` reads the graph, `POST /t/<tenant>/agent-runs` reports the relations and labels the agent added.

[README](apps/plane-graph/README.md) · [Install checklist](apps/plane-graph/README.md#install-checklist)

### plane-mcp

- Gives an agent its Plane work items over MCP: projects, the owner's open items, one item with its comments.
- Creates a work item or adds a comment on the agent's request; the client asks a human before each write.
- Runs next to the agent, with no authentication of its own: publish it only into an internal network.

[README](apps/plane-mcp/README.md) · [Install checklist](apps/plane-mcp/README.md#install-checklist)

## Plane editions

| Plane                                               | Supported                |
| --------------------------------------------------- | ------------------------ |
| Plane Cloud, Free plan included                     | yes                      |
| Commercial Edition, self-hosted, Free plan included | yes                      |
| Community Edition                                   | no: it has no Plane Apps |

The Plane Cloud Free plan was checked on 2026-12-09: plane-hooks, plane-discord, plane-miro and plane-graph were each
installed from their README alone and passed their minimal scenario. plane-mcp has not been checked on Plane Cloud yet.
Versions and dates are in the Compatibility section of each app, for example
[plane-hooks](apps/plane-hooks/README.md#compatibility).

## Install

1. Register the app in Plane. On Plane Cloud: Workspace settings → Integrations → Apps → Build your own.
2. Write `tenants.json`.
3. Set the environment variables.
4. Run the image `ghcr.io/alxwlw/plane-<app>:0.1`.

Each app's Install checklist has the exact order, values and final check:
[plane-hooks](apps/plane-hooks/README.md#install-checklist),
[plane-discord](apps/plane-discord/README.md#install-checklist),
[plane-miro](apps/plane-miro/README.md#install-checklist),
[plane-graph](apps/plane-graph/README.md#install-checklist),
[plane-mcp](apps/plane-mcp/README.md#install-checklist).

## Packages

- [`packages/plane-app`](packages/plane-app) — shared Plane App code: bot-token auth (`botTokenAuth`), the
  install redirect and callback (`planeSetupRedirect`, `planeOauthCallback`), the Plane webhook intake
  (`planeWebhook`), the delivery journal with its silence rule (`Deliveries`), the reader of env and the tenants file
  (`planeConfig`), an HTTP layer (`planeHttp`), the client of a tenant's workspace under the installation's token
  (`installationHttp`) and the installation's bot user read through it (`installationBot`).
- [`packages/plane-kit`](packages/plane-kit) — modules the Plane apps share: `body` (a request body read up to a
  limit), `html`, `queue`, `rate`, `record` (the check that a value is an object that is not null and not an array),
  `ttl`, `cache`, `log`, `service` (the process shell: start, ticks, stop, signals), `capture`
  (the request-capture script behind each app's `scripts/capture.ts`), `locale` (the tenant languages), `links` (work
  item and module URLs) and `comment-id`, plus `testing` (test-only helpers for the apps' guard tests).
- [`packages/release`](packages/release) — the release tool: which app versions to release, their tags and notes;
  see [RELEASING.md](RELEASING.md). Each app keeps a `CHANGELOG.md` next to its `package.json`; a
  change its users will notice ships with a [changeset](RELEASING.md#changesets).
- [`packages/plane-fake`](packages/plane-fake) — for tests only: Plane in memory behind HTTP, checked against recorded
  answers of a live Plane. The tests of plane-hooks, plane-discord, plane-miro and plane-graph run their own Plane
  client over it.

## Development

The apps have no third-party runtime dependencies, except `plane-mcp`: the MCP SDK and `zod`, bundled into its image.

A pnpm + moon monorepo on the [`@alxwlw/stack`](https://github.com/alxwlw/stack) toolchain canon.

```bash
pnpm install
pnpm exec moon run :lint :format :typecheck :test
pnpm exec stack check
```

## License

[MIT](LICENSE)
