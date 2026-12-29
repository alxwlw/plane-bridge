# plane-fake

Plane in memory, behind HTTP, for the tests of plane-graph, plane-miro, plane-discord and plane-hooks. A test drives
the app's own `PlaneClient` over it, so the requests the client sends and its parsing of the answers are part of the
test. The operations of the fake are compared with recorded answers of a live Plane.

The package is private, is listed in the `devDependencies` of those apps only, and is never part of an image.

## Use

Each of those apps keeps a short `test/fake-plane.ts`, its own client over a `PlaneServer`. That of plane-graph:

```ts
import { PlaneServer, type Spied, spy } from '@alxwlw/plane-fake';

import { PlaneClient } from '../src/plane/client.ts';

export class FakePlane extends PlaneClient {
	readonly calls: string[];
	readonly failNext: Spied<PlaneClient>['failNext'];

	constructor(readonly server: PlaneServer = new PlaneServer()) {
		super(server.http());
		const spied = spy<PlaneClient>(this);
		this.calls = spied.calls;
		this.failNext = spied.failNext;
	}
}
```

Seed the server with rows as Plane stores them, then read them back through the client or from the server:

```ts
const plane = new FakePlane();
const { server } = plane;
server.addProject({ id: 'p1', identifier: 'WEB' });
server.addState({ id: 's1', project: 'p1', name: 'Todo', group: 'unstarted' });
const item = server.addItem({ project: 'p1', name: 'Sign-in' });
server.addComment({ issue: item.id, comment_html: '<p>hello</p>' });
```

- `addProject`, `addState`, `addLabel`, `addMember`, `addItem`, `addComment`, `addLink` and `addModule` add a row and
  return it; relations are pushed to `server.relations`. The maps `projects`, `states`, `labels`, `members`, `items`,
  `comments`, `links`, `modules` and `releases` hold the rows by id. A change of a row is a change in Plane. A module
  has a `status`, `planned` when none is given (not recorded); a project has `module_view`, on when not said.
- `addActivity`, `addCollection` and `addPage` add a record of a history, a collection of the wiki and a page; the maps
  are `history`, `collections` and `pages`. `addItem` writes the first record of its history itself. A comment through
  the route and `move(id, stateId)`, which the PATCH of a state calls, move `last_activity_at`; `move` also writes a
  record. `addComment` and a change of a row do not.
- `transfer(id, projectId)` moves a work item to another project: it takes the next number there and the state of the same
  name, else the default one, else the first; a label becomes the one of the same name, or is dropped when there is
  none; its comments and links go with it. An unknown work item or project throws. The projects it left answer as «What a
  test meets» says; `wasIn(id, projectId)` names them, and `readBefore(id, projectId)` those that had read it by id. Module membership and a record of Intake are not touched.
- `addRequest` adds a request of Intake: a work item in the triage state and its record in `server.intakes`, by the id of
  the work item. `decide(id, status, duplicateTo?)` decides it with Plane's number (1 accepted, -1 declined, 2
  duplicate, 0 snoozed for 30 days). `duplicateTo` is an ordinary work item: another request throws, as a live Plane
  answers 400 to it (seen in a diagnosis, in no recording). The project needs `intake_view: true` for the routes of
  Intake.
- Seed a project before what is in it, and its states before its work items. `addItem` without `state` takes the
  default state of the project, else its first one; a work item made before them has an empty one, and a client refuses
  an empty field that it reads.
- `archive(id)` archives a work item as the route does, whatever its state; a work item the server does not have
  throws.
- `createdItems` and `createdComments` are copies of what came through POST, in order; `commentsOf(id)` and
  `linksOf(id)` give the rows of one work item in its current project, or in the one named as a second argument, and all
  its rows once it is not on the server; `activities` holds the answers of agent runs, not the history.
- A project id in `forbidden` stands for one the bot is not a member of: every route under it, and a read by the key
  of its work item, answer 403. The list of projects and the search still show it and its work items.
- Two clients over the same data, such as two services of one workspace, are two `FakePlane` over one `PlaneServer`.

`spy` journals the calls of a client by method name into `calls`; `failNext(method, error)` makes the next call of that
method reject (by default with a 500 `PlaneApiError`). It fails once. A method a test replaces on the instance
(`plane.getWorkItem = …`) is not journalled unless the replacement calls the original, so "`calls` does not contain it"
proves nothing for such a method: use `failNext` there. A helper method on the class would be journalled too: write
helpers as functions outside the class, or as fields.

