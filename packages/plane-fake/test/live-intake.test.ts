// The recorder and Intake: what it asks of a live Plane to set the stage of `requests`, over the stand-in.
import { path, type PlaneHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { type Given, idOf, keyOf, type Scenario } from '../src/index.ts';
import { fenced, liveStage, patient } from '../src/live.ts';
import { DECIDED } from '../src/scenario.ts';
import { httpOver } from '../src/server.ts';
import { ADDRESS, KEY, LivePlane, SLUG } from './live-plane.ts';
import { appOf, apps, clock, run } from './record-run.ts';

const DAY = 24 * 60 * 60 * 1000;

const given: Given = {
	labels: ['urgent one'],
	items: [{ ref: 'original', name: 'the original' }],
	requests: [
		{ ref: 'waiting', name: 'still waiting', labels: ['urgent one'] },
		{ ref: 'yes', name: 'taken', decided: 'accepted' },
		{ ref: 'no', name: 'refused', decided: 'declined' },
		{ ref: 'later', name: 'put off', decided: 'snoozed' },
		{ ref: 'again', name: 'said twice', decided: 'duplicate', of: 'original' },
	],
};

/** A stage over the stand-in behind the fence of the recorder, which lets through only what `mine` names. */
async function staged() {
	const plane = new LivePlane();
	const mine = new Set<string>();
	const fetch = fenced(patient(plane.fetch, clock()), mine);
	const http = httpOver((input, init) => {
		const headers = { ...(init.headers as Record<string, string>), 'X-API-Key': KEY };
		const url = input.replace('http://plane.fake', ADDRESS).replace('/fake/', `/${SLUG}/`);
		return fetch(url, { ...init, headers });
	});
	const stage = await liveStage(http, { made: (id) => mine.add(id) });
	return { plane, stage };
}

describe('the stage of requests', () => {
	test('Intake is switched on for main only, right after it is made', async () => {
		const { plane } = await staged();
		const [main, other] = plane.made;
		const writes = plane.asked.filter(({ method }) => method !== 'GET');
		expect(writes.map(({ method, path: to, body }) => [method, to, body])).toEqual([
			['POST', '/projects/', expect.objectContaining({ identifier: 'ZZFAKE' })],
			['PATCH', `/projects/${main}/`, { intake_view: true }],
			['POST', '/projects/', expect.objectContaining({ identifier: 'ZZFAKEB' })],
		]);
		expect(plane.server.projects.get(main!)?.intake_view).toBe(true);
		expect(plane.server.projects.get(other!)?.intake_view).toBe(false);
	});

	test('a request is filed, labelled and decided, every write inside the projects of the run', async () => {
		const { plane, stage } = await staged();
		const before = plane.asked.length;
		const world = await stage.arrange(given);
		const [main] = plane.made;
		const writes = plane.asked.slice(before).filter(({ method }) => method !== 'GET');
		expect(writes.filter(({ path: to }) => !to.startsWith(`/projects/${main}/`))).toEqual([]);
		const id = (ref: string) => idOf(world, ref);
		const at = (ref: string) => `/projects/${main}/intake-issues/${id(ref)}/`;
		const status = (ref: string) => `${at(ref)}status/`;
		const patches = writes.filter(({ method }) => method === 'PATCH');
		expect(patches.map(({ path: to, body }) => [to, body])).toEqual([
			[at('waiting'), { issue: { labels: [id('urgent one')] } }],
			[status('yes'), { status: DECIDED.accepted }],
			[status('no'), { status: DECIDED.declined }],
			[status('later'), { status: DECIDED.snoozed, snoozed_till: expect.any(String) }],
			[status('again'), { status: DECIDED.duplicate, duplicate_to: id('original') }],
		]);
		const till = Date.parse(String(patches[3]!.body.snoozed_till)) - Date.now();
		expect([till > 29 * DAY, till <= 30 * DAY]).toEqual([true, true]);
		expect(
			writes.filter(({ path: to }) => to.endsWith('/intake-issues/')).map((w) => w.body),
		).toEqual(given.requests!.map(({ name }) => ({ issue: { name } })));

		const { server } = plane;
		for (const { ref, name } of given.requests!) {
			const row = server.items.get(id(ref))!;
			expect([row.name, keyOf(world, ref)]).toEqual([name, `ZZFAKE-${row.sequence_id}`]);
		}
		expect(server.items.get(id('waiting'))?.labels).toEqual([id('urgent one')]);
		expect(server.states.get(server.items.get(id('yes'))!.state)?.group).toBe('backlog');
		expect([...server.intakes.values()].map((r) => [r.status, r.duplicate_to])).toEqual([
			[-2, null],
			[1, null],
			[-1, null],
			[0, null],
			[2, id('original')],
		]);
	});

	test('the stand-in refuses a decision on the plain PATCH, as a live Plane does', async () => {
		const { plane, stage } = await staged();
		const world = await stage.arrange({ requests: [{ ref: 'w', name: 'still waiting' }] });
		const [main] = plane.made;
		const at = `${ADDRESS}/api/v1/workspaces/${SLUG}/projects/${main}/intake-issues/${idOf(world, 'w')}/`;
		for (const body of [{ status: -1 }, { duplicate_to: null }, { snoozed_till: null }]) {
			const response = await plane.fetch(at, {
				method: 'PATCH',
				headers: { 'X-API-Key': KEY },
				body: JSON.stringify(body),
			});
			expect([Object.keys(body)[0], response.status]).toEqual([Object.keys(body)[0], 400]);
		}
		expect(plane.server.intakes.get(idOf(world, 'w'))?.status).toBe(-2);
	});

	test('a request the scenario files is its own: what it reads of it stays in the tape', async () => {
		const files: Scenario<PlaneHttp> = {
			name: 'a request is filed and read',
			run: async (http, w) => {
				const intake = path`/projects/${w.main}/intake-issues/`;
				const { body } = await http.request('POST', intake, { body: { issue: { name: 'own' } } });
				const { issue } = body as { issue: string };
				await http.request('GET', path`/projects/${w.main}/intake-issues/${issue}/`);
			},
		};
		const { code, tapes } = await run(new LivePlane(), { apps: [appOf(files)] });
		expect(code).toBe(0);
		const [tape] = [...tapes.values()];
		expect(tape?.exchanges.map(({ method, status }) => [method, status])).toEqual([
			['POST', 201],
			['GET', 200],
		]);
		expect(tape?.exchanges[1]?.answer).toMatchObject({ status: -2 });
	});
});

// The scenarios of an application that read a work item without saying what the answer is.
describe('a read that is only observed', () => {
	const observing = ['a request is declined', 'a request is snoozed', 'a request is a duplicate'];
	/** One of them alone, as the recorder takes it, with every read of a work item answered by `answer`. */
	async function recorded(name: string, answer?: () => Response) {
		const app = apps.find(({ sets }) =>
			sets.some(({ scenarios }) => scenarios.some((s) => s.name === name)),
		)!;
		const scenarios = app.sets.flatMap((set) => set.scenarios).filter((s) => s.name === name);
		const plane = new LivePlane();
		if (answer)
			plane.instead = ({ method, path: to }) =>
				method === 'GET' && to.includes('/work-items/') ? answer() : undefined;
		const only = { client: app.client, sets: [{ dir: 'recordings', scenarios }] };
		const { code, tapes } = await run(plane, { apps: [only] });
		const reads = [...tapes.values()]
			.flatMap((tape) => tape.exchanges)
			.filter(({ path: to }) => to.includes('/work-items/'))
			.map(({ path: to, status }) => [to.startsWith('/work-items/') ? 'by key' : 'by id', status]);
		return { code, reads };
	}
	const both = (byId: number, byKey: number) => [
		['by id', byId],
		['by key', byKey],
	];

	test('over the stand-in it is in the tape, by key hidden and by key shown', async () => {
		const [declined, snoozed, duplicate] = observing as [string, string, string];
		expect(await recorded(declined)).toEqual({ code: 0, reads: both(404, 404) });
		expect(await recorded(snoozed)).toEqual({ code: 0, reads: both(404, 200) });
		expect(await recorded(duplicate)).toEqual({ code: 0, reads: both(404, 404) });
	});

	test('it is recorded whichever way Plane answers, also with a work item no client can read', async () => {
		for (const name of observing)
			for (const status of [200, 404]) {
				const got = await recorded(name, () => Response.json({}, { status }));
				expect([name, got]).toEqual([name, { code: 0, reads: both(status, status) }]);
			}
	});

	test('another refusal fails the scenario', async () => {
		for (const name of observing)
			expect((await recorded(name, () => Response.json({}, { status: 500 }))).code).toBe(1);
	});
});
