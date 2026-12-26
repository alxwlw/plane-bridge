import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { path, PlaneApiError } from '@alxwlw/plane-app/http';
import { afterAll, describe, expect, test } from 'bun:test';

import {
	differences,
	type Exchange,
	PlaneServer,
	playback,
	readTape,
	recording,
	sharedDir,
	staged,
	type Tape,
	tapeFile,
} from '../src/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'plane-fake-tape-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { world } = staged(undefined);
const tapeOf = (...exchanges: Exchange[]): Tape => ({
	recorded: { edition: 'Commercial', version: 'v1', at: '2026-12-26' },
	world,
	exchanges,
});
const step = (over: Partial<Exchange>): Exchange => ({
	method: 'GET',
	path: '/projects/p/states/',
	query: {},
	status: 200,
	answer: null,
	...over,
});
const labels = path`/projects/p/labels/`;

/** Why the call got no answer: planeHttp keeps the name of what `fetch` throws. */
async function reason(call: Promise<unknown>): Promise<string | undefined> {
	const error: unknown = await call.then(
		() => null,
		(e: unknown) => e,
	);
	if (!(error instanceof PlaneApiError) || error.status !== 0) throw new Error('it was answered');
	return error.reason;
}

describe('playback', () => {
	test('playback answers in order and refuses another request, naming both', async () => {
		const { http, left } = playback(
			tapeOf(
				step({ path: '/projects/p/labels/', query: { a: '1', b: '2' }, answer: { page: 1 } }),
				step({
					method: 'POST',
					path: '/projects/p/labels/',
					body: { name: 'bug', color: 'red' },
					status: 409,
					answer: { id: 'l' },
				}),
				step({
					method: 'DELETE',
					path: '/projects/p/work-items/i/unarchive/',
					status: 204,
				}),
			),
		);
		expect(await http.request('GET', labels, { query: { b: '2', a: '1' } })).toEqual({
			status: 200,
			body: { page: 1 },
		});
		const recorded = 'recorded POST /projects/p/labels/ {"name":"bug","color":"red"}';
		const refused = async (sent: string, call: Promise<unknown>) =>
			expect(await reason(call)).toBe(`tape step 2: ${recorded}, sent ${sent}`);
		await refused(
			'PATCH /projects/p/labels/ {"name":"bug","color":"red"}',
			http.request('PATCH', labels, { body: { name: 'bug', color: 'red' } }),
		);
		await refused(
			'POST /projects/q/labels/ {"name":"bug","color":"red"}',
			http.request('POST', path`/projects/q/labels/`, { body: { name: 'bug', color: 'red' } }),
		);
		await refused(
			'POST /projects/p/labels/?x=1 {"name":"bug","color":"red"}',
			http.request('POST', labels, { query: { x: '1' }, body: { name: 'bug', color: 'red' } }),
		);
		await refused(
			'POST /projects/p/labels/ {"name":"bug"}',
			http.request('POST', labels, { body: { name: 'bug' } }),
		);
		await refused('POST /projects/p/labels/', http.request('POST', labels));
		expect(left()).toBe(2);
		// The body is compared by value: the order of its keys is another here.
		expect(await http.upsert(labels, { color: 'red', name: 'bug' })).toEqual({
			id: 'l',
			created: false,
		});
		const unarchive = path`/projects/p/work-items/i/unarchive/`;
		expect(await http.request('DELETE', unarchive)).toEqual({ status: 204, body: null });
		expect(left()).toBe(0);
		expect(await reason(http.request('GET', labels))).toBe(
			'tape step 4: recorded nothing, sent GET /projects/p/labels/',
		);
	});

	test('a recorded request that was not sent is left', async () => {
		const { http, left } = playback(
			tapeOf(step({ path: '/projects/p/labels/', answer: [] }), step({}), step({})),
		);
		expect(left()).toBe(3);
		await http.request('GET', labels);
		expect(left()).toBe(2);
	});

	test('a recorded 401 is asked again, as the client asked Plane', async () => {
		const asked = { path: '/projects/p/labels/' };
		const { http, left } = playback(
			tapeOf(step({ ...asked, status: 401 }), step({ ...asked, answer: [] })),
		);
		expect(await http.request('GET', labels)).toEqual({ status: 200, body: [] });
		expect(left()).toBe(0);
	});
});