## What a test meets

- A request the fake does not know (route, query name, body field) throws, and the client sees a `PlaneApiError` with
  status 0 whose `reason` names it.
- A read of a collection the server does not have, of its members, and a page made in one answer 403. A bot outside a
  private collection is told 404 by a live Plane; the fake has one caller and does not.
- A route under a project the server does not have answers 403. So does a route under a work item the project does not
  have: an unknown one, a deleted one, one of another project it was never in. A read by the key of an unknown or a
  deleted work item is 404.
- Through a project a work item was transferred out of, the item, the lists of its comments and links and every other
  route under it answer 403, and a new comment is 201 and is listed there only (and on the item again after a transfer
  back). When the item had been read by id through that project before it left, the routes are 404 instead and the two
  lists answer 200 with what did not go with it; a live Plane answered so for about five minutes after that read, the
  fake has no such limit. The old key is 404 and the request of Intake is 404 through both projects. Measured by hand on
  Commercial v4.2.1, 2026-12-29: the read of the item in both forms, the new comment, the two lists, the old key and the
  record of Intake; the edit only as 404; the rest is not measured.
- A label on the POST of a work item, or a state on its PATCH, that the project does not have is 400 and nothing is
  written. The work items of a module the project does not have are an empty page (both not recorded).
- The work item of a request that is not accepted is not shown by id (404), takes no edit, and is not in a list or in
  the search. The read by key sees it whatever the decision. So do its comments, its links and the lookup by
  `external_id`. Recorded: the reads by id and by key, and the comments before a decision. Not recorded: the edit, the
  list, the search, the links, the lookup and the comments after a decision.
- An archived work item of the project is not shown by id or by key (404) and is not in the list of work items or in
  the search. The lookup by `external_id` still finds it, and its comments, links and relations answer as those of an
  open one (not recorded).
- `addComment` and `addLink` for a work item the server does not have throw, unless the row names its `project`.
- Work items, comments, links, labels and modules are listed newest first. Three lists are oldest first: the archived
  work items, the releases, and the work items of a module, which are those that exist and are not archived. A work
  item read by id or by key lists its labels newest first, by their creation on the server; the order of the labels in
  a list row is not promised. Members, states and projects have their own order: see `src/routes/directory.ts`.
- The search answers at most ten work items, newest first.
- A work item or a comment whose `external_id` and source are taken in its project is 409 with the id of the first;
  the check and the write are apart, so calls made at the same time can both write, as two calls at once may on Plane.
  A release is always made, whatever its `external_id`.
- The transport has no rate limit, but every request still leaves its 10 s `AbortSignal.timeout`. Manual timers of
  `jest` count it until Bun collects the signal, so no assertion may count timers while it can be pending: spy on
  `setTimeout` and compare the delays, or read `getTimerCount` only after 10 000 ms have run out.
- An answer takes several microtask turns: wait for the app to be idle, never for a number of turns.
- The POST of a work item or of a comment also waits for a `setTimeout` of 0 ms, so under `jest.useFakeTimers()` it does
  not answer until the clock is moved: call `jest.advanceTimersByTime(0)` once the request has reached the server, which
  is some turns after the call, not right after it.

## Add an operation

1. **Route.** Add it to the file of its topic in `src/routes/` (a new file is also added to `ROUTES` in
   `src/server.ts`): method, path, the query names and body fields it takes, and the handler. A new `:name` segment is
   added to `Params` (`src/routes/route.ts`), and the route to the list of routes in `test/server.test.ts`; one under
   `/work-items/:item/` also gets a row in the table of «an unknown work item is 403 on every route under it» there. A
   new kind of row goes to `src/rows.ts` with a map in `PlaneServer`. A rule of the handler says where it comes from:
   "recorded in '<scenario>'", or a `Not recorded:` comment with its source.
