import { path, PlaneApiError, type PlanePath } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { idOf, keyOf, PlaneServer, staged } from '../src/index.ts';

const INTAKE = path`/projects/p/intake-issues/`;
const request = (id: string) => path`/projects/p/intake-issues/${id}/`;
const DAY = 24 * 60 * 60 * 1000;

function seeded(): PlaneServer {
	const server = new PlaneServer();
	server.addProject({ id: 'p', identifier: 'ENG', intake_view: true });
	server.addState({ id: 'st-todo', project: 'p', name: 'Todo', group: 'unstarted' });
	server.addState({
		id: 'st-back',
		project: 'p',
		name: 'Backlog',
		group: 'backlog',
		default: true,
	});
	return server;
}

/** The status the call is refused with; the reason when there is no answer. */
async function refused(call: Promise<unknown>): Promise<number | string | undefined> {
	const error: unknown = await call.then(
		() => null,
		(e: unknown) => e,
	);
	if (!(error instanceof PlaneApiError)) throw new Error(`no PlaneApiError: ${String(error)}`);
	return error.status === 0 ? error.reason : error.status;
}

/** Whether the work item is shown: by id, by key, in the list, in the search. */
async function shown(server: PlaneServer, id: string): Promise<unknown[]> {
	const http = server.http();
	const item = server.items.get(id);
	const byId = http.request('GET', path`/projects/p/work-items/${id}/`, { allowed: [404] });
	const byKey = http.request('GET', path`/work-items/${`ENG-${item?.sequence_id}`}/`, {
		allowed: [404],
	});
	const list = await http.listAll(path`/projects/p/work-items/`);
	const found = await http.request('GET', path`/work-items/search/`, {
		query: { search: item?.name ?? '' },
	});
	return [
		(await byId).status,
		(await byKey).status,
		list.some((row) => row.id === id),
		(found.body as { issues: Array<{ id: string }> }).issues.some((row) => row.id === id),
	];
}

const HIDDEN = [404, 404, false, false];
/** A request that is not accepted: there by key, and only so. */
const REQUEST = [404, 200, false, false];
const SHOWN = [200, 200, true, true];

