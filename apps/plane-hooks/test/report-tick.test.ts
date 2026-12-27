import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PlaneApiError } from '@alxwlw/plane-app/http';
import { spy } from '@alxwlw/plane-fake';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { afterEach, describe, expect, test } from 'bun:test';

import { en } from '../src/i18n.ts';
import { type ServiceOptions, startService } from '../src/index.ts';
import { PLANE_HOOKS_SCOPES } from '../src/plane.ts';
import { MODULES_SCOPE, REPORT_SCOPES, type ReportPlane } from '../src/report/client.ts';
import { TEST_KEY_PEM } from './config-fixture.ts';
import { FakeGitHub } from './fake-github.ts';
import {
	addItem,
	COLLECTION,
	READER,
	reportClient,
	reportServer,
	STRANGER,
} from './report-world.ts';
import { APP_ID, fakeApp, githubRequest, pullPayload } from './server-harness.ts';

const EXAMPLE = readFileSync(join(import.meta.dir, '..', 'tenants.example.json'), 'utf8');
const QUARTER = 15 * 60_000;
const DAY = 24 * 60 * 60_000;

const ENV = {
	PLANE_HOOKS_PLANE_URL: 'https://plane.example.com',
	PLANE_HOOKS_PUBLIC_URL: 'https://hooks.example.com',
	PLANE_HOOKS_DB: ':memory:',
	PLANE_HOOKS_ACME_PLANE_SECRET: 'plane-secret',
	PLANE_HOOKS_ACME_GRAFANA_TOKEN: `ph_${'b'.repeat(48)}`,
	PLANE_HOOKS_ACME_DOKPLOY_SECRET: 'dokploy-secret',
	PLANE_HOOKS_GH_ACME_PRIVATE_KEY: Buffer.from(TEST_KEY_PEM).toString('base64'),
	PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET: 'gh-secret',
	PLANE_HOOKS_BETA_PLANE_SECRET: 'plane-secret',
};

const REPORT = { collection: COLLECTION, readers: [READER], from: '2026-12-28' };

/** The example's tenant `acme` and a bare `beta`, each with the report it is given. */
function tenantsFile(acme: object | null, beta: object | null = null): string {
	const file = JSON.parse(EXAMPLE);
	const second = {
		id: 'beta',
		workspace: 'other-ws',
		plane: file.tenants[0].plane,
	};
	file.tenants.push(second);
	if (acme) file.tenants[0].weeklyReport = acme;
	if (beta) file.tenants[1].weeklyReport = beta;
	return JSON.stringify(file);
}

/** Lets everything that waits on nothing but the event loop end. */
async function settle() {
	for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
}

const running: Array<{ stop: () => Promise<void> }> = [];
afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

/** The service on a clock of its own, its ticks fired by hand. */
async function start(at: string, file: string, options: ServiceOptions = {}) {
	const logs: LogEntry[] = [];
	const ticks: Array<{ ms: number; tick: () => void }> = [];
	const clock = { now: Date.parse(at) };
	const service = startService(ENV, {
		readFile: () => file,
		write: (line) => {
			const { ts: _ts, ...entry } = JSON.parse(line);
			logs.push(entry);
		},
		listenPort: 0,
		now: () => clock.now,
		every: (tick, ms) => {
			ticks.push({ ms, tick });
			return () => {};
		},
		sleep: async () => {},
		...options,
	});
	running.push(service);
	await settle();
	return {
		service,
		logs,
		ticks,
		clock,
		/** The report's tick, at a moment. */
		async round(moment: string | number = clock.now) {
			clock.now = typeof moment === 'number' ? moment : Date.parse(moment);
			ticks[2]?.tick();
			await settle();
		},
		reportLines: () => logs.filter((entry) => entry.event.startsWith('report.')),
	};
}

function world() {
	const server = reportServer();
	const { plane, calls } = reportClient(server);
	const spied = spy(plane);
	const pages = () => [...server.pages.values()].map((page) => page.name);
	return { server, plane, calls, spied, pages, options: { reportPlane: () => plane } };
}