2. **Scenario.** A scenario is a name, what Plane holds before it (`given`) and the steps of a client with their
   assertions (`run`). One for an operation several clients have goes into `shared` in `src/shared.ts` and into the
   `sets` of the `test/plane-scenarios.ts` of each of those apps; one of a single app goes into that app's file, or into
   its `test/report-scenarios.ts` when it has a client of its own for them. The
   names of work items, labels, modules and external ids are unique across all scenarios: on a live Plane they share a
   project. A scenario is given requests of Intake in `requests`, comments in `comments`, wiki
   collections in `collections`, pages in them in `pages` and a change of state after the making of an item in `moved`.
   Seeding a new kind of thing needs `Given` (`src/scenario.ts`), `staged` (`src/contract.ts`), the recorder's
   `liveStage` (`src/live.ts`) and, for the request it sends, the stand-in for a live Plane that the tests of the
   recorder run over (`test/live-plane.ts`). That stand-in answers some routes itself, with closed lists of the fields
   they take: a new field of such a request is added there. A recording keeps only [what is
   allowed](#what-goes-into-a-recording): an assertion on a number of an answer other than a sequence number or a
   counter of a page (those are counted again), or on a text the scenario neither is given nor sends, fails over the
   recording until `src/clean.ts` allows it. `test/live.test.ts` holds the number of scenarios the apps list, a shared
   one counted once for each app that has it: raise it.
3. **Record** it, as below.

`contract(client, sets)` in the app's `test/plane-contract.test.ts` makes two tests of every scenario. Over the fake it
runs the assertions, then compares every request with the recording: the same route and status, and every field of the
fake's answer is in the recorded one, with the same type. The fake may have fewer fields: a client that needs a missing
one fails over the fake. Over the recording the client is answered by the recorded answers in order and has to send the
recorded requests. A scenario without a recording fails in the second test with `not recorded`.

`test/coverage.test.ts` fails for a route that is in no recording and not on its list of the unrecorded ones.

## Record again

After an update of Plane, and for a new scenario, the recordings are made by hand on a live Plane, from the repository
root:

```sh
PLANE_FAKE_URL=… PLANE_FAKE_WORKSPACE=… PLANE_FAKE_API_KEY=… bun packages/plane-fake/scripts/record.ts
pnpm exec oxfmt packages/plane-fake/recordings apps/*/test/recordings
```

It needs an API key. It makes two private projects, `ZZFAKE` and `ZZFAKEB`, and the wiki collections the scenarios are
given, named `ZZFAKE …`; it runs every scenario in them, rewrites the recording of each one that passes and removes the
projects, the collections and the pages it made, also when a scenario failed; if it could not remove one, it prints its
id. It does not start beside a project or a collection of those names. It sends at most 40 requests a minute, because the key's limit is shared. The header of
`scripts/record.ts` has the exit codes and what is kept of a failed scenario. Then run the tests: where the new answers
differ from the fake, the fake changes to follow the recording.

The tests compare the kinds of the fields and what a scenario asserts, no more: an order or a value that a comment
calls recorded can change without a red test. So read the diff of the recordings by hand, the names in it too.

## What goes into a recording

A recording is a JSON file of requests and answers, with the edition and version of Plane and the date. The paths start
at the workspace API root, so neither the address of Plane nor the workspace is in it. The repository is public, so what
stays is decided by a list of what is allowed (`src/clean.ts`), not by a search for secrets:

- the rows of what the run itself made; the rows of other projects, members and work items are dropped from lists;
- the constants the scenarios send, the names and groups of the default states, priorities and the keys of the two
  temporary projects; every other text becomes `text`;
- ids and moments are replaced by placeholders that keep which ones are equal and the order in time;
- numbers become 0, except sequence numbers, and the counters of a page are counted again over the rows left.

`test/recordings.test.ts` checks the files in the repository against that list.

## What is not recorded

- The routes of releases: create, list, changelog and work items of a release. No Plane the recording runs on answers
  them: a plan without releases is refused with 402, and the bot of an App with 403, since Plane has no releases scope
  for Apps (`apps/plane-hooks/scripts/probe-plane-release.ts`).
- `POST /runs/:run/activities/` and `GET /auth/o/app-installation/`: they take a bot token, and the recorder has only an
  API key.
- Every rule marked `Not recorded:` in `src/`, such as the 403 for a project the bot is not in (an API key sees more
  than the bot of an app does) or the order of the archived list. Each says where it comes from, or that it has no
  source.

The requests of the unrecorded routes are held by the client tests of the apps, which answer at `fetch` level; nothing
compares them with Plane.
