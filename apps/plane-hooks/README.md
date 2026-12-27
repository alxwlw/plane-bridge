# plane-hooks

![A Plane work item WEB-29 whose activity shows the plane-hooks bot moving it to In Progress when the pull request alxwlw/acme-web#3 was marked ready for review and to Done when it was merged, with the comments "Status → In Progress: alxwlw/acme-web#3" and "Status → Done: alxwlw/acme-web#3"](../../docs/images/plane-hooks.png)

A [Bun](https://bun.sh) service that keeps [Plane](https://plane.so) work items in step with the code: it moves
a work item along by the facts of its pull requests and deploys (GitHub, Vercel, Dokploy) and opens incidents
from Grafana alerts and failed deploys, builds and backups. It is a Plane App for one or more tenants (a Plane
workspace each, with their own GitHub Apps and secrets), has no third-party runtime dependencies (it uses the workspace packages `@alxwlw/plane-app` and `@alxwlw/plane-kit`, which the image carries as source) and keeps its state in one
SQLite file.

What it does:

- **Status by pull request.** A work item belongs to the PRs that name its key (`ENG-12`) in the title or the
  branch. A PR ready for review puts it into the review state; a merged one moves it along the chain of
  environments the tenant configured, as far as the PR's merge commit has been deployed. The work item stands
  where its **least advanced** PR stands, and it only ever moves **forward**.
- **Deploys.** Every successful GitHub deployment of a configured environment writes "Deployed" on the
  work items of the PRs it carried, moves them, and on a release environment would create a Plane release (see [Releases](#behaviour)). A deploy
  of an older commit is a rollback: "Rolled back", the status stays.
- **Previews.** A Vercel preview gets one comment per work item and Vercel project, updated with each new link.
- **Incidents.** A Grafana alert, a failed GitHub or Vercel deploy and a failed Dokploy build or backup open a work
  item in the tenant's incident project; a repeat comments on it, a closed one is reopened, the recovery adds
  "Resolved". Closing stays a human decision.
- **Weekly report.** For a tenant that turns it on, one page per finished week in a private wiki collection: what
  was closed and started per project, and what each person did (see [Weekly report](#weekly-report)).

Keys only mentioned in a PR description get the PR link, never a status change. The incident project is never
touched by the status rules.

## Requirements

- **A Plane with Plane Apps**: Plane Cloud or the self-hosted Commercial Edition, not the Community Edition (see [Compatibility](#compatibility)).
- A public HTTPS address for the hub (`PLANE_HOOKS_PUBLIC_URL`, below `https://hooks.example.com`) that Plane,
  GitHub, Vercel, Grafana and Dokploy can reach.
- Docker. The hub runs from the image `ghcr.io/alxwlw/plane-hooks` (see [Image](#image)).
- Workspace admin rights in Plane, and owner rights on the GitHub account that will own the GitHub App.

## Compatibility

plane-hooks is a Plane App (OAuth, a bot token per workspace, signed webhooks). Plane Apps exist in Plane Cloud and in
the self-hosted Commercial Edition, its Free plan included. The open-source Community Edition (`makeplane/plane`)
has none, so plane-hooks cannot run against it. Check a self-hosted instance with
`curl https://plane.example.com/api/instances/`: its `edition` must be `PLANE_COMMERCIAL`.

| Plane                                               | Supported | Checked on                                                           |
| --------------------------------------------------- | --------- | -------------------------------------------------------------------- |
| Plane Cloud, Free plan included                     | yes       | 2026-12-09, a Free-plan workspace; 2026-11-23, a Business-plan trial |
| Commercial Edition, self-hosted, Free plan included | yes       | v4.1.0                                                               |
| Community Edition                                   | no        | —                                                                    |

Plane Cloud publishes no version number. On 2026-12-09 the app was installed from this README alone on a Free-plan Cloud
workspace with version 0.1.0, and its minimal scenario passed. The 2026-11-23 check, on the Business-plan trial, ran the
app's install and its minimal scenario with the 0.1.0 release candidates, whose code 0.1.0 ships unchanged. The
Commercial Edition version is the one the maintainer's own installations run every day.

## Install checklist

Do the steps in this order: the Plane App must exist before the hub can send anyone to its consent screen
(`/plane/setup` redirects with the real `clientId`; a placeholder ends in «Something went wrong» in Plane), the
Plane installation id only exists after that consent, and the GitHub App only exists after the tenant is known to
the hub. Only `appInstallationId` may be a placeholder at the start (the hub does not use it for `/plane/setup`,
and it does not check its shape). Below, `acme` is the tenant id, `example-ws` the Plane workspace slug.

1. **Register the Plane App** ([Plane App](#plane-app) below) with the hub's URLs. Copy the **Client ID** and the
   **Client Secret** at once: the Secret is shown only in the "App created" dialog.
2. **Write a first `tenants.json`** (the [minimal file](#tenantsjson) below) with the real `clientId` from step 1
   and `"appInstallationId": "placeholder"`. Leave out `github`, `incidents`, `delivery`, `dokploy` and
   `silenceHours`.
3. **Start the hub** ([`docker run`](#running-the-hub) below) with the real client secret in
   `PLANE_HOOKS_ACME_PLANE_SECRET`; on Plane Cloud set `PLANE_HOOKS_PLANE_URL=https://api.plane.so` (not the
   `app.plane.so` address of the browser). You should see the `listening` line with `"id":"acme"`, and
   `curl https://hooks.example.com/healthz` answers `ok`.
4. **Open `https://hooks.example.com/plane/setup?tenant=acme`** in a browser logged in to Plane as a workspace
   admin. It redirects to the Plane consent screen. Plane's consent screen says the app "hasn't been reviewed or
   approved by Plane"; every private app shows it, so approve it. You land on
   `https://hooks.example.com/plane/oauth/callback?…`, a plain-text page that prints
   `app_installation_id=<uuid>` (the hub also logs it as `plane.installed`).
5. **Put the id in** `tenants.json` (`plane.appInstallationId`) and **restart** the container. Then check that
   the hub is healthy: `/healthz` answers `ok` and the `listening` line appears again. Do not wait for the
   [watchdog](#watchdog) to prove the bot works: its first check runs 15 minutes after the start, so a quiet log
   right after a restart proves nothing (a `plane.auth_failed` after 15 minutes means a wrong client id, secret or
   installation id). The quick proof is step 8, or `scripts/probe-plane.ts` ([Development](#development)).
6. **Create the GitHub App**: in a browser logged in to GitHub as an owner of `acme`, open
   `https://hooks.example.com/github/setup?tenant=acme&owner=acme&kind=org` and press the button (see
   [GitHub App](#github-app); GitHub may ask to confirm sudo or 2FA). The callback page shows, once, the `github`
   entry for `tenants.json` and two env values: copy them right away. Add the entry, set `PLANE_HOOKS_GH_ACME_PRIVATE_KEY` and `PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET`,
   **restart**, then install the App on the repositories with the link on that page. The `listening` line now
   shows `"apps":["acme"]`.
7. **Turn on the inputs the check needs** (each is off until its secret is set; restart after setting it): add
   `delivery` and `incidents` to `tenants.json`, then set up [Grafana](#grafana), which step 8 uses.
   [Vercel](#vercel) and [Dokploy](#dokploy) are optional and not part of the check. A new Plane Cloud project
   has no `In Review` state (its states are Backlog, Todo, In Progress, Done and Cancelled): add one in the
   project's settings, or set `delivery.states.review` to a state the project has, for example `In Progress`.
   The `delivery` that step 8 needs is this one (`done` is the project's `Done`; `review` is the state you added or chose above):

   ```json
   "delivery": {
     "states": { "review": "In Review", "done": "Done" },
     "repos": [{ "repo": "acme/api", "environments": [] }]
   }
   ```

   With `"environments": []` a merge is the end of the road: the work item moves to `done` at once. With
   environments set (see [`tenants.json`](#tenantsjson)) a merge moves it only after a deploy of that environment
   contains the merge commit, so step 8's merge alone leaves it in the review state. The `listening` line lists the inputs that are on (`github`, `grafana`, `vercel`, `dokploy`); `delivery` and
   `incidents` are not in it, so there is no marker that those rules loaded. `delivery` never moves the work items of
   the incident project, so `incidents.project` must name a second project in a single-project workspace (see
   [Inputs](#inputs)). State names in `delivery` must match the project's states by name (case-insensitive, otherwise exact: `In Review`, `Done`); a name the project lacks shows
   only later, as one `warn` line (`event: "warning"`, `reason: "state_missing:<project>:<name>"`) on the first PR
   that needs it.

8. **Check.** The minimal scenario is the Plane App and the GitHub App: a merged PR moves a work item, and a
   Grafana test alert opens an incident.
   - Create a work item in a project that `delivery` covers. On a new Plane Cloud workspace a product tour pops up
     over the work-item dialog the first time: close it. You see the item with its key, for example `ENG-1`.
   - Open a draft PR on `acme/api` whose title has the key (`ENG-1`) and mark it ready for review: the work item
     moves to the review state and gets a comment naming the PR.
   - Merge the PR: the work item moves to the done state and gets a second comment.
   - In Grafana open **Alerting → Contact points**, press **View** on the `plane-hooks` contact point (it is marked
     **Provisioned**, so it has no **Edit**, and the list has no **Test**), and press **Test** on that page (see
     [Grafana](#grafana)): a work item opens in `incidents.project`. The hub keys an incident by the alert's
     fingerprint, so a second test of the same alert lands on that incident as a comment.

   Vercel and Dokploy are not part of the check. From a sender, a signed test delivery can also be posted with
   `scripts/replay.ts` (see [Development](#development)).

## Inputs

| Path                                                         | Sender                           | Authentication                                                               |
| ------------------------------------------------------------ | -------------------------------- | ---------------------------------------------------------------------------- |
| `POST /hooks/github`                                         | every GitHub App of every tenant | App by `x-github-hook-installation-target-id`, `x-hub-signature-256`         |
| `POST /hooks/<tenant>/grafana`                               | Grafana webhook contact point    | `Authorization: Bearer ph_<48 hex>`                                          |
| `POST /hooks/<tenant>/vercel`                                | Vercel account webhook           | `x-vercel-signature`, hex HMAC-SHA1 of the raw body                          |
| `POST /hooks/<tenant>/dokploy`                               | Dokploy «Custom» notification    | `Authorization: Bearer <secret>` (a static header: Dokploy has no signature) |
| `GET /github/setup?tenant=<id>&owner=<login>&kind=org\|user` | a person                         | creates the tenant's GitHub App from a manifest                              |
| `GET /github/callback`                                       | GitHub                           | signed `state`; shows the values for `tenants.json` and env once             |
| `GET /plane/setup?tenant=<id>`                               | a person                         | redirects to the Plane consent screen                                        |
| `GET /plane/oauth/callback`                                  | Plane                            | prints the `app_installation_id`                                             |
| `POST /plane/webhook`                                        | Plane                            | always `200 ok`, the body is not read (the hub only writes to Plane)         |
| `GET /healthz`, `HEAD /healthz`                              | probes                           | `ok`; any other method answers 405                                           |

A disabled input (its secret unset), an unknown tenant and an unknown App answer 404 before the body is read,
with no log line. Bodies over 4 MiB answer 413. An accepted GitHub, Vercel or Dokploy event is saved to the inbox
and answered `202` at once, without waiting for Plane or GitHub (GitHub waits 10 s and never retries by itself). A
repeat of a GitHub delivery, or of a Vercel event with the same `id`, that is done or still pending answers
`200 duplicate`; a Dokploy notification has no id, so each one is new.

Grafana is the one sender that waits for Plane: an alert is answered `502` when Plane fails, so Grafana retries; every
write carries an `external_id`, so a retry duplicates nothing. The other events are retried from the inbox (see
[State](#state)). One that still fails stays `failed` and logs `job.dropped`: Vercel and Dokploy do not send it again,
`scripts/inbox.ts failed` lists it and `retry` runs it at the next start. The incident of a deploy, a build or a
backup, "Resolved" included, is a job of its own (`incident`), so it never holds its deploy back. A "Resolved" that no
retry would help (the incident project missing, a 4xx) is not failed: it is one `warn` line per cause.

## Running the hub

The image has no config in it: the tenants file is **mounted** at `PLANE_HOOKS_CONFIG` (default
`/config/tenants.json`, a directory you create on the host), and `/data` is a named volume for the SQLite file.

```bash
mkdir config && $EDITOR config/tenants.json    # the minimal file from "tenants.json" below

docker run -d --name plane-hooks --restart unless-stopped \
  -p 8080:8080 \
  -v plane-hooks-data:/data \
  -v "$PWD/config:/config:ro" \
  -e PLANE_HOOKS_PLANE_URL=https://plane.example.com \
  -e PLANE_HOOKS_PUBLIC_URL=https://hooks.example.com \
  -e PLANE_HOOKS_ACME_PLANE_SECRET='<client secret of the Plane App>' \
  ghcr.io/alxwlw/plane-hooks:0.1
```

Adapt the command to your host: another host port is `-p 8091:8080` (the container still listens on 8080), and
a Plane host that the container cannot resolve needs `--add-host plane.example.com:<ip>`. `tenants.json` is read
only at start: any change to it, like a change of env, needs `docker rm -f plane-hooks` and the command again.
Put a TLS reverse proxy in front of port 8080 for `https://hooks.example.com`. Env that is added later (GitHub App
keys, input secrets) goes to the same command: `docker rm -f plane-hooks`, then run it again; the volume keeps the
state. The same as a compose service:

```yaml
services:
  plane-hooks:
    image: ghcr.io/alxwlw/plane-hooks:0.1
    container_name: plane-hooks
    restart: unless-stopped
    ports: ['8080:8080']
    volumes:
      - plane-hooks-data:/data
      - ./config:/config:ro
    environment:
      PLANE_HOOKS_PLANE_URL: https://plane.example.com
      PLANE_HOOKS_PUBLIC_URL: https://hooks.example.com
      PLANE_HOOKS_ACME_PLANE_SECRET: ${PLANE_HOOKS_ACME_PLANE_SECRET}
volumes:
  plane-hooks-data:
```

`container_name` keeps `docker logs plane-hooks` and `docker rm -f plane-hooks` the same for both ways. With
compose, a change of `tenants.json` needs `docker compose restart plane-hooks`; a change of env needs
`docker compose up -d --force-recreate plane-hooks`.

A stop (`SIGTERM` or `SIGINT`: a new image, a restart) refuses new connections, waits up to 8 s for the requests
in flight and the queued deliveries, then closes the database and logs `stopped` with `"drained":true`; a queued
delivery that did not fit stays in the inbox for the next start, and the line is a `warn` with `"drained":false`.
A step of the stop that fails logs `stop.failed`, the other steps still run and the exit code is 1. Do not set
`stop_grace_period` (or `docker stop -t`) below 10 s, the Docker default: the container could be killed before
the database is closed.

All variables are in [Environment](#environment). Any error in the file or the env stops the
start with one message that names every JSON path and variable at fault (never a value). A tenants file that lists no
tenant stops it too.

## Setting up a tenant

### Plane App

Register one app per Plane instance and install it in each workspace
([Plane docs: create an OAuth application](https://developers.plane.so/dev-tools/build-plane-app/create-oauth-application)).
On Plane Cloud the form opens directly at `https://app.plane.so/<workspace-slug>/settings/integrations/create/`
(`https://app.plane.so/example-ws/settings/integrations/create/` for the example workspace), titled "Build your own app".
On the Commercial Edition v4.1.0 it opens directly at `https://plane.example.com/<workspace-slug>/settings/integrations/create/`
too, and the same way through the sidebar: in Plane open **Workspace settings** and click **Integrations** in the
settings sidebar, then **Apps**, then the **Build your own** link. On Plane 2.6.5 the direct URL
`https://plane.example.com/example-ws/settings/integrations/` answered 404 when typed into the address bar; the sidebar
worked.
The page exists in Plane Cloud and the Commercial Edition only (see [Compatibility](#compatibility)); a workspace
admin sees it (per Plane docs). The form asks for these fields, in this order (`*` is required on Plane Cloud and on
the Commercial Edition v4.1.0):

| Field                              | Value                                                                                                                                                                                                            |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload Logo                        | optional                                                                                                                                                                                                         |
| App Name \*                        | anything, for example `plane-hooks-acme`                                                                                                                                                                         |
| App slug \*                        | for example `plane-hooks-acme`                                                                                                                                                                                   |
| App Maker \*                       | the person or organization creating the app, for example `acme`                                                                                                                                                  |
| Short Description \*               | for example `Moves work items by pull requests and deploys`                                                                                                                                                      |
| Long Description \*                | a rich-text paragraph, for example the first paragraph of this README                                                                                                                                            |
| Website                            | optional                                                                                                                                                                                                         |
| Connection Type                    | choose **Workspace-Level Connection** (the form of Plane Cloud and of the Commercial Edition v4.1.0 starts on User-Level Connection): the app is installed once per workspace and acts as a bot, not as a person |
| Enable App Mentions                | off                                                                                                                                                                                                              |
| Setup URL                          | `https://hooks.example.com/plane/setup?tenant=<id>`                                                                                                                                                              |
| Webhook URL                        | `https://hooks.example.com/plane/webhook`                                                                                                                                                                        |
| Webhook Secret                     | optional, the form issues none; the hub reads no Plane webhook, so any value does (`openssl rand -hex 32`)                                                                                                       |
| Redirect URIs (space separated) \* | `https://hooks.example.com/plane/oauth/callback`                                                                                                                                                                 |
| Scopes (**Scopes & Permissions**)  | the grid below                                                                                                                                                                                                   |

The collapsed sections (Categorisation, Supported Plans, Compliance & Support, Additional resources) are all
optional: leave them as they are (Supported Plans: leave empty, which allows all plans).

The scopes are a grid with a Read and a Write column, not machine names: tick, per row, the cells below. All six
rows are in the grid's **Projects** section. Each name the hub requests (`PLANE_HOOKS_SCOPES` in `src/plane.ts`) is one cell:

| Row in the grid    | Read | Write | Scope names                                             |
| ------------------ | ---- | ----- | ------------------------------------------------------- |
| Projects           | yes  | no    | `projects:read`                                         |
| Project States     | yes  | no    | `projects.states:read`                                  |
| Project Labels     | yes  | yes   | `projects.labels:read`, `projects.labels:write`         |
| Work Items         | yes  | yes   | `projects.work_items:read`, `projects.work_items:write` |
| Work Item Comments | yes  | yes   | `projects.work_items.comments:read`, `…comments:write`  |
| Work Item Links    | yes  | yes   | `projects.work_items.links:read`, `…links:write`        |

No releases scope is requested: Plane exposes none to Apps (see [Releases](#behaviour) for what that costs).

Save the **Client ID** and the **Client Secret** from the "App created" dialog at once: the Secret is shown only
there. A tenant with a [weekly report](#weekly-report) needs more cells, for a second token of its own. **Only with
`weeklyReport`** (its other scopes, four read ones, are among those of the first table):

| Section of the grid | Row in the grid      | Read | Write | Scope names                           |
| ------------------- | -------------------- | ---- | ----- | ------------------------------------- |
| Projects            | Work Item Activities | yes  | no    | `projects.work_items.activities:read` |
| Wiki                | Wiki Pages           | yes  | yes   | `wiki.pages:read`, `wiki.pages:write` |
| Workspaces          | Workspace Members    | yes  | no    | `workspaces.members:read`             |

Put the Client ID in `tenants.json` (`plane.clientId`) and the Secret in `PLANE_HOOKS_<ID>_PLANE_SECRET`
before you open the setup URL (checklist steps 2 to 4). Opening the setup URL (as a workspace admin) ends on the
callback page, which prints `app_installation_id=<uuid>`: put it in `tenants.json`. The bot sees the whole
workspace.

`PLANE_HOOKS_PLANE_URL` is used two ways: the hub calls the Plane API at it, and `/plane/setup` redirects the
installer's browser to `<PLANE_HOOKS_PLANE_URL>/auth/o/authorize-app/` for consent. So it must be reachable from
the container **and** from the browser of the person who installs (an address that resolves only inside a Docker
network, or only in the browser, breaks one of the two). On Plane Cloud it is `https://api.plane.so`.

### GitHub App

A private GitHub App can only be installed on the account that owns it, so a tenant has one App per
organisation or user account. Open `https://hooks.example.com/github/setup?tenant=acme&owner=acme&kind=org`
(`kind=user` for a personal account) and press the button: GitHub creates the App from the manifest
(permissions `contents: read`, `pull_requests: read`, `deployments: write`, `metadata: read`, `checks: read`; events
`pull_request`, `deployment_status`, `check_run`; webhook `https://hooks.example.com/hooks/github`). An App
created before `checks: read` and `check_run` were added gets them by hand: App settings, Permissions & events
(Checks: Read-only, event Check run), then accept the new permissions on the installation. The callback page shows,
once, the entry for `tenants.json` and the two env values (`PLANE_HOOKS_GH_<APP>_PRIVATE_KEY`,
`PLANE_HOOKS_GH_<APP>_WEBHOOK_SECRET`). Restart the service, then install the App on the repositories with the
link on that page. The hub never writes Deployments to public repositories.

Before you press the button:

- Be logged in to GitHub, in the same browser, as an owner of the account. GitHub may ask to confirm **sudo** or
  2FA (for example a number match in GitHub Mobile) before it creates the App.
- The App is always named `plane-hooks-<name>`, where `<name>` is the `owner` in lower case with every character
  outside `a-z0-9` removed (`acme-corp` gives `plane-hooks-acmecorp`; at most 16 characters, and a leading `g`
  when it would start with a digit). There is no parameter to change it. GitHub App names are unique across
  GitHub: when the name is taken, edit the name field on GitHub's manifest page before you create the App. The
  name on GitHub is only a label: the `name` in the generated `tenants.json` entry (`acme`) and the env variable
  names (`PLANE_HOOKS_GH_ACME_*`) come from the `owner`, not from the App name you chose.
- The callback page is shown **once**: GitHub does not give the key again. Copy the entry and both env values
  right away (the private key is one long line). If the page is lost, the way out is to delete the App in GitHub
  (**Settings → Developer settings → GitHub Apps**) and open `/github/setup` again, which creates another App; or
  generate a new private key and set a new webhook secret in the existing App's settings.

### Vercel

An account webhook to `https://hooks.example.com/hooks/<tenant>/vercel` with the events `deployment.succeeded`,
`deployment.error`, `deployment.promoted` and `deployment.rollback`; its secret goes to
`PLANE_HOOKS_<ID>_VERCEL_SECRET`. Vercel's own GitHub Deployments carry the production deploys; the webhook adds
previews, promotes, rollbacks, failed builds and the deploy marks. `deployment.promoted` marks production when the
traffic moves, also when GitHub has no `vercel[bot]` record of the commit: without that event a successful production
deploy is not marked. `deployment.succeeded` marks staging, `deployment.error` a failed production or staging deploy.
While the tenant's Vercel input is on, a deployment created by `vercel[bot]` gets no mark through GitHub and a failed
one opens no second incident there. `deployment.created` is accepted and ignored. A `deployment.rollback` that names a
commit marks production; one without a commit, as Vercel documents it, is only logged (`vercel.rollback.unresolved`,
see Rollback below) and not marked.

### Grafana

Grafana reads contact points from the `alerting/` directory of its provisioning directory
(`/etc/grafana/provisioning/alerting/` in the official image), at startup. Put the file there:

```yaml
apiVersion: 1
contactPoints:
  - orgId: 1
    name: plane-hooks
    receivers:
      - uid: plane-hooks
        type: webhook
        settings:
          url: https://hooks.example.com/hooks/acme/grafana
          httpMethod: POST
          authorization_scheme: Bearer
          authorization_credentials: $PLANE_HOOKS_ACME_GRAFANA_TOKEN
        disableResolveMessage: false
```

Two traps of Grafana's env substitution in provisioning files:

- Keep `url` a literal. A `webhook.url` taken from an env variable that is empty at provisioning time makes the
  whole contact point fail validation.
- Grafana re-parses a substituted value as YAML, so a token made only of digits turns into an integer. The
  mandatory `ph_` prefix keeps the token a string (`ph_$(openssl rand -hex 24)`).

`disableResolveMessage: false` is required for "Resolved": with `true` Grafana never sends the resolution.

Grafana reads the file as its own user (uid 472 in the official image), not as the file's owner. The file holds no
secret (the token comes from the environment), so keep it `0644` and its directories `0755`: a file Grafana cannot
read is not loaded, and the contact point does not appear in the UI.

### Dokploy

A «Custom» notification to `https://hooks.example.com/hooks/<tenant>/dokploy` with the header
`Authorization: Bearer <secret>` (the secret also in `PLANE_HOOKS_<ID>_DOKPLOY_SECRET`) and the events build
success, build error and database/volume backup. A successful build of an app listed in `dokploy.apps` becomes a
GitHub Deployment (and its success status) of the app's repository and environment, which then takes the common
deploy path. Dokploy's notification carries no commit, so the deployed sha is the head of the app's `branch` at
the time of the notification, and the Deployment's description says so. No Dokploy API key is ever needed. The mark
of a successful build is the mark of that Deployment. A failed build of a listed app is marked in its environment; a
build of an app outside the list only opens or resolves its incident.

### Check runs

A deploy service that reports a production build only as a check run (for example Cloudflare Workers Builds) is
described by a `checks.runs` rule. A check run of that App, with that name, on the rule's branch of the
rule's repository counts when it is completed (`completed`, or `created` already completed, as Workers Builds
creates it) with the conclusion `success`, `failure` or `timed_out`; one check run makes one Deployment, however
many deliveries GitHub sends for it. It becomes a GitHub Deployment (the sha is the check run's commit, the log
link is its `details_url`): `success` gets a `success` status and takes the common deploy path; `failure` and
`timed_out` get a `failure` status, which opens the deploy incident `deploy:<owner>/<repo>:<environment>` when the
environment is listed in the repository's `delivery.repos` rule, and the next successful run resolves it (see
[Incidents](#incidents)). Every other check run (`cancelled`, `skipped`, `neutral`, a preview branch, another App or
name) is answered `200 ignored`, without a queue entry or a log line. The App needs the `checks: read` permission and the `check_run` event (see
[GitHub App](#github-app)). A public repository is never written to.

## `tenants.json`

The file is read from `PLANE_HOOKS_CONFIG` (default `/config/tenants.json`; mount it, see
[Running the hub](#running-the-hub)). The tenant id and an App `name` match `^[a-z][a-z0-9]{0,15}$`; the file and
env errors name JSON paths and variables, never values, all in one message at startup.

The **minimal** file, enough to start the hub (`id`, `workspace` and `plane` are the only required keys;
`clientId` and `appInstallationId` are non-empty strings and nothing checks their shape). The `clientId` must be
the real one before you run `/plane/setup`; `appInstallationId` may stay `"placeholder"` until that run prints it:

```json
{
	"tenants": [
		{
			"id": "acme",
			"workspace": "example-ws",
			"plane": { "clientId": "example-client-id", "appInstallationId": "placeholder" }
		}
	]
}
```

Optional keys: `github` (without it no GitHub App is served), `delivery` (no status rules, no deploys),
`incidents` (no incidents; required when the Grafana token is set), `dokploy`, `checks`, `silenceHours`, `locale` and
`weeklyReport` (no [weekly report](#weekly-report)). The [example tenants file](https://github.com/alxwlw/plane-bridge/blob/main/apps/plane-hooks/tenants.example.json)
is in the repository. The file is read only at start: every change needs a restart.

`locale` is `en` (the default) or `ru`. Every text the hub writes (Plane comments, incidents and the setup pages) is in the tenant's language; logs, startup errors and the operator scripts are English, except the titles in the `annotation: "incident"` lines and in the marks of failed deploys and builds, which follow the tenant's language. A request whose tenant is unknown is answered in English. A change takes effect after a restart.

This one is a fuller tenant:

```json
{
	"tenants": [
		{
			"id": "acme",
			"workspace": "example-ws",
			"plane": { "clientId": "example-client-id", "appInstallationId": "<uuid>" },
			"github": [{ "name": "acme", "appId": 1000001, "owner": "acme" }],
			"incidents": {
				"project": "INC",
				"priority": { "warning": { "prod": "medium" } },
				"labels": ["team-acme"]
			},
			"delivery": {
				"states": { "review": "In Review", "done": "Done" },
				"hold": ["Blocked"],
				"repos": [
					{
						"repo": "acme/api",
						"environments": [
							{ "name": "staging", "state": "On staging" },
							{ "name": "production", "state": "Done", "release": true }
						]
					},
					{ "repo": "acme/*", "environments": [] }
				],
				"projects": { "QA": { "Done": "Ready for retest" } }
			},
			"dokploy": {
				"apps": [
					{ "name": "api", "repo": "acme/api", "branch": "main", "environment": "production" }
				]
			},
			"checks": {
				"runs": [
					{
						"app": "cloudflare-workers-and-pages",
						"name": "Workers Builds: api",
						"repo": "acme/api",
						"branch": "main",
						"environment": "production"
					}
				]
			},
			"silenceHours": { "vercel": 72, "github": 24 }
		}
	]
}
```

- **`github`** — the tenant's Apps; a repository is served by the App whose `owner` owns it (case-insensitive).
- **`delivery.repos`** — `owner/name` or `owner/*`; the first match wins. A repository without a rule gets PR
  links but no status changes. Its **chain of positions** is `states.review`, then each environment's `state` in
  order; with no environments it is `review` → `done` (the merge is the end of the road). Environments not listed
  change nothing. `release: true` asks for a Plane release of every deploy there; Plane does not let an App create one (see [Releases](#behaviour)).
- **Position of a work item.** For each PR it belongs to: draft (no move at all), review, the furthest environment
  that stands on a commit containing the PR's merge commit, or the end of the road. The work item goes to the
  position of its least advanced PR, and only forward: by state group (backlog, unstarted, started, completed),
  then by the state's order within the project. A work item in `hold`, completed or cancelled is never moved.
  An environment stands on the commit of the last deploy the hub handled there or the last successful one on
  GitHub, whichever is later. So a deploy the hub has handled keeps counting when GitHub later marks the same
  deployment failed or inactive, until the next deploy of that environment.
- **`delivery.projects`** — per project identifier, the name a target state has there; `null` — that state is
  never set in that project (the position falls back to the previous step). A state missing from a project or a
  project Plane does not know logs one `warn` line and the rest works.
- **`incidents.project`** — the identifier of the incident project (required for the Grafana input); the status
  rules never touch it, and `delivery` never moves its work items either. So the incident project must differ from
  the projects whose work items the PRs should move: a workspace with a single project (Plane Cloud creates one by
  default) needs a second project for incidents. A tenant without `incidents` gets no incidents.
  **`incidents.labels`** — label names put on every new incident work item of the tenant, after `alert` or
  `deploy-failed`; a label the project does not have is created, and a name listed twice counts once. A repeated
  firing leaves the labels of the work item as they are. When a label cannot be read or created, no work item is
  created: the incident fails like any other Plane error.
  **`incidents.priority`** — severity (or `*`) → environment (or `*`) → `urgent`/`high`/`medium`, merged cell by cell over the default:

  | `severity`       | `env` other than `staging` | `env` = `staging` |
  | ---------------- | -------------------------- | ----------------- |
  | `critical`       | urgent                     | high              |
  | `warning`        | high                       | medium            |
  | missing or other | urgent                     | high              |

  The `severity` label is compared after trim and lower-casing; a missing or empty `env` label counts as `prod`.
  Failed GitHub deploys get `urgent` on a release environment, else `high`; Vercel `high` (production) or
  `medium`; failed Dokploy builds and backups `high`.

- **`dokploy.apps`** — the Dokploy application name (`applicationName` of the notification), the repository,
  the branch Dokploy builds and the environment name of the GitHub Deployment.
- **`checks.runs`** — a check run that stands for a deploy (Cloudflare Workers Builds): the GitHub App slug and the
  check name, the repository, the branch whose runs are production deploys, and the environment name of the GitHub
  Deployment the hub writes. See [Check runs](#check-runs).
- **`silenceHours`** — per input (`grafana`, `vercel`, `dokploy`, and `github` for the deliveries of all the
  tenant's Apps), how long it may stay silent (1..720 h). `github` catches an App webhook switched off in GitHub,
  which neither fails a delivery nor breaks `GET /app`.
- **`weeklyReport`** — the [weekly report](#weekly-report) of the tenant; see there for its four fields.

## Environment

| Variable                              | Required | Meaning                                                                                 |
| ------------------------------------- | -------- | --------------------------------------------------------------------------------------- |
| `PLANE_HOOKS_PLANE_URL`               | yes      | Plane base URL, e.g. `https://plane.example.com`; on Plane Cloud `https://api.plane.so` |
| `PLANE_HOOKS_PUBLIC_URL`              | yes      | Public URL of this service, e.g. `https://hooks.example.com`                            |
| `PLANE_HOOKS_CONFIG`                  | no       | Tenants file, default `/config/tenants.json`                                            |
| `PLANE_HOOKS_DB`                      | no       | SQLite file, default `/data/plane-hooks.sqlite`                                         |
| `PORT`                                | no       | Listen port, default `8080`                                                             |
| `PLANE_HOOKS_<ID>_PLANE_SECRET`       | yes      | Per tenant: client secret of the Plane App                                              |
| `PLANE_HOOKS_<ID>_GRAFANA_TOKEN`      | no       | Per tenant: `ph_` + 48 lowercase hex; unset — the input is off                          |
| `PLANE_HOOKS_<ID>_VERCEL_SECRET`      | no       | Per tenant: Vercel webhook secret; unset — off                                          |
| `PLANE_HOOKS_<ID>_DOKPLOY_SECRET`     | no       | Per tenant: the Bearer secret of the Dokploy notification; unset — off                  |
| `PLANE_HOOKS_GH_<APP>_PRIVATE_KEY`    | yes      | Per App: its private key, PEM in base64 on one line                                     |
| `PLANE_HOOKS_GH_<APP>_WEBHOOK_SECRET` | yes      | Per App: its webhook secret                                                             |

`<ID>` is the tenant id and `<APP>` the App `name` in upper case. An optional secret set but blank is a startup
error: unset it to turn the input off. The `listening` line at startup lists each tenant with its inputs and Apps. It does not show `delivery` or `incidents`: their rules are loaded
silently, and a wrong state name appears only as a later `warning` line:
`{"event":"listening","port":8080,"tenants":[{"id":"acme","inputs":["github","grafana","vercel","dokploy"],"apps":["acme"]}]}`.

## Behaviour

- **Status comments.** Every move writes a comment naming its cause (the PR or the deploy); a repeated event adds
  nothing (`external_id` per work item, state and cause).
- **"Deployed".** One per work item, repository, environment and sha, with the PRs of that work item in the
  deploy. The commits of a deploy are counted from the previous deploy the hub handled for that repository and
  environment (the cursor), so a lost event is caught up by the next one; the first deploy asks GitHub for the
  one before. A deploy whose status time is older than the cursor's (a late redelivery) is ignored.
- **Rollback.** A deploy of a commit behind the previous one writes "Rolled back" on the work items of the PRs that
  left the environment; their status does not go back. A PR that left an environment does not count as deployed
  there until a later deploy brings it back, also when it was taken out by a Vercel promote of an older deploy. A
  Vercel instant rollback carries no commit in Vercel's
  documented payload (only `fromDeploymentId` / `toDeploymentId`; not captured live) and the hub holds no Vercel API
  key to resolve it, so it logs one `vercel.rollback.unresolved` warn line (tenant, project, target deployment id)
  and changes nothing in Plane: the work items get "Rolled back" only with the next deploy.
- **Promote.** A Vercel promote is the production deploy of its sha through the common deploy path, in the
  environment where `vercel[bot]` recorded that sha (`Production` or `Production – <project>`). With no such record
  nothing changes in Plane: a `vercel.switch` warn line with `action: "no_deploy"`, and the mark is still written.
- **Releases.** A deploy of a `release: true` environment creates one Plane release per `repository@sha` (named
  `<date> · <sha7>`, plus the title of the PR whose merge commit was deployed) with the commits and work items in
  its changelog. Plane exposes no releases scope to Apps, and an App's bot token is refused (403, seen on a Commercial
  instance with all ten scopes granted). So today `release: true` creates nothing: the release call fails, the hub logs one
  `warn` line (`event: "release"`, with the error) on every deploy of that environment, and the deploy is still
  delivered. The setting is kept so that releases start working once Plane lets an App write them.
- **Previews.** One comment per work item and Vercel project; a new link rewrites it, the same link changes
  nothing. The work items are those of the branch's open PRs, else of the branch name.
- **Limitation.** Environments are matched by commit ancestry (`compare`): promote branches between environments
  with a merge commit, not a squash, or the next environment sees new commits instead of the ones already there.

### Incidents

Each incident has a key: for Grafana the alert fingerprint; for a failed GitHub deploy
`deploy:<owner>/<repo>:<environment>`; for Vercel `deploy:<project id>:<target>:<branch>`; for Dokploy
`dokploy:<application>:build` and `dokploy:<application>[/<database or volume>]:backup`.

- The first firing signal of a key creates a work item in the incident project.
- A repeated firing signal adds a comment.
- If the work item is closed, it is reopened to the project's default state.
- If it is archived, it is unarchived first, then reopened.
- A resolution adds the comment "Resolved". It never closes the work item and never unarchives it: closing
  stays a human decision.
- A repeated delivery of the same event is a no-op (deduplicated by `external_id`).

## Weekly report

With the `weeklyReport` key of a tenant the hub files one locked wiki page per finished week, by the bot, in one
collection. The calls to Plane it is made of were checked on the Commercial Edition v4.2.1, not a whole report built by
the service, and nothing on Plane Cloud; the links of a page are built from `PLANE_HOOKS_PLANE_URL`, which on Plane
Cloud is the API host and not the web address.

A week is Monday 00:00 to the next Monday 00:00 in the tenant's time zone. The page is in the tenant's `locale`:

- a table per project: closed, cancelled, created, in progress at the end of the week;
- the closed work items, each with who closed it. Those of the incident project (`incidents.project`) are counted in
  the table and not listed here;
- the work items in progress at the end of the week, marked when no person has moved them for 14 days or more;
- a section per person who did something in the week (closed, cancelled, changed a state, commented, created), or who
  is assigned a work item, in progress or not started (the backlog does not count), that has not moved for 14 days;
- one line per service with its numbers.

The state of a work item is taken from its history, so one reopened after the week is still closed on its page.
Archived work items are included. **Not on the page:** deleted work items, archived projects and projects the bot does
not see; edits of names, labels, links and relations are not counted. A page is never edited: it shows titles, names
and assignees as of the time of its build.

**By hand, through a token, services.** An action of a member who is not a bot is that person's: listed by item when
Plane records no token or app for it (`created_via` is empty), and counted on a line "through a token" otherwise,
which is what an agent working with the person's token looks like. An action Plane names nobody for is under `?`.
Members that are bots, built-in automations among them, are services. So is `Plane` itself: a change of state recorded
without the old state, as the auto-close of a project is, whoever Plane names for it. Plane began to record
`created_via` in November 2026 and did not fill it in for older records. A week in which the hub's bot has an action
without the mark, or in which people acted and no action carries it, is not split: everything a person did is counted
as their own, and the page says so.

### Who sees it

Everyone who has the collection: nothing else keeps a page private. Before it creates a page the hub checks that the
collection is private, that Plane lists its owner among its members (else the list is not whole) and that every member
is listed in `readers` or is the bot; if not, there is no page and `report.failed` says why. It cannot take anything
back: **a member added to the collection later sees the older pages too**, and the hub only stops filing new ones. The
page lists work items of every project the bot sees, also of projects a reader of the collection may not be a member
of.

### The key

```json
"weeklyReport": {
	"collection": "00000000-0000-4000-8000-000000000003",
	"readers": ["00000000-0000-4000-8000-000000000004"],
	"from": "2027-01-04",
	"timeZone": "Europe/Kyiv"
}
```

- **`collection`** — the id of a private wiki collection. The hub neither creates it nor changes its access. Plane sets
  the access when a collection is created, for good.
- **`readers`** — the ids of the workspace members who may see the pages, at least one. The owner of the collection has
  to be among them.
- **`from`** — the Monday of the first week the hub files by itself.
- **`timeZone`** — an IANA name, `UTC` by default.
- Plane's API lists both kinds of id: `GET /api/v1/workspaces/<slug>/collections/` and `…/members/`.

### Turning it on

1. Run a release that has `weeklyReport` ([CHANGELOG.md](CHANGELOG.md) names it). The `:0.1` tag does not reach it, so
   change the tag of the image. An earlier release does not start with the key in `tenants.json`, for any tenant.
2. In the Plane App form tick the cells of the second table of [Plane App](#plane-app) and save.
3. In Plane create a private collection, and add the app's bot to it as a member who can edit.
4. Add `weeklyReport` with `from` set to the coming Monday, so that no page is filed before you have looked, and
   restart. `--dry-run` needs the key, which is why the key comes first.
5. Build last week without writing anything and compare it with Plane:
   `docker exec <container> bun scripts/weekly-report.ts --tenant acme --week <its Monday> --dry-run`. It does not
   check the collection: the first filing does.

The report has a token of its own, so a missing scope stops only the report and the rest of the hub works as before.
[plane-discord](../plane-discord/README.md#turning-it-on-in-a-running-installation), another app of this repository,
needed no new consent for newly ticked scopes on the Commercial Edition v4.2.1; it was not checked for this one. The
sign that the token is refused is `report.failed` with `"reason":"token"` and a 4xx `status` (a `status` of `0` or 5xx
is an outage): check that the ticks are saved and the client secret is right. `/plane/setup?tenant=<id>` asks consent
for the scopes of the first table only, not for those of the second.

### When it is built

The hub looks at start and every 15 minutes. The page of the last finished week is due from Monday 06:00 of the
tenant's zone, unless that week is before `from`; a hub that was down on Monday files it when it is back. It asks Plane
for the page before it builds, so a restart makes no second one. An archived page counts: it does not come back, and no
second one is made. A page that is deleted, renamed or moved out of the collection is filed again at the next start,
while its week is the last finished one. It is found by its title, which is in the tenant's language: change `locale`
after a week was filed and the next restart files a second page of that week. A missed older week needs the command.

A build reads the history and the comments of every work item touched since the week began (so an older week costs
more), of those in progress and of the assigned ones not started, at up to 300 requests per minute, and can take several
minutes. A read that fails on a dropped connection, a 5xx or a 429 is repeated after 1, 5 and 30 s; a read that stays
failed stops the whole build (there is no partial page), and the next look tries again.

### By hand

`docker exec <container> bun scripts/weekly-report.ts --tenant <id> --week <Monday YYYY-MM-DD> [--dry-run]` builds any
finished week, one before `from` too; a week is finished from Monday 00:00 of the next one, the 06:00 does not apply.
The command prints `created <address of the page>`, or `exists <address>` when a page of the week that is not archived
is there. **To build a week again, archive its page and run the command.** `--dry-run` prints the HTML and the numbers
(`closed`, `cancelled`, `created`, `started`, `items`), titles and names included, and writes nothing. It exits 0, 1
when no page could be made (`failed:` and the reason, as in the log) and 2 on bad usage or a week that is not over.

## State

One SQLite file (`PLANE_HOOKS_DB`, `/data` on a named volume — the image hands `/data` to the `bun` user):

- **Inbox.** Every accepted GitHub, Vercel and Dokploy event is saved before the answer (as the normalised event, not
  the raw body) and marked done afterwards, when its payload is dropped. After a restart the unfinished ones run again.
  One that still fails after the retries (1 s, 5 s, 30 s for a 5xx, 429 or a dropped connection) stays `failed` and
  logs `job.dropped`. A GitHub delivery, a check run and a Vercel event are saved under their own key. Done ones are
  kept 14 days, so a GitHub redelivery or a Vercel repeat of one is recognised; a Redeliver of a failed one runs it
  again. The incident of a deploy is a job of its own: when only that job failed, the delivery is done, so a Redeliver
  or a Vercel repeat of it answers `200 duplicate`, and only `scripts/inbox.ts retry` runs the incident again.
- **Deploy cursor** — per tenant, repository and environment: the last handled sha and the time of its deploy.
- **Journal** of status transitions (work item, from, to, cause, time), kept 180 days.

Losing the file costs the cursor (the next deploy asks GitHub for the previous one), the journal and unfinished
deliveries; nothing in Plane or GitHub is lost. The cursor is also the only record of a Vercel promote, so after a
loss a PR that was promoted away counts as deployed again until the next deploy of that environment.

```bash
docker exec <container> bun scripts/inbox.ts failed        # failed deliveries: id, tenant, kind, time, error
docker exec <container> bun scripts/inbox.ts retry <id>    # pending again; runs at the next start
docker exec <container> bun scripts/journal.ts --since 7d [--tenant acme]
docker exec <container> bun scripts/weekly-report.ts --tenant acme --week 2027-01-04
```

## Watchdog

Every 15 minutes (the first check 15 minutes after the start, so a quiet log right after a restart proves nothing;
use `/healthz` and the `listening` line to see that the hub is up), log lines with `level: "error"` only when a state changes (and a recovery line after):

- `plane.auth_failed` / `plane.auth_ok` — the bot cannot list the workspace's projects (401/403, or Plane refused
  the token request). Plane being down is `watchdog.failed` and changes nothing.
- `github.app_unreachable` / `github.app_ok` — `GET /app` fails, whatever the cause: the App was deleted, its key
  revoked, or GitHub cannot be reached (transport errors included).
- `github.deliveries_failed` (with `failed`, the count) / `github.deliveries_ok` — GitHub recorded failed
  deliveries to the hub since the last check.
- `input.silent` / `input.alive` — an input listed in `silenceHours` got nothing for longer than that, counted
  from the last accepted delivery or from the start, whichever is later.

A tenant with a [weekly report](#weekly-report) also has `report.created` (tenant, `week`, `items` read, `pageId`),
`report.failed` (`level: "error"`, tenant, `week` and the cause: `reason` `collection_missing`, `collection_open`,
`collection_members` or `collection_readers`; `reason: "token"` with its `status`; the `status` of a failed Plane call; or the name of another
error) and `report.recovered` after the next success. `report.failed` is written once per cause per week, and again
after a restart.

Logs are one JSON line per event on stdout (`{ts, event, tenant?, …}`). Grafana annotation layers read the lines with
an `annotation` field; each carries `title`, `env` and `source`.

- `annotation: "deploy"` — the `deploy.marked` line only: one for every finished rollout to an environment, successful
  or failed, none for a preview or a Vercel rollback without a commit. A successful deploy is marked after its work: one
  whose job ends `failed` has no mark until the job is run again. The line has `sha` when the event names a
  commit, which a failed Dokploy build never does. GitHub deploys, failed ones too, are marked only in the environments
  of the repository's `delivery.repos` rule, and a successful one not when it is older than the last one of its
  environment or no App covers the repository. A deploy Vercel made is marked by the Vercel input when the tenant has
  one, else through its GitHub deployment.
- `annotation: "incident"` — the `alert.*` line of a Grafana alert whose firing or "Resolved" was written to an
  incident; a repeated delivery that wrote nothing is no mark. It has no `sha`.

Secrets, tokens, request bodies, work item names, PR titles and comment texts never reach the log.

## Upgrading from the API-key version

This version is not compatible with the single-project, API-key one:

- it needs the Plane App and `tenants.json`; `PLANE_HOOKS_WORKSPACE`, `PLANE_HOOKS_PROJECT_ID`,
  `PLANE_HOOKS_PLANE_API_KEY` and the unprefixed input secrets are gone;
- the input paths changed to `/hooks/<tenant>/grafana|vercel|dokploy`;
- `/hooks/deploy` (the CI deploy report) is removed: GitHub `deployment_status` replaces it. Do not run both for
  one repository — their failed-deploy incidents have different keys;
- the previous image keeps working by its digest; deploy the new one beside it and switch the senders one by one.

## Image

Releases are published as `:<version>` (for example `:0.1.0`), `:0.1` and `:latest`, each for `linux/amd64` and
`linux/arm64`; the notes are in [CHANGELOG.md](CHANGELOG.md) and on the GitHub Release `plane-hooks-v<version>`. Use
`:0.1`: it takes patch releases only, because a breaking configuration change raises the minor version and its
changelog entry says how to upgrade. Pin `:0.1.0` (or its digest) to stay on one release. `:latest` follows every
release, breaking ones included: do not use it for unattended updates.

`ghcr.io/alxwlw/plane-hooks` for `linux/amd64` and `linux/arm64`, built from the repository root through
`.github/workflows/image.yml`: releases by `.github/workflows/release.yml`, and development builds (the tags `main`
and `<commit sha>`, not releases) by `.github/workflows/plane-hooks-image.yml` on every push to `main` that touches
this app or a package it ships. Each platform is smoke-tested on its own runner by `.github/smoke/plane-hooks.sh`
before publishing: `tenants.example.json` in `/config`, a fresh RSA key, the `listening` line with the tenant,
`/healthz`, the SQLite file in `/data`. Pull requests build both platforms and run the smoke test without publishing.
The image runs as `bun`; `wget` (busybox) serves container healthchecks:
`wget -q --spider http://localhost:8080/healthz`.

```bash
docker build -f apps/plane-hooks/Dockerfile -t plane-hooks:local .
.github/smoke/plane-hooks.sh plane-hooks:local
```

## Development

```bash
pnpm install
pnpm exec moon run plane-hooks:test
```

Scripts that talk to live systems need real credentials, so they are run by hand:

- **`scripts/probe-plane.ts`** checks the Plane calls the hub relies on as the Plane App bot: it creates and
  deletes throwaway work items, a label and a release in a project. The release check is skipped, with the reason
  printed, when Plane answers 402 or 403 to creating a release (an App bot token gets 403). Env: `PLANE_HOOKS_PLANE_URL`,
  `PLANE_HOOKS_WORKSPACE`, `PLANE_HOOKS_PROJECT_ID` (the project UUID), and the app's
  `PLANE_HOOKS_PROBE_CLIENT_ID`, `PLANE_HOOKS_PROBE_CLIENT_SECRET`, `PLANE_HOOKS_PROBE_INSTALLATION_ID`:

  ```bash
  PLANE_HOOKS_PLANE_URL=https://plane.example.com PLANE_HOOKS_WORKSPACE=example-ws \
    PLANE_HOOKS_PROJECT_ID=<uuid> PLANE_HOOKS_PROBE_CLIENT_ID=… PLANE_HOOKS_PROBE_CLIENT_SECRET=… \
    PLANE_HOOKS_PROBE_INSTALLATION_ID=<uuid> bun scripts/probe-plane.ts
  ```

- **`scripts/probe-report.ts`** checks the Plane calls of the weekly report on a temporary Plane App and a private
  collection made for it, with a second app whose bot is not in the collection; it removes the pages it made. Run it
  without env to see the variables it needs.
- **`scripts/probe-app.ts`** probes the Plane App token and release scopes and the GitHub App calls (token,
  compare, PRs of a commit, deployments); `bun scripts/probe-app.ts --help` lists its commands and env.
- **`scripts/replay.ts`** posts stdin to a running hub signed the way the real sender signs it:
  `bun scripts/replay.ts acme grafana|vercel|dokploy < body.json`, or `bun scripts/replay.ts github <event> [<app>]`
  (the App id comes from `tenants.json`, the delivery id is fresh). Inside the container the env is already there:
  `docker exec -i <container> bun scripts/replay.ts acme grafana < grafana-firing.json`. The target is
  `http://localhost:$PORT` (`8080` without `PORT`) unless `PLANE_HOOKS_URL` names another hub. A Vercel body whose
  event `id`, or a `check_run` body whose run id, is already done or pending answers `200 duplicate`: replaying it does
  nothing.
- `scripts/weekly-report.ts` builds the [weekly report](#weekly-report) of one week.
- `scripts/capture.ts` and `scripts/sanitize-fixture.ts` record live deliveries and turn them into fixtures.
