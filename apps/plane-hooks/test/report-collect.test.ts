import { PlaneApiError } from '@alxwlw/plane-app/http';
import { type PlaneServer, spy } from '@alxwlw/plane-fake';
import { describe, expect, spyOn, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { MODULES_SCOPE, REPORT_SCOPES } from '../src/report/client.ts';
import { buildReport, publishReport, reportPlaneOf } from '../src/report/index.ts';
import { serviceConfigOf, tenantOf } from './config-fixture.ts';
import {
	addItem,
	BEFORE,
	DUE,
	IN_WEEK,
	READER,
	reportClient,
	reportDeps,
	reportServer,
	reportTenant,
	WEEK,
} from './report-world.ts';

/** The ids of the items whose `what` was read, sorted. */
const readOf = (calls: readonly string[], what: 'activities' | 'comments') =>
	calls.flatMap((call) => new RegExp(`/work-items/([^/]+)/${what}/$`).exec(call)?.[1] ?? []).sort();

const failure = (status: number) => new PlaneApiError(status, 'GET', 'FAKE');

describe('buildReport', () => {
	test('reads the history and the comments of exactly the items that need them', async () => {
		const server = reportServer();
		const quiet = { created_at: BEFORE, last_activity_at: BEFORE };
		const needed = [
			addItem(server),
			addItem(server, { ...quiet, state: 'doing' }),
			addItem(server, { ...quiet, state: 'todo', assignees: ['someone'] }),
			addItem(server, { created_at: '2027-01-04T01:00:00Z', last_activity_at: null }),
		].map((item) => item.id);
		addItem(server, { ...quiet, state: 'todo' });
		addItem(server, quiet);
		const { plane, calls } = reportClient(server);

		const built = await buildReport(reportDeps(plane).deps, WEEK);

		expect(readOf(calls, 'activities')).toEqual(needed.sort());
		expect(readOf(calls, 'comments')).toEqual(needed);
		expect(built.items).toBe(6);
	});

	test('the page is made of the week, the tenant and the workspace', async () => {
		const server = reportServer();
		addItem(server, { name: 'Ship the thing' });
		const { plane } = reportClient(server);
		const tenant = reportTenant({ incidents: null, locale: 'en' }, { timeZone: 'Europe/Berlin' });

		const built = await buildReport(reportDeps(plane, { tenant }).deps, WEEK);

		expect(built.title).toBe('Week 2026-12-28 – 2027-01-03');
		expect(built.digest.week).toEqual(WEEK);
		expect(built.html).toContain('href="https://plane.example.com/example-ws/browse/APP-1/"');
		expect(built.html).toContain('Ship the thing');
		// 06:00 UTC, the time of the build, in the zone of the tenant.
		expect(built.html).toContain('Built 2027-01-04 07:00');
	});

	test('the closed items of the incident project are counted, not listed', async () => {
		const server = reportServer();
		addItem(server, { name: 'An alert' });
		const { plane } = reportClient(server);
		const tenant = reportTenant({ incidents: { project: 'APP', priority: {}, labels: [] } });

		const built = await buildReport(reportDeps(plane, { tenant }).deps, WEEK);

		expect(built.digest.projects[0]?.closed).toHaveLength(1);
		expect(built.html).not.toContain('<h3>APP');
	});

	test('what the history and the comments say reaches the page, under the names of the members', async () => {
		const server = reportServer();
		const item = addItem(server, { created_at: BEFORE, state: 'done' });
		server.addActivity({
			issue: item.id,
			field: 'state',
			old_identifier: 'doing',
			new_identifier: 'done',
			actor: READER,
			created_at: IN_WEEK,
			created_via: null,
		});
		server.addComment({ issue: item.id, actor: READER, created_at: IN_WEEK, created_via: null });
		const { plane } = reportClient(server);

		const { digest } = await buildReport(reportDeps(plane).deps, WEEK);

		expect(digest.people.map((person) => [person.name, person.counts])).toEqual([
			['Anna', { closed: 1, cancelled: 0, moved: 0, commented: 1, created: 0 }],
		]);
	});

	test('an unmarked act of our own bot says Plane did not mark tokens that week', async () => {
		const server = reportServer();
		const byToken = { id: 't', kind: 'api_token' };
		addItem(server, { created_via: byToken });
		const { plane } = reportClient(server);
		const marked = await buildReport(reportDeps(plane).deps, WEEK);
		expect(marked.digest.marked).toBe(true);

		addItem(server, { created_by: server.botId, created_via: null });
		const unmarked = await buildReport(reportDeps(plane).deps, WEEK);

		expect(unmarked.digest.marked).toBe(false);
	});

	test('a read that fails twice with 503 is repeated and the report is built', async () => {
		const server = reportServer();
		addItem(server);
		const { plane } = reportClient(server);
		const spied = spy(plane);
		spied.failNext('history', failure(503));
		spied.failNext('history', failure(503));
		const { deps, sleeps } = reportDeps(plane);

		const built = await buildReport(deps, WEEK);

		expect(built.digest.projects[0]?.closed).toHaveLength(1);
		expect(sleeps).toEqual([1000, 5000]);
	});

	test.each(['botId', 'projects', 'members', 'states', 'items', 'history', 'comments'] as const)(
		'one 503 of %s is repeated and the report is built',
		async (name) => {
			const server = reportServer();
			addItem(server);
			const { plane } = reportClient(server);
			const spied = spy(plane);
			spied.failNext(name, failure(503));
			const { deps, sleeps } = reportDeps(plane);

			const built = await buildReport(deps, WEEK);

			expect(built.items).toBe(1);
			expect(sleeps).toEqual([1000]);
		},
	);

	test('a final refusal of one history cancels the build and starts no more reads', async () => {
		const server = reportServer();
		for (let i = 0; i < 20; i++) addItem(server);
		const { plane, calls } = reportClient(server);
		const spied = spy(plane);
		const refused = failure(403);
		spied.failNext('history', refused);
		const { deps, sleeps } = reportDeps(plane);

		await expect(publishReport(deps, WEEK)).rejects.toBe(refused);

		expect(server.pages.size).toBe(0);
		expect(spied.calls).not.toContain('createPage');
		// Those already started end; 40 reads were due.
		expect(readOf(calls, 'activities').length + readOf(calls, 'comments').length).toBeLessThan(6);
		expect(sleeps).toEqual([]);
	});

	test('a project the bot is refused cancels the build', async () => {
		const server = reportServer();
		addItem(server);
		server.forbidden.add('p1');
		const { plane } = reportClient(server);

		await expect(publishReport(reportDeps(plane).deps, WEEK)).rejects.toMatchObject({
			status: 403,
		});
		expect(server.pages.size).toBe(0);
	});

	/** 150 closed items; `change` to the newest, which is on the first page of the open list, after that page is answered. */
	async function changedWhileListed(change: (server: PlaneServer, id: string) => void) {
		const server = reportServer();
		const ids = Array.from({ length: 150 }, () => addItem(server).id);
		const fetch = server.fetch;
		let changed = false;
		Object.assign(server, {
			fetch: async (input: string, init: RequestInit) => {
				const answer = await fetch(input, init);
				if (!changed && new URL(input).pathname.endsWith('/projects/p1/work-items/')) {
					changed = true;
					change(server, ids.at(-1) ?? '');
				}
				return answer;
			},
		});
		const { plane } = reportClient(server);
		const listed = await plane.items({ id: 'p1', identifier: 'APP', name: 'app', modules: null });
		return { ids, listed: listed.map((item) => item.id) };
	}

	test('an item archived while the open list is read hides no other', async () => {
		const { ids, listed } = await changedWhileListed((server, id) => server.archive(id));

		expect(listed.sort()).toEqual(ids.sort());
	});

	test('an item deleted while the open list is read hides no other', async () => {
		const { ids, listed } = await changedWhileListed((server, id) => server.items.delete(id));

		expect(listed).toEqual(expect.arrayContaining(ids.slice(0, -1)));
	});

	test('a work item that leaves a module while it is read hides no other', async () => {
		const server = reportServer();
		const closed = addItem(server).id;
		const open = Array.from({ length: 149 }, () => addItem(server, { state: 'todo' }).id);
		server.addModule({ id: 'm1', project: 'p1', name: 'Sign-in', items: [closed, ...open] });
		const fetch = server.fetch;
		let archived = false;
		Object.assign(server, {
			fetch: async (input: string, init: RequestInit) => {
				const answer = await fetch(input, init);
				if (!archived && new URL(input).pathname.endsWith('/module-issues/')) {
					archived = true;
					server.archive(closed);
				}
				return answer;
			},
		});
		const { plane } = reportClient(server);

		const filed = await plane.moduleItems('p1', 'm1');

		expect(filed.sort()).toEqual([closed, ...open].sort());
	});

	test('no more than five requests of a build are in flight', async () => {
		const server = reportServer();
		for (let i = 0; i < 20; i++) addItem(server);
		const { plane, peak } = reportClient(server);

		await buildReport(reportDeps(plane).deps, WEEK);

		expect(peak.most).toBe(5);
	});
});

const HEADING = '<h2>Modules at the time of the build</h2>';
const withModules = () => reportTenant({}, { modules: { unfiledAfterDays: 7 } });

describe('buildReport with the modules part', () => {
	/** An old item in no module, a running module of closed items and a finished one with an open item. */
	function disordered() {
		const server = reportServer();
		const old = { created_at: BEFORE, last_activity_at: BEFORE };
		addItem(server, { ...old, state: 'todo', name: 'Loose end' });
		const closed = addItem(server, { ...old, name: 'Shipped' });
		const open = addItem(server, { ...old, state: 'doing', name: 'Tail' });
		const running = server.addModule({
			project: 'p1',
			name: 'Running',
			status: 'in-progress',
			items: [closed.id],
		});
		const finished = server.addModule({
			project: 'p1',
			name: 'Finished',
			status: 'completed',
			items: [open.id],
		});
		return { server, running, finished };
	}

	const moduleCalls = (calls: readonly string[]) =>
		calls.filter((call) => call.includes('/modules/'));

	test('reads the modules and puts what is out of order on the page', async () => {
		const { server, running, finished } = disordered();
		const { plane, calls } = reportClient(server);

		const built = await buildReport(reportDeps(plane, { tenant: withModules() }).deps, WEEK);

		const project = { id: 'p1', identifier: 'APP' };
		expect(built.modules).toEqual({
			unfiledAfterDays: 7,
			unfiled: [{ key: 'APP-1', name: 'Loose end', days: 33 }],
			idle: [{ project, id: running.id, name: 'Running' }],
			leftovers: [
				{ project, id: finished.id, name: 'Finished', open: [{ key: 'APP-3', name: 'Tail' }] },
			],
		});
		expect(built.html).toContain(HEADING);
		expect(built.html).toContain('Loose end');
		expect(moduleCalls(calls).sort()).toEqual(
			[
				'GET /projects/p1/modules/',
				`GET /projects/p1/modules/${running.id}/module-issues/`,
				`GET /projects/p1/modules/${finished.id}/module-issues/`,
			].sort(),
		);
	});

	test('the threshold of the tenant is the one counted', async () => {
		const { server } = disordered();
		const { plane } = reportClient(server);
		const tenant = reportTenant({}, { modules: { unfiledAfterDays: 34 } });

		const built = await buildReport(reportDeps(plane, { tenant }).deps, WEEK);

		expect(built.modules).toMatchObject({ unfiledAfterDays: 34, unfiled: [] });
	});

	/** A second project, WEB, with an old item in no module. */
	function addWeb(server: PlaneServer, moduleView: boolean) {
		server.addProject({ id: 'p2', identifier: 'WEB', name: 'web', module_view: moduleView });
		server.addState({ id: 'web-todo', project: 'p2', name: 'Todo', group: 'unstarted' });
		addItem(server, { project: 'p2', state: 'web-todo', created_at: BEFORE });
		server.addModule({ project: 'p2', name: 'Hidden', status: 'in-progress' });
	}

	test('a project with modules off is neither asked nor listed', async () => {
		const { server } = disordered();
		addWeb(server, false);
		const { plane, calls } = reportClient(server);

		const built = await buildReport(reportDeps(plane, { tenant: withModules() }).deps, WEEK);

		expect(moduleCalls(calls).filter((call) => call.includes('/projects/p2/'))).toEqual([]);
		expect(built.modules?.unfiled.map((item) => item.key)).toEqual(['APP-1']);
		expect(built.modules?.idle.map((module) => module.name)).toEqual(['Running']);
	});

	/** Plane that does not say whether WEB has modules on. */
	function mute() {
		const server = reportServer();
		addWeb(server, true);
		const { plane, calls } = reportClient(server);
		const list = plane.projects.bind(plane);
		plane.projects = async () =>
			(await list()).map((project) =>
				project.identifier === 'WEB' ? { ...project, modules: null } : project,
			);
		return { server, plane, calls };
	}

	test('a project Plane says nothing about fails the build and is named', async () => {
		const { server, plane, calls } = mute();

		await expect(
			publishReport(reportDeps(plane, { tenant: withModules() }).deps, WEEK),
		).rejects.toThrow('project WEB');

		expect(server.pages.size).toBe(0);
		expect(moduleCalls(calls)).toEqual([]);
	});

	test('without the part nobody looks at what Plane did not say', async () => {
		const { plane } = mute();

		const built = await buildReport(reportDeps(plane).deps, WEEK);

		expect(built.modules).toBeNull();
	});

	test.each(['modules', 'moduleItems'] as const)(
		'two 503 of one request of %s are repeated, that request only',
		async (name) => {
			const { server, running, finished } = disordered();
			const { plane } = reportClient(server);
			// The last id of the request that fails twice.
			const target = name === 'modules' ? 'p1' : finished.id;
			const asked = { modules: [] as string[], moduleItems: [] as string[] };
			let failures = 2;
			const told = <R>(of: keyof typeof asked, id: string, read: () => Promise<R>) => {
				asked[of].push(id);
				return of === name && id === target && failures-- > 0
					? Promise.reject<R>(failure(503))
					: read();
			};
			const [modules, moduleItems] = [plane.modules.bind(plane), plane.moduleItems.bind(plane)];
			plane.modules = (project) => told('modules', project, () => modules(project));
			plane.moduleItems = (project, id) => told('moduleItems', id, () => moduleItems(project, id));
			const { deps, sleeps } = reportDeps(plane, { tenant: withModules() });

			const built = await buildReport(deps, WEEK);

			expect(built.modules?.leftovers).toHaveLength(1);
			expect(sleeps).toEqual([1000, 5000]);
			const again = [target, target];
			expect(asked.modules.sort()).toEqual(['p1', ...(name === 'modules' ? again : [])]);
			expect(asked.moduleItems.sort()).toEqual(
				[running.id, finished.id, ...(name === 'modules' ? [] : again)].sort(),
			);
		},
	);

	test.each(['modules', 'moduleItems'] as const)(
		'a read of %s that stays failed fails the build',
		async (name) => {
			const { server } = disordered();
			const { plane } = reportClient(server);
			const down = failure(503);
			plane[name] = () => Promise.reject<never>(down);
			const { deps } = reportDeps(plane, { tenant: withModules() });

			await expect(publishReport(deps, WEEK)).rejects.toBe(down);

			expect(server.pages.size).toBe(0);
		},
	);

	test('no more than five requests for the modules are in flight', async () => {
		const server = reportServer();
		for (let i = 0; i < 12; i++) server.addModule({ project: 'p1', name: `Module ${i}` });
		const { plane, calls, peak } = reportClient(server);

		await buildReport(reportDeps(plane, { tenant: withModules() }).deps, WEEK);

		expect(moduleCalls(calls)).toHaveLength(13);
		expect(peak.most).toBe(5);
	});

	test('no more than five module lists of different projects are in flight', async () => {
		const server = reportServer();
		// With APP, twelve projects with modules on.
		for (let i = 2; i <= 12; i++)
			server.addProject({ id: `p${i}`, identifier: `P${i}`, name: `project ${i}` });
		const { plane } = reportClient(server);
		// Of the module lists alone: the reads of states and items before them reach five by themselves.
		const flight = { now: 0, most: 0, made: 0 };
		const modules = plane.modules.bind(plane);
		plane.modules = async (project) => {
			flight.made++;
			flight.most = Math.max(flight.most, ++flight.now);
			try {
				return await modules(project);
			} finally {
				flight.now--;
			}
		};

		await buildReport(reportDeps(plane, { tenant: withModules() }).deps, WEEK);

		expect(flight).toEqual({ now: 0, most: 5, made: 12 });
	});

	test('the part is counted at the moment the page says it was built', async () => {
		const { server } = disordered();
		const { plane } = reportClient(server);
		let asked = 0;
		// A day later at every look.
		const now = () => DUE + asked++ * 86_400_000;

		const built = await buildReport(reportDeps(plane, { tenant: withModules(), now }).deps, WEEK);

		expect(asked).toBe(1);
		expect(built.modules?.unfiled.map((item) => item.days)).toEqual([33]);
		expect(built.html).toContain('Built 2027-01-04 06:00');
	});

	test('a report without the part asks nothing about modules and has no section', async () => {
		const { server } = disordered();
		const { plane, calls } = reportClient(server);
		const spied = spy(plane);

		const built = await buildReport(reportDeps(plane).deps, WEEK);

		expect(moduleCalls(calls)).toEqual([]);
		expect(spied.calls).not.toContain('modules');
		expect(built.modules).toBeNull();
		expect(built.html).not.toContain('Modules at the time');
	});
});

/** A Plane whose list of pages has `pages` pages; `calls` are the requests of the API, `tokens` the scopes asked. */
function pagedPlane(pages: number, tenant: Tenant = tenantOf()) {
	const calls: string[] = [];
	const tokens: string[] = [];
	const fetch = async (input: string, init: RequestInit): Promise<Response> => {
		const url = new URL(input);
		if (url.pathname === '/auth/o/token/') {
			tokens.push(new URLSearchParams(String(init.body)).get('scope') ?? '');
			return Response.json({ access_token: 't', expires_in: 36_000 });
		}
		calls.push(url.pathname);
		const page = calls.length;
		return Response.json({ results: [], next_page_results: page < pages, next_cursor: `c${page}` });
	};
	const config = serviceConfigOf([tenant]);
	const plane = reportPlaneOf(config, tenant, { fetch, now: () => 0 });
	return { plane, calls, tokens };
}

describe('reportPlaneOf', () => {
	test('gives a call a minute to be answered, the token its ten seconds', async () => {
		const timeout = spyOn(AbortSignal, 'timeout');
		try {
			const { plane } = pagedPlane(1);
			await plane.findPages('collection', 'title');
			expect(timeout.mock.calls).toEqual([[10_000], [60_000]]);
		} finally {
			timeout.mockRestore();
		}
	});

	test('asks a token with the scopes of the report and reads a long list of pages', async () => {
		const { plane, calls, tokens } = pagedPlane(120);

		expect(await plane.findPages('collection', 'title')).toEqual([]);

		expect(calls).toHaveLength(120);
		expect(calls[0]).toBe('/api/v1/workspaces/example-ws/pages/');
		expect(tokens).toEqual([REPORT_SCOPES.join(' ')]);
	});

	test.each([
		['with the modules part', { unfiledAfterDays: 7 }, [...REPORT_SCOPES, MODULES_SCOPE]],
		['without it', null, REPORT_SCOPES],
	] as const)('a report %s asks for its own scopes', async (_name, modules, scopes) => {
		const { plane, tokens } = pagedPlane(1, reportTenant({}, { modules }));

		await plane.findPages('collection', 'title');

		expect(tokens).toEqual([scopes.join(' ')]);
	});

	test('a list longer than 1000 pages is not taken for read', async () => {
		// Every request a second later: the limit of a minute is never reached.
		let now = 0;
		const clock = spyOn(performance, 'now').mockImplementation(() => (now += 1000));
		try {
			expect(await pagedPlane(1000).plane.findPages('collection', 'title')).toEqual([]);
			await expect(pagedPlane(1001).plane.findPages('collection', 'title')).rejects.toThrow(
				'more than 1000 pages',
			);
		} finally {
			clock.mockRestore();
		}
	});

	test('sends 300 requests in a minute and holds the next', async () => {
		const held = Promise.withResolvers<number>();
		const sleep = spyOn(Bun, 'sleep').mockImplementation((ms) => {
			held.resolve(Number(ms));
			return new Promise<void>(() => {});
		});
		try {
			const { plane, calls } = pagedPlane(Number.POSITIVE_INFINITY);
			const reading = plane.findPages('collection', 'title');
			const wait = await Promise.race([held.promise, reading.then(() => 0)]);
			expect(calls).toHaveLength(300);
			expect(wait).toBeGreaterThan(50_000);
		} finally {
			sleep.mockRestore();
		}
	});
});