describe('recording', () => {
	test('every exchange is kept from the workspace API root, and the client gets the answer', async () => {
		const server = new PlaneServer();
		server.addProject({ id: 'p', identifier: 'ENG' });
		const item = server.addItem({ project: 'p', state: 'x' });
		const exchanges: Exchange[] = [];
		const fetch = recording(server.fetch, exchanges);
		const root = 'https://plane.example.com/api/v1/workspaces/acme';
		const post = { method: 'POST', body: '{"name":"bug","color":"red"}' };

		const response = await fetch(`${root}/projects/p/labels/`, post);
		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({ project: 'p', name: 'bug', id: 'fake-l-1' });
		await fetch(`${root}/projects/p/labels/?per_page=100`, {});
		await fetch(`${root}/projects/p/work-items/${item.id}/archive/`, { method: 'POST' });
		item.archived_at = 'then';
		await fetch(`${root}/projects/p/work-items/${item.id}/unarchive/`, { method: 'DELETE' });
		await fetch('https://plane.example.com/auth/o/app-installation/?id=i', {});

		const label = { project: 'p', name: 'bug', id: 'fake-l-1' };
		expect(exchanges).toStrictEqual([
			{
				method: 'POST',
				path: '/projects/p/labels/',
				query: {},
				body: { name: 'bug', color: 'red' },
				status: 201,
				answer: label,
			},
			{
				method: 'GET',
				path: '/projects/p/labels/',
				query: { per_page: '100' },
				status: 200,
				answer: {
					results: [label],
					next_cursor: '100:1:0',
					next_page_results: false,
					total_count: 1,
					count: 1,
				},
			},
			{
				method: 'POST',
				path: `/projects/p/work-items/${item.id}/archive/`,
				query: {},
				status: 400,
				answer: { error_code: 0, error_message: 'refused' },
			},
			{
				method: 'DELETE',
				path: `/projects/p/work-items/${item.id}/unarchive/`,
				query: {},
				status: 204,
				answer: null,
			},
			{
				method: 'GET',
				path: '/auth/o/app-installation/',
				query: { id: 'i' },
				status: 200,
				answer: { id: 'i', app_bot: 'bot-1' },
			},
		]);
	});

	test('an answer that is not JSON is kept as null', async () => {
		const exchanges: Exchange[] = [];
		const page = new Response('<html></html>', { status: 404 });
		const response = await recording(() => Promise.resolve(page), exchanges)('https://p.x/a/', {});
		expect(await response.text()).toBe('<html></html>');
		expect(exchanges).toEqual([
			{ method: 'GET', path: '/a/', query: {}, status: 404, answer: null },
		]);
	});
});

describe('tape files', () => {
	test('a tape is found by the name of its scenario; none is null', () => {
		const file = tapeFile(dir, '(A work item), read by key: twice!');
		expect(file).toBe(join(dir, 'a-work-item-read-by-key-twice.json'));
		expect(readTape(file)).toBeNull();
		const tape = tapeOf(step({ answer: { a: 1 } }));
		writeFileSync(file, JSON.stringify(tape));
		expect(readTape(file)).toEqual(tape);
	});

	test('the tapes of the shared scenarios lie in the package', () => {
		expect(sharedDir).toBe(resolve(import.meta.dir, '../recordings'));
	});
});