describe('Intake', () => {
	test('a request is filed: 201 with its record and its work item in the triage state', async () => {
		const server = seeded();
		const http = server.http();
		const { status, body } = await http.request('POST', INTAKE, {
			body: { issue: { name: 'filed', description_html: '<p>a <b>b</b></p>', priority: 'low' } },
		});
		expect(status).toBe(201);
		const id = (body as { issue: string }).issue;
		expect(body).toEqual({
			issue: id,
			status: -2,
			duplicate_to: null,
			issue_detail: expect.objectContaining({
				id,
				project: 'p',
				name: 'filed',
				sequence_id: 1,
				priority: 'low',
				description_html: '<p>a <b>b</b></p>',
				description_stripped: 'a b',
				labels: [],
				assignees: [],
				state: { id: expect.any(String), name: 'Triage', group: 'triage' },
			}),
		});
		expect((await http.request('GET', request(id))).body).toEqual(body as object);
		expect(server.intakes.get(id)).toEqual({
			issue: id,
			project: 'p',
			status: -2,
			duplicate_to: null,
			snoozed_till: null,
		});
	});

	test('a request transferred out of its project is in the Intake of neither', async () => {
		const server = seeded();
		server.addProject({ id: 'q', identifier: 'OPS', intake_view: true });
		const { id } = server.addRequest({ project: 'p', name: 'asked' });
		server.decide(id, 1);
		server.transfer(id, 'q');
		const http = server.http();
		expect(await refused(http.request('GET', request(id)))).toBe(404);
		const there = path`/projects/q/intake-issues/${id}/`;
		expect(await refused(http.request('GET', there))).toBe(404);
	});

	test('the triage state of a request is not among the states of the project', async () => {
		const server = seeded();
		server.addRequest({ project: 'p', name: 'asked' });
		const rows = await server.http().listAll(path`/projects/p/states/`);
		expect(rows.map((row) => row.group)).toEqual(['unstarted', 'backlog']);
	});

	test('a request without a description or a priority gets those of Plane', async () => {
		const server = seeded();
		const { body } = await server.http().request('POST', INTAKE, {
			body: { issue: { name: 'bare' } },
		});
		expect((body as { issue_detail: unknown }).issue_detail).toMatchObject({
			description_html: '<p></p>',
			priority: 'none',
		});
	});

	test('a project without Intake and a request without a name are 400, and nothing is made', async () => {
		const server = seeded();
		server.addProject({ id: 'q', identifier: 'OPS' });
		const http = server.http();
		const post = (route: PlanePath, body: Record<string, unknown>) =>
			refused(http.request('POST', route, { body }));
		expect(await post(path`/projects/q/intake-issues/`, { issue: { name: 'n' } })).toBe(400);
		expect(await post(INTAKE, { issue: { name: '' } })).toBe(400);
		expect(await post(INTAKE, {})).toBe(400);
		expect([server.items.size, server.intakes.size]).toEqual([0, 0]);
	});

	test('an unknown field inside issue is refused by name, as one of the body is', async () => {
		const server = seeded();
		const http = server.http();
		const post = (body: Record<string, unknown>) => refused(http.request('POST', INTAKE, { body }));
		expect(await post({ issue: { name: 'n', external_id: 'x' } })).toBe(
			'fake Plane has no field issue.external_id',
		);
		expect(await post({ issue: { name: 'n' }, source: 'x' })).toBe(
			'fake Plane has no field source',
		);
		expect(server.items.size).toBe(0);
	});

	test('a request that is not there is 404: unknown, of another project, its item deleted', async () => {
		const server = seeded();
		server.addProject({ id: 'q', identifier: 'OPS', intake_view: true });
		const item = server.addRequest({ project: 'p' });
		const gone = server.addRequest({ project: 'p' });
		server.items.delete(gone.id);
		const http = server.http();
		const read = (route: PlanePath) => refused(http.request('GET', route));
		expect(await read(request('missing'))).toBe(404);
		expect(await read(path`/projects/q/intake-issues/${item.id}/`)).toBe(404);
		expect(await read(request(gone.id))).toBe(404);
		expect((await http.request('GET', request(item.id))).status).toBe(200);
		server.projects.get('p')!.intake_view = false;
		expect(await read(request(item.id))).toBe(404);
	});

	test('a request whose snooze has run out is 404', async () => {
		const server = seeded();
		const item = server.addRequest({ project: 'p' });
		server.decide(item.id, 0);
		const row = server.intakes.get(item.id)!;
		const left = Date.parse(row.snoozed_till!) - Date.now();
		expect([left > 29 * DAY, left <= 30 * DAY]).toEqual([true, true]);
		const http = server.http();
		expect((await http.request('GET', request(item.id))).body).toMatchObject({ status: 0 });
		row.snoozed_till = new Date(Date.now() - 1000).toISOString();
		expect(await refused(http.request('GET', request(item.id)))).toBe(404);
	});

	test('a request is no work item to any read or edit, and takes comments', async () => {
		const server = seeded();
		const item = server.addRequest({ project: 'p', name: 'waiting' });
		expect(await shown(server, item.id)).toEqual(REQUEST);
		server.decide(item.id, 0);
		expect(await shown(server, item.id)).toEqual(REQUEST);
		const http = server.http();
		const at = path`/projects/p/work-items/${item.id}/`;
		expect(await refused(http.request('PATCH', at, { body: { state: 'st-todo' } }))).toBe(404);
		const comments = path`/projects/p/work-items/${item.id}/comments/`;
		const posted = await http.request('POST', comments, { body: { comment_html: '<p>hi</p>' } });
		expect(posted.status).toBe(201);
		expect((await http.listAll(comments)).map((row) => row.comment_html)).toEqual(['<p>hi</p>']);
	});

	test('accepting moves the work item to the default state, and it is shown', async () => {
		const server = seeded();
		const item = server.addRequest({ project: 'p', name: 'welcome' });
		const before = item.updated_at;
		server.decide(item.id, 1);
		expect([item.state, item.updated_at > before]).toEqual(['st-back', true]);
		expect(server.intakes.get(item.id)).toMatchObject({ status: 1, snoozed_till: null });
		expect(await shown(server, item.id)).toEqual(SHOWN);
	});

	test('a declined and a duplicate request are there by key only, and the duplicate names the original', async () => {
		const server = seeded();
		const original = server.addItem({ project: 'p', name: 'original' });
		const declined = server.addRequest({ project: 'p', name: 'no' });
		const twice = server.addRequest({ project: 'p', name: 'again' });
		server.decide(declined.id, -1);
		server.decide(twice.id, 2, original.id);
		expect(await shown(server, declined.id)).toEqual(REQUEST);
		expect(await shown(server, twice.id)).toEqual(REQUEST);
		const http = server.http();
		expect((await http.request('GET', request(declined.id))).body).toMatchObject({
			status: -1,
			duplicate_to: null,
		});
		expect((await http.request('GET', request(twice.id))).body).toMatchObject({
			status: 2,
			duplicate_to: original.id,
		});
	});

	test('a work item in triage that is no request is not shown by key either', async () => {
		const server = seeded();
		const triage = server.addState({ id: 'st-tri', project: 'p', name: 'Triage', group: 'triage' });
		const item = server.addItem({ project: 'p', name: 'bare', state: triage.id });
		expect(await shown(server, item.id)).toEqual(HIDDEN);
	});

	test('one triage state per project, whatever a request is given', async () => {
		const server = seeded();
		const first = server.addRequest({ project: 'p', state: 'st-todo' });
		const second = server.addRequest({ project: 'p' });
		const triage = [...server.states.values()].filter((s) => s.group === 'triage');
		expect(triage).toHaveLength(1);
		expect([first.state, second.state]).toEqual([triage[0]!.id, triage[0]!.id]);
		server.addProject({ id: 'q', identifier: 'OPS' });
		expect(server.addRequest({ project: 'q' }).state).not.toBe(triage[0]!.id);
	});

	test('a decision the server cannot take throws', () => {
		const server = seeded();
		expect(() => server.decide('missing', 1)).toThrow('fake Plane has no request missing');
		server.addProject({ id: 'q', identifier: 'OPS' });
		const item = server.addRequest({ project: 'q' });
		expect(() => server.decide(item.id, 1)).toThrow('fake Plane has no default state in q');
		expect(server.intakes.get(item.id)?.status).toBe(-2);
		const other = server.addRequest({ project: 'p' });
		expect(() => server.decide(item.id, 2, other.id)).toThrow(
			`fake Plane takes no request as the original: ${other.id}`,
		);
		expect(server.intakes.get(item.id)?.status).toBe(-2);
	});
});

