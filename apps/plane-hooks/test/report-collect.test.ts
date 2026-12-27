import { PlaneApiError } from '@alxwlw/plane-app/http';
import { type PlaneServer, spy } from '@alxwlw/plane-fake';
import { describe, expect, spyOn, test } from 'bun:test';

import { REPORT_SCOPES } from '../src/report/client.ts';
import { buildReport, publishReport, reportPlaneOf } from '../src/report/index.ts';
import { serviceConfigOf, tenantOf } from './config-fixture.ts';
import {
	addItem,
	BEFORE,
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

	test('no more than five requests of a build are in flight', async () => {
		const server = reportServer();
		for (let i = 0; i < 20; i++) addItem(server);
		const { plane, peak } = reportClient(server);

		await buildReport(reportDeps(plane).deps, WEEK);

		expect(peak.most).toBe(5);
	});
});

/** A Plane whose list of pages has `pages` pages; `calls` are the requests of the API, `tokens` the scopes asked. */
function pagedPlane(pages: number) {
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
	const config = serviceConfigOf([tenantOf()]);
	const plane = reportPlaneOf(config, tenantOf(), { fetch, now: () => 0 });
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