describe('differences', () => {
	const states = (...rows: object[]) => step({ answer: { results: rows } });

	test('differences names the scenario, the step and the field of another type', () => {
		const item = (assignee: unknown) =>
			step({
				path: '/projects/p/work-items/i/',
				answer: { assignees: [assignee], labels: [], parent: null },
			});
		const fake = [states({ sequence: 15000 }, { sequence: 25000 }), item('u1')];
		const tape = [states({ sequence: '15000' }, { sequence: '25000' }), item({ id: 'u1' })];
		// Two rows with one wrong field are one line.
		expect(differences('a name', fake, tape)).toEqual([
			'a name step 1 GET /projects/:project/states/: answer.results[0].sequence is number, recorded string',
			'a name step 2 GET /projects/:project/work-items/:item/: answer.assignees[0] is string, recorded object',
		]);
		expect(differences('a name', tape, tape)).toEqual([]);
	});

	test('every kind of a value is told from every other, null too', () => {
		const kinds = { null: null, string: 's', number: 1, boolean: true, array: [], object: {} };
		for (const [mine, value] of Object.entries(kinds))
			for (const [theirs, recorded] of Object.entries(kinds))
				expect(
					differences('n', [step({ answer: { x: value } })], [step({ answer: { x: recorded } })]),
				).toEqual(
					mine === theirs
						? []
						: [`n step 1 GET /projects/:project/states/: answer.x is ${mine}, recorded ${theirs}`],
				);
	});

	test('a field the recording does not have is a difference; one the fake does not have is not', () => {
		const at = 'n step 1 GET /projects/:project/states/:';
		const mine = [states({ id: 'a', colour: 'red' })];
		const theirs = [states({ id: 'b', name: 'Todo' })];
		expect(differences('n', mine, theirs)).toEqual([
			`${at} answer.results[0].colour is not recorded`,
		]);
	});

	test('rows are compared with the fields of all recorded rows, and their number exactly', () => {
		const at = 'n step 1 GET /projects/:project/states/:';
		const tape = [states({ parent: null, tags: [] }, { parent: 'x', tags: ['a'], more: 1 })];
		const alike = [states({ parent: 'y', tags: ['b'], more: 2 }, { parent: null, tags: [] })];
		expect(differences('n', alike, tape)).toEqual([]);
		expect(differences('n', [states({ parent: 1 }, { parent: 'x' })], tape)).toEqual([
			`${at} answer.results[0].parent is number, recorded null or string`,
		]);
		expect(differences('n', [states({ tags: ['a', 'b'] }, { tags: [1] })], tape)).toEqual([
			`${at} answer.results[0].tags has 2 elements, recorded 0 or 1`,
			`${at} answer.results[1].tags[0] is number, recorded string`,
		]);
		const seldom = [states({ tags: null, owner: null }, { tags: ['a'], owner: { id: 'u' } })];
		const often = [states({ tags: ['b'], owner: { id: 'v' } }, { tags: [], owner: { name: '' } })];
		expect(differences('n', often, seldom)).toEqual([
			`${at} answer.results[1].tags has 0 elements, recorded 1`,
			`${at} answer.results[1].owner.name is not recorded`,
		]);
		expect(differences('n', [states({ parent: null })], tape)).toEqual([
			`${at} answer.results has 1 elements, recorded 2`,
		]);
	});

	test('another status or one step more is a difference', () => {
		const at = 'n step 1 GET /projects/:project/states/:';
		const gone = step({ status: 404, answer: { error: 'gone' } });
		// The answers of two statuses are not compared further.
		expect(differences('n', [gone], [step({ answer: {} })])).toEqual([
			`${at} the status is 404, recorded 200`,
		]);
		expect(differences('n', [step({}), step({})], [step({})])).toEqual([
			'n made 2 requests, recorded 1',
		]);
		expect(differences('n', [step({})], [step({}), step({})])).toEqual([
			'n made 1 requests, recorded 2',
		]);
	});

	test('another route is a difference, another id of one route is not', () => {
		expect(differences('n', [step({})], [step({ path: '/projects/q/states/' })])).toEqual([]);
		expect(differences('n', [step({})], [step({ path: '/projects/p/labels/' })])).toEqual([
			'n step 1 GET /projects/:project/states/: recorded GET /projects/:project/labels/',
		]);
		expect(differences('n', [step({})], [step({ method: 'POST' })])).toEqual([
			'n step 1 GET /projects/:project/states/: recorded POST /projects/:project/states/',
		]);
	});
});