test('a work item that is no request has no record and takes no decision, nor does a deleted one', async () => {
	const server = seeded();
	const plain = server.addItem({ project: 'p' });
	const gone = server.addRequest({ project: 'p' });
	server.items.delete(gone.id);
	expect(await refused(server.http().request('GET', request(plain.id)))).toBe(404);
	for (const id of [plain.id, gone.id])
		expect(() => server.decide(id, -1)).toThrow(`fake Plane has no request ${id}`);
	expect(server.intakes.get(gone.id)?.status).toBe(-2);
});

test('the list of projects says of each whether it has Intake', async () => {
	const server = seeded();
	server.addProject({ id: 'q', identifier: 'OPS' });
	const rows = await server.http().listAll(path`/projects/`);
	expect(rows.map((row) => [row.id, row.intake_view])).toEqual([
		['p', true],
		['q', false],
	]);
});

test('requests given to a scenario are filed into main, labelled and decided', () => {
	const { server, world } = staged({
		labels: ['urgent one'],
		items: [{ ref: 'first', name: 'first' }],
		requests: [
			{ ref: 'again', name: 'said twice', decided: 'duplicate', of: 'first' },
			{ ref: 'waiting', name: 'still waiting', labels: ['urgent one'] },
			{ ref: 'yes', name: 'taken', decided: 'accepted' },
		],
	});
	const item = (ref: string) => server.items.get(idOf(world, ref))!;
	expect([world.main, world.other].map((id) => server.projects.get(id)?.intake_view)).toEqual([
		true,
		false,
	]);
	expect([keyOf(world, 'again'), keyOf(world, 'waiting'), keyOf(world, 'yes')]).toEqual([
		'MAIN-2',
		'MAIN-3',
		'MAIN-4',
	]);
	expect(item('waiting')).toMatchObject({
		project: world.main,
		name: 'still waiting',
		labels: [idOf(world, 'urgent one')],
	});
	expect(
		['again', 'waiting', 'yes'].map((ref) => {
			const row = server.intakes.get(idOf(world, ref));
			return [row?.status, row?.duplicate_to];
		}),
	).toEqual([
		[2, idOf(world, 'first')],
		[-2, null],
		[1, null],
	]);
	expect(item('yes').state).toBe(world.state.backlog);
});
