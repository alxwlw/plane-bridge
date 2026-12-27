# Weekly report

With the `weeklyReport` key of a tenant the hub files one locked wiki page per finished week, by the bot, in one
collection. The calls to Plane the page is made of, those of the modules too, were checked on the Commercial Edition
v4.2.1, not a whole report built by the service, and nothing on Plane Cloud; the links of a page are built from
`PLANE_HOOKS_PLANE_URL`, which on Plane Cloud is the API host and not the web address.

A week is Monday 00:00 to the next Monday 00:00 in the tenant's time zone. The page is in the tenant's `locale`:

- a table per project: closed, cancelled, created, in progress at the end of the week;
- the closed work items, each with who closed it. Those of the incident project (`incidents.project`) are counted in
  the table and not listed here;
- the work items in progress at the end of the week, marked when no person has moved them for 14 days or more;
- where the key asks for it, what is [out of order in modules](#modules-out-of-order);
- a section per person who did something in the week (closed, cancelled, changed a state, commented, created), or who
  is assigned a work item, in progress or not started (the backlog does not count), that has not moved for 14 days;
- one line per service with its numbers.

The state of a work item is taken from its history, so one reopened after the week is still closed on its page.
Archived work items are included. **Not on the page:** deleted work items, archived projects and projects the bot does
not see; edits of names, labels, links and relations are not counted. A page is never edited: it shows titles, names
and assignees as of the time of its build.

**By hand, through a token, services.** An action of a member who is not a bot is that person's: listed by item when
Plane records no token or app for it (`created_via` is empty), and counted on a line "through a token" otherwise, as
the acts of an agent with that token are. An action Plane names nobody for is under `?`. Members that are bots,
built-in automations among them, are services. So is `Plane` itself: a change of state recorded without the old state,
as the auto-close of a project is, whoever Plane names for it. Plane began to record `created_via` in November 2026 and
did not fill it in for older records. A week in which the hub's bot has an action without the mark, or in which people
acted and no action carries it, is not split: everything counts as a person's own, and the page says so.

## Modules out of order

With `modules` in [the key](#the-key) the page also has the section "Modules at the time of the build", after the work
in progress and before the people. It holds three lists. An open work item is one whose state is in the group backlog,
unstarted or started; a closed module is one with the status `completed` or `cancelled`, and a module with any other
status is open.

- **In no module for more than N days** — the open work items that are in no module of their project and were created
  more than `unfiledAfterDays` days before the build, each with its age in whole days, ordered by project and
  then the oldest first. The threshold counts from the creation of the work item, not from when it left a module. No
  state or label is excepted.
- **Open modules with no open work items** — an open module that has no open work item and either has a work item or is
  `in-progress`. An empty module of another open status is not listed. Plane leaves archived work items out of the list
  of a module, so a module whose closed items are all archived counts as empty. A module with a work item that the build
  did not read, because it came in while the page was being built, is not listed.
- **Closed modules with open work items** — each with the keys of those items.

An empty list is not printed, and with all three empty the section says "Nothing to put in order." Projects that have
modules switched off are left out, and so are archived modules, which Plane does not list: a work item whose only module
is archived counts as in no module.

The section is a snapshot of the moment of the build, not of the end of the week: a week built later, or built again,
shows the modules and the open work items as they are then. The hub changes nothing in work items or modules.

## Who sees it

Everyone who has the collection: nothing else keeps a page private. Before it creates a page the hub checks that the
collection is private, that Plane lists its owner among its members (else the list is not whole) and that every member
is listed in `readers` or is the bot; if not, there is no page and `report.failed` says why. It cannot take anything
back: **a member added to the collection later sees the older pages too**, and the hub only stops filing new ones. The
page lists work items of every project the bot sees, also those a reader is not a member of, and with `modules` the names
of their modules.

## The key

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
- **`modules`** — optional: `"modules": { "unfiledAfterDays": 7 }` adds [Modules out of order](#modules-out-of-order)
  to the page. `unfiledAfterDays` is a whole number from 1, 7 by default, so `"modules": {}` is enough. Without the key
  the page has no such section, and the hub neither asks for the scope of modules nor reads them.

## Turning it on

1. Run a release that has `weeklyReport` ([CHANGELOG.md](../CHANGELOG.md) names it). The `:0.1` tag does not reach it, so
   change the tag of the image. An earlier release does not start with the key in `tenants.json`, for any tenant.
2. In the Plane App form tick the cells of the second table of [Plane App](../README.md#plane-app) and save; the
   **Modules** row is needed only with `modules`.
3. In Plane create a private collection, and add the app's bot to it as a member who can edit.
4. Add `weeklyReport` with `from` set to the coming Monday, so that no page is filed before you have looked, and
   restart. `--dry-run` needs the key, which is why the key comes first.
5. Build last week without writing anything and compare it with Plane:
   `docker exec <container> bun scripts/weekly-report.ts --tenant acme --week <its Monday> --dry-run`. It does not
   check the collection: the first filing does.

The report has a token of its own, so a missing scope stops only the report and the rest of the hub works as before.
[plane-discord](../../plane-discord/README.md#turning-it-on-in-a-running-installation), another app of this repository,
needed no new consent for newly ticked scopes on the Commercial Edition v4.2.1; it was not checked for this one. The
sign that the token is refused is `report.failed` with `"reason":"token"` and a 4xx `status` (a `status` of `0` or 5xx
is an outage): check that the ticks are saved and the client secret is right. `/plane/setup?tenant=<id>` asks consent
for the scopes of the first table only, not for those of the second.

To add the modules part, to a new report or to a running one, keep this order:

1. Run a release that has `modules`. An earlier release does not start with the key, so remove it before going back.
2. In the Plane App form tick **Modules** (Read) and save.
3. Add `modules` to `weeklyReport` and restart.

In the other order the token of the report is refused and the whole report stops, not only the section: `report.failed`
with `"reason":"token"`. The rest of the hub works as before.

## When it is built

The hub looks at start and every 15 minutes. The page of the last finished week is due from Monday 06:00 of the
tenant's zone, unless that week is before `from`; a hub that was down on Monday files it when it is back. It asks Plane
for the page before it builds, so a restart makes no second one. An archived page counts: it does not come back, and no
second one is made. A page that is deleted, renamed or moved out of the collection is filed again at the next start,
while its week is the last finished one. It is found by its title, which is in the tenant's language: change `locale`
after a week was filed and the next restart files a second page of that week. A missed older week needs the command.

A build reads the history and the comments of every work item touched since the week began (so an older week costs
more), of those in progress and of the assigned ones not started, at up to 300 requests per minute, and can take
several minutes. A read that fails on a dropped connection, a 5xx or a 429 is repeated after 1, 5 and 30 s; a read that
stays failed stops the whole build (there is no partial page), and the next look tries again. With `modules` it also
reads the modules of every project that has them on and the work items of each module; when Plane does not say whether a
project has modules on, the build fails.

## By hand

`docker exec <container> bun scripts/weekly-report.ts --tenant <id> --week <Monday YYYY-MM-DD> [--dry-run]` builds any
finished week, one before `from` too; a week is finished from Monday 00:00 of the next one, the 06:00 does not apply.
The command prints `created <address of the page>`, or `exists <address>` when a page of the week that is not archived
is there. **To build a week again, archive its page and run the command.** `--dry-run` prints the HTML and the numbers
(`closed`, `cancelled`, `created`, `started`, `items`, and with `modules` also `unfiled`, `idle`, `leftovers`), titles
and names included, and writes nothing. It exits 0, 1 when no page could be made (`failed:` and the reason, as in the
log) and 2 on bad usage or a week that is not over.