const WEEK_1 = 'Week 2026-12-28 – 2027-01-03';
const WEEK_2 = 'Week 2027-01-04 – 2027-01-10';

describe('the report tick', () => {
	test('a page is filed from 06:00 of the Monday, once a week', async () => {
		const { options, calls, pages } = world();
		const service = await start('2027-01-03T12:00:00Z', tenantsFile(REPORT), options);
		expect(service.ticks.map((t) => t.ms)).toEqual([QUARTER, DAY, QUARTER]);
		await service.round('2027-01-04T05:59:00Z');
		expect(calls).toEqual([]);

		await service.round('2027-01-04T06:00:00Z');
		expect(pages()).toEqual([WEEK_1]);

		calls.length = 0;
		await service.round('2027-01-04T06:15:00Z');
		await service.round('2027-01-05T06:15:00Z');
		expect(calls).toEqual([]);

		await service.round('2027-01-11T06:00:00Z');
		expect(pages()).toEqual([WEEK_1, WEEK_2]);
	});

	test('switched on mid-week: the last week is filed at the start and no older one', async () => {
		const { options, pages } = world();

		await start('2027-01-13T12:00:00Z', tenantsFile(REPORT), options);

		expect(pages()).toEqual([WEEK_2]);
	});

	test('after a restart the page is looked for once and not made again', async () => {
		const { options, spied, pages } = world();
		const first = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);
		await first.service.stop();
		spied.calls.length = 0;

		const second = await start('2027-01-04T07:00:00Z', tenantsFile(REPORT), options);
		await second.round();

		expect(spied.calls).toEqual(['findPages']);
		expect(pages()).toEqual([WEEK_1]);
		expect(second.reportLines()).toEqual([]);
	});

	test.each([
		['deleted', (server, id) => server.pages.delete(id)],
		['renamed', (server, id) => (server.pages.get(id)!.name = 'Old report')],
		[
			'moved out of the collection',
			(server, id) => (server.pages.get(id)!.collection_id = 'other'),
		],
	] as Array<[string, (server: ReturnType<typeof reportServer>, id: string) => unknown]>)(
		'a page of the week that was %s is filed again by the next start',
		async (_name, spoil) => {
			const { server, options, spied } = world();
			const first = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);
			await first.service.stop();
			spoil(server, [...server.pages.keys()][0] ?? '');
			spied.calls.length = 0;

			const second = await start('2027-01-04T07:00:00Z', tenantsFile(REPORT), options);

			expect(spied.calls.filter((call) => call === 'createPage')).toHaveLength(1);
			expect(second.reportLines().map((line) => line.event)).toEqual(['report.created']);
		},
	);

	test('a round that starts while another runs does nothing', async () => {
		const { plane, options, spied, pages } = world();
		const gate = Promise.withResolvers<void>();
		const list = plane.projects.bind(plane);
		plane.projects = async () => {
			await gate.promise;
			return list();
		};
		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);
		spied.calls.length = 0;

		await service.round();
		expect(spied.calls).toEqual([]);

		gate.resolve();
		await settle();
		expect(pages()).toEqual([WEEK_1]);
	});

	test('the created line has the tenant, the week, the number of items and the page', async () => {
		const { server, options } = world();
		addItem(server, { name: 'A secret name' });

		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);

		expect(service.reportLines()).toEqual([
			{
				event: 'report.created',
				tenant: 'acme',
				week: '2026-12-28',
				items: 1,
				pageId: [...server.pages.keys()][0] ?? '',
			},
		]);
	});

	test('a record Plane wrote itself, with no old state and no actor, does not stop the page', async () => {
		const { server, options, pages } = world();
		const item = addItem(server, { created_at: '2026-12-01T10:00:00.000Z' });
		server.addActivity({
			issue: item.id,
			field: 'state',
			old_identifier: null,
			new_identifier: 'done',
			actor: null as unknown as string,
			created_at: '2026-12-30T10:00:00.000Z',
			created_via: null,
		});

		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);

		expect(pages()).toEqual([WEEK_1]);
		expect(service.reportLines().map((line) => line.event)).toEqual(['report.created']);
	});

	test('a refusal is logged once by its reason, and its end once', async () => {
		const { server, options, pages } = world();
		const members = server.collections.get(COLLECTION)!.members;
		members.push(STRANGER);

		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);
		await service.round();
		members.pop();
		await service.round();

		expect(pages()).toEqual([WEEK_1]);
		expect(service.reportLines()).toEqual([
			{
				event: 'report.failed',
				level: 'error',
				tenant: 'acme',
				week: '2026-12-28',
				reason: 'collection_readers',
			},
			{ event: 'report.recovered', tenant: 'acme', week: '2026-12-28' },
			expect.objectContaining({ event: 'report.created' }),
		]);
	});

	test.each([
		['a refusal of Plane', new PlaneApiError(403, 'GET', 'FAKE'), { status: 403 }],
		[
			'no answer of Plane',
			new PlaneApiError(0, 'GET', 'FAKE', 'ECONNRESET'),
			{ status: 0, reason: 'ECONNRESET' },
		],
		['another error', new RangeError('secret text'), { error: 'RangeError' }],
	])('%s is logged without its message', async (_name, error, fields) => {
		const { plane, options } = world();
		plane.findPages = () => Promise.reject(error);

		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);

		const [line] = service.reportLines();
		expect(line).toMatchObject({
			event: 'report.failed',
			level: 'error',
			tenant: 'acme',
			week: '2026-12-28',
			...fields,
		});
		expect(JSON.stringify(line)).not.toContain('secret text');
		expect(JSON.stringify(line)).not.toContain('FAKE');
	});

	/** Two tenants with a report, each over a workspace of its own. */
	function pair() {
		const acme = world();
		const beta = world();
		const planes: Record<string, ReportPlane> = { acme: acme.plane, beta: beta.plane };
		const reportPlane = (tenant: { id: string }) => planes[tenant.id] as ReportPlane;
		return { acme, beta, options: { reportPlane } };
	}

	const events = (lines: LogEntry[]) => lines.map((line) => [line.event, line.tenant]);

	test('two tenants that succeed give two pages in a round, and neither is asked again', async () => {
		const { acme, beta, options } = pair();
		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT, REPORT), options);

		expect([acme.pages(), beta.pages()]).toEqual([[WEEK_1], [WEEK_1]]);
		expect(events(service.reportLines())).toEqual([
			['report.created', 'acme'],
			['report.created', 'beta'],
		]);

		acme.calls.length = 0;
		beta.calls.length = 0;
		await service.round('2027-01-04T06:15:00Z');
		expect([acme.calls, beta.calls]).toEqual([[], []]);
	});

	test('the same cause of two tenants is a line for each, and each recovers on its own', async () => {
		const { acme, beta, options } = pair();
		acme.server.collections.get(COLLECTION)!.access = 0;
		beta.server.collections.get(COLLECTION)!.access = 0;

		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT, REPORT), options);
		beta.server.collections.get(COLLECTION)!.access = 1;
		await service.round();

		expect(events(service.reportLines())).toEqual([
			['report.failed', 'acme'],
			['report.failed', 'beta'],
			['report.recovered', 'beta'],
			['report.created', 'beta'],
		]);
	});

	/** A service whose every search for the page fails with `failure`, while there is one. */
	async function failing() {
		const { server, plane, options, pages } = world();
		const state: { failure: Error | null } = { failure: new PlaneApiError(503, 'GET', 'FAKE') };
		const find = plane.findPages.bind(plane);
		plane.findPages = (collection, title) =>
			state.failure ? Promise.reject(state.failure) : find(collection, title);
		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), options);
		/** `failed <week> <status or reason>` for every line. */
		const lines = () =>
			service
				.reportLines()
				.map((line) =>
					[line.event.slice('report.'.length), line.week, line.reason ?? line.status]
						.filter((field) => field !== undefined)
						.join(' '),
				);
		return { server, state, service, lines, pages };
	}

	test('one cause over three rounds is one line', async () => {
		const { service, lines } = await failing();
		await service.round();
		await service.round();

		expect(lines()).toEqual(['failed 2026-12-28 503']);
	});

	test('a refusal after a failure of Plane is named; causes that alternate are not repeated', async () => {
		const { server, state, service, lines } = await failing();
		const outage = state.failure;
		server.collections.get(COLLECTION)!.access = 0;

		state.failure = null;
		await service.round();
		state.failure = outage;
		await service.round();
		state.failure = null;
		await service.round();

		expect(lines()).toEqual(['failed 2026-12-28 503', 'failed 2026-12-28 collection_open']);
	});

	test('a week still failing on the next Monday is told again', async () => {
		const { service, lines } = await failing();
		await service.round('2027-01-11T06:00:00Z');
		await service.round('2027-01-11T06:15:00Z');

		expect(lines()).toEqual(['failed 2026-12-28 503', 'failed 2027-01-04 503']);
	});

	test('the recovery is told once, and a later failure of the same cause again', async () => {
		const { state, service, lines } = await failing();
		const outage = state.failure;
		state.failure = null;
		await service.round();
		await service.round('2027-01-11T06:00:00Z');
		state.failure = outage;
		await service.round('2027-01-18T06:00:00Z');

		expect(lines()).toEqual([
			'failed 2026-12-28 503',
			'recovered 2026-12-28',
			'created 2026-12-28',
			'created 2027-01-04',
			'failed 2027-01-11 503',
		]);
	});

	test('a tenant without a report costs nothing; the failure of one does not stop another', async () => {
		const ours = world();
		const theirs = world();
		theirs.server.collections.delete(COLLECTION);
		const asked: string[] = [];
		const planes: Record<string, ReportPlane> = { acme: theirs.plane, beta: ours.plane };
		const reportPlane = (tenant: { id: string }) => {
			asked.push(tenant.id);
			return planes[tenant.id] as ReportPlane;
		};

		await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), { reportPlane });
		expect(asked).toEqual(['acme']);

		asked.length = 0;
		const both = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT, REPORT), { reportPlane });
		expect(asked).toEqual(['acme', 'beta']);
		expect(ours.pages()).toEqual([WEEK_1]);
		expect(both.reportLines().map((line) => [line.event, line.tenant])).toEqual([
			['report.failed', 'acme'],
			['report.created', 'beta'],
		]);
	});

	test('without a report in any tenant there is no tick, no request and no line', async () => {
		const requests: string[] = [];
		const service = await start('2027-01-04T06:00:00Z', tenantsFile(null), {
			fetch: async (url) => {
				requests.push(url);
				return new Response('{}', { status: 500 });
			},
		});

		expect(service.ticks.map((t) => t.ms)).toEqual([QUARTER, DAY]);
		expect(requests).toEqual([]);
		expect(service.logs.map((entry) => entry.event)).toEqual(['listening']);
	});

	test('the token of the report is renewed by the clock of the service', async () => {
		const server = reportServer();
		let tokens = 0;
		const fetch = async (url: string, init: RequestInit) => {
			if (new URL(url).pathname !== '/auth/o/token/') return server.fetch(url, init);
			tokens++;
			return Response.json({ access_token: 't', expires_in: 36_000 });
		};
		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), { fetch });
		expect(tokens).toBe(1);

		// A week later, hours past the life of the token.
		await service.round('2027-01-11T06:00:00Z');

		expect(server.pages.size).toBe(2);
		expect(tokens).toBe(2);
	});

	test('of two tenants with a report only the one with the modules part asks for them', async () => {
		const server = reportServer();
		const scopes: string[] = [];
		const fetch = async (url: string, init: RequestInit) => {
			if (new URL(url).pathname !== '/auth/o/token/') return server.fetch(url, init);
			scopes.push(new URLSearchParams(String(init.body)).get('scope') ?? '');
			return Response.json({ access_token: 't', expires_in: 36_000 });
		};

		await start('2027-01-04T06:00:00Z', tenantsFile({ ...REPORT, modules: {} }, REPORT), {
			fetch,
		});

		expect(scopes).toEqual([[...REPORT_SCOPES, MODULES_SCOPE].join(' '), REPORT_SCOPES.join(' ')]);
	});

	test('the modules scope not granted stops the report; once granted the page has the part', async () => {
		const server = reportServer();
		server.addState({ id: 'review', project: 'p1', name: 'In Review', group: 'started' });
		const task = addItem(server, { state: 'todo' });
		const granted = { modules: false };
		const fetch = async (url: string, init: RequestInit) => {
			if (new URL(url).pathname !== '/auth/o/token/') return server.fetch(url, init);
			const scope = new URLSearchParams(String(init.body)).get('scope') ?? '';
			if (scope.split(' ').includes(MODULES_SCOPE) && !granted.modules)
				return Response.json({ error: 'invalid_scope' }, { status: 400 });
			return Response.json({ access_token: 't', expires_in: 36_000 });
		};
		const gh = new FakeGitHub();
		const service = await start('2027-01-04T06:00:00Z', tenantsFile({ ...REPORT, modules: {} }), {
			fetch,
			githubApp: (app) => fakeApp(app, gh),
		});
		expect(service.reportLines()).toEqual([
			{
				event: 'report.failed',
				level: 'error',
				tenant: 'acme',
				week: '2026-12-28',
				reason: 'token',
				status: 400,
			},
		]);
		expect(server.pages.size).toBe(0);

		const webhook = githubRequest(
			'pull_request',
			pullPayload('opened', { title: 'APP-1 the change' }),
			APP_ID,
		);
		await globalThis.fetch(`http://localhost:${service.service.port}/hooks/github`, {
			method: 'POST',
			headers: webhook.headers,
			body: await webhook.arrayBuffer(),
		});
		await service.service.idle();
		expect(server.items.get(task.id)?.state).toBe('review');

		granted.modules = true;
		await service.round();

		const html = [...server.pages.values()].map((page) => page.description_html);
		expect(html).toHaveLength(1);
		expect(html[0]).toContain(en.reportModules);
		expect(service.reportLines().map((line) => line.event)).toEqual([
			'report.failed',
			'report.recovered',
			'report.created',
		]);
	});

	test('scopes Plane has not granted stop the report only; once granted the page is filed', async () => {
		const server = reportServer();
		server.addState({ id: 'review', project: 'p1', name: 'In Review', group: 'started' });
		const task = addItem(server, { state: 'todo' });
		const granted = { report: false };
		const scopes: string[] = [];
		const fetch = async (url: string, init: RequestInit) => {
			if (new URL(url).pathname !== '/auth/o/token/') return server.fetch(url, init);
			const scope = new URLSearchParams(String(init.body)).get('scope') ?? '';
			scopes.push(scope);
			if (scope === REPORT_SCOPES.join(' ') && !granted.report)
				return Response.json({ error: 'invalid_scope' }, { status: 400 });
			return Response.json({ access_token: 't', expires_in: 36_000 });
		};
		const gh = new FakeGitHub();
		const service = await start('2027-01-04T06:00:00Z', tenantsFile(REPORT), {
			fetch,
			githubApp: (app) => fakeApp(app, gh),
		});
		await service.round();
		await service.round();
		const failed = {
			event: 'report.failed',
			level: 'error',
			tenant: 'acme',
			week: '2026-12-28',
			reason: 'token',
			status: 400,
		} as const;
		expect(service.reportLines()).toEqual([failed]);

		const webhook = githubRequest(
			'pull_request',
			pullPayload('opened', { title: 'APP-1 the change' }),
			APP_ID,
		);
		const answer = await globalThis.fetch(`http://localhost:${service.service.port}/hooks/github`, {
			method: 'POST',
			headers: webhook.headers,
			body: await webhook.arrayBuffer(),
		});
		expect(answer.status).toBe(202);
		await service.service.idle();
		expect(server.items.get(task.id)?.state).toBe('review');
		expect(scopes).toContain(PLANE_HOOKS_SCOPES.join(' '));
		expect(PLANE_HOOKS_SCOPES).toHaveLength(10);

		granted.report = true;
		await service.round();
		expect(server.pages.size).toBe(1);
		expect(service.reportLines().map((line) => line.event)).toEqual([
			'report.failed',
			'report.recovered',
			'report.created',
		]);
	});
});
