import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { path, type PlaneHttp, type PlanePath } from '@alxwlw/plane-app/http';
import { afterAll, describe, expect, test } from 'bun:test';

import { overFake, overRecording } from '../src/contract.ts';
import {
	type Given,
	idOf,
	keyOf,
	numberOf,
	refusal,
	type Scenario,
	SOURCE,
	staged,
	type Tape,
	tapeFile,
} from '../src/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'plane-fake-contract-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('staged', () => {
	test('staged seeds what is given and names it', async () => {
		const { server, world: w } = staged({
			labels: ['red', 'blue'],
			items: [
				{ ref: 'top', name: 'Top' },
				{
					ref: 'low',
					name: 'Low',
					state: 'started',
					assigned: true,
					labels: ['blue'],
					parent: 'top',
					start_date: '2026-02-03',
					description_html: '<p>Two <b>words</b></p>',
					external_id: 'ext-1',
				},
				{ ref: 'far', name: 'Far', project: 'other', state: 'unstarted' },
				{ ref: 'old', name: 'Old', state: 'cancelled', archived: true },
			],
			modules: [{ ref: 'm', name: 'Module', items: ['low', 'old'] }],
			relations: [
				{ from: 'top', to: 'low', type: 'blocks' },
				{ from: 'low', to: 'old', type: 'relates' },
			],
		});
		const row = (ref: string) => server.items.get(idOf(w, ref));
		expect([row('top')?.name, row('low')?.name, row('far')?.name, row('old')?.name]).toEqual([
			'Top',
			'Low',
			'Far',
			'Old',
		]);
		expect(server.labels.get(idOf(w, 'blue'))).toMatchObject({ project: w.main, name: 'blue' });
		expect(server.labels.get(idOf(w, 'red'))).toMatchObject({ project: w.main, name: 'red' });
		expect(row('top')).toMatchObject({
			project: w.main,
			state: w.state.backlog,
			assignees: [],
			labels: [],
			parent: null,
			start_date: null,
			description_html: '<p></p>',
			description_stripped: '',
			external_source: null,
			external_id: null,
			archived_at: null,
		});
		expect(row('low')).toMatchObject({
			project: w.main,
			state: w.state.started,
			assignees: [w.me],
			labels: [idOf(w, 'blue')],
			parent: idOf(w, 'top'),
			start_date: '2026-02-03',
			description_html: '<p>Two <b>words</b></p>',
			description_stripped: 'Two words',
			external_source: SOURCE,
			external_id: 'ext-1',
			archived_at: null,
		});
		const farState = server.states.get(row('far')?.state ?? '');
		expect(farState).toMatchObject({ project: w.other, group: 'unstarted' });
		expect(row('far')?.project).toBe(w.other);
		expect(row('old')).toMatchObject({ state: w.state.cancelled });
		expect(row('old')?.archived_at).toMatch(/^2026-/);
		expect(row('old')!.updated_at > row('old')!.archived_at!).toBe(true);
		expect(server.modules.get(idOf(w, 'm'))).toMatchObject({
			project: w.main,
			name: 'Module',
			items: [idOf(w, 'low'), idOf(w, 'old')],
		});
		expect(server.relations).toEqual([
			{ from: idOf(w, 'top'), to: idOf(w, 'low'), type: 'blocks' },
			{ from: idOf(w, 'low'), to: idOf(w, 'old'), type: 'relates' },
		]);
		// The key finds the work item it is named after.
		const found = await server.http().request('GET', path`/work-items/${keyOf(w, 'low')}/`);
		expect(found.body).toMatchObject({ id: idOf(w, 'low'), sequence_id: numberOf(w, 'low') });
		expect(keyOf(w, 'far')).not.toStartWith(`${w.identifier}-`);
	});

	test('a module has the status given to it, one without is in the backlog', () => {
		const { server, world: w } = staged({
			modules: [
				{ ref: 'run', name: 'Running', status: 'in-progress', items: [] },
				{ ref: 'plain', name: 'Plain', items: [] },
			],
		});
		const status = (ref: string) => server.modules.get(idOf(w, ref))?.status;
		expect([status('run'), status('plain')]).toEqual(['in-progress', 'backlog']);
	});

	test('a world given nothing has two new projects, their states and the member behind the requests', async () => {
		const { server, world: w } = staged(undefined);
		expect(w.id).toEqual({});
		expect(w.key).toEqual({});
		expect([...server.projects.keys()]).toEqual([w.main, w.other]);
		expect(server.projects.get(w.main)?.identifier).toBe(w.identifier);
		expect(server.projects.get(w.other)?.identifier).not.toBe(w.identifier);
		for (const project of [w.main, w.other]) {
			const rows = [...server.states.values()].filter((s) => s.project === project);
			expect(rows.map((s) => [s.name, s.group, s.sequence, s.default])).toEqual([
				['Backlog', 'backlog', 15_000, true],
				['Todo', 'unstarted', 25_000, false],
				['In Progress', 'started', 35_000, false],
				['Done', 'completed', 45_000, false],
				['Cancelled', 'cancelled', 55_000, false],
			]);
		}
		for (const [group, id] of Object.entries(w.state))
			expect(server.states.get(id)).toMatchObject({ project: w.main, group });
		expect(Object.keys(w.state)).toHaveLength(5);
		expect([...server.members.keys()]).toEqual([w.me]);
		expect(server.members.get(w.me)?.avatar_url).toMatch(/^https:/);
		expect(server.botId).toBe(w.me);
		expect(server.items.size).toBe(0);
		expect(w.missing).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	test('a deleted work item is named and not there, and its number is not given again', async () => {
		const { server, world: w } = staged({
			items: [
				{ ref: 'first', name: 'First' },
				{ ref: 'gone', name: 'Gone', deleted: true },
				{ ref: 'next', name: 'Next' },
				{ ref: 'last', name: 'Last', deleted: true },
			],
		});
		expect([...server.items.values()].map((row) => row.name)).toEqual(['First', 'Next']);
		expect(['first', 'gone', 'next', 'last'].map((ref) => numberOf(w, ref))).toEqual([1, 2, 3, 4]);
		expect(new Set(Object.values(w.id)).size).toBe(4);
		const http = server.http();
		const status = async (route: PlanePath) =>
			(await http.request('GET', route, { allowed: [403, 404] })).status;
		expect(await status(path`/projects/${w.main}/work-items/${idOf(w, 'gone')}/`)).toBe(403);
		expect(await status(path`/work-items/${keyOf(w, 'gone')}/`)).toBe(404);
		// One made later does not answer to the key of the deleted one.
		await http.upsert(path`/projects/${w.main}/work-items/`, { name: 'Later' });
		expect(await status(path`/work-items/${keyOf(w, 'last')}/`)).toBe(404);
		expect(server.createdItems[0]?.sequence_id).toBe(5);
	});

	test('a name given twice, a ref nothing has and an archived open item are refused', () => {
		const refused = (given: Given, message: string) =>
			expect(() => staged(given)).toThrow(new Error(message));
		const item = { ref: 'a', name: 'A' };
		refused({ labels: ['a'], items: [item] }, 'the scenario is given a twice');
		refused(
			{
				items: [
					{ ...item, parent: 'b' },
					{ ref: 'b', name: 'B' },
				],
			},
			'the scenario is given no b',
		);
		refused({ items: [{ ...item, labels: ['red'] }] }, 'the scenario is given no red');
		refused(
			{ items: [{ ...item, state: 'started', archived: true }] },
			'Plane archives a closed work item only: a',
		);
		refused({ items: [{ ...item, archived: true }] }, 'Plane archives a closed work item only: a');
		refused(
			{ items: [{ ...item, state: 'completed', archived: true, deleted: true }] },
			'a work item is archived or deleted, not both: a',
		);
		expect(() => keyOf(staged(undefined).world, 'x')).toThrow('the scenario is given no x');
	});
});

const labelsOf = (http: PlaneHttp) => ({
	list: (project: string) => http.listAll(path`/projects/${project}/labels/`),
});
type Labels = ReturnType<typeof labelsOf>;

const reads: Scenario<Labels> = {
	name: 'the label is read',
	given: { labels: ['red'] },
	run: async (client, w) => {
		expect((await client.list(w.main)).map((row) => row.id)).toEqual([idOf(w, 'red')]);
	},
};

/** What Plane would have answered to `reads`: other ids, one more field. */
function tape(over: { extra?: boolean } = {}): Tape {
	const { world } = staged(undefined);
	const row = { id: 'L', name: 'red', project: 'P', color: '#fff' };
	const list = {
		method: 'GET',
		path: '/projects/P/labels/',
		query: { per_page: '100' },
		status: 200,
		answer: {
			results: [row],
			next_cursor: '100:1:0',
			next_page_results: false,
			total_count: 1,
			count: 1,
		},
	};
	return {
		recorded: { edition: 'Commercial', version: 'v1', at: '2026-12-26' },
		world: { ...world, main: 'P', id: { red: 'L' } },
		exchanges: over.extra === true ? [list, list] : [list],
	};
}

/** The message the run fails with; null when it passes. */
const failure = (run: Promise<void>): Promise<string | null> =>
	run.then(
		() => null,
		(e: unknown) => String(e),
	);

describe('contract', () => {
	test('over the fake: the assertions run, then the answers are those of the tape', async () => {
		expect(await failure(overFake(labelsOf, reads, null))).toBeNull();
		expect(await failure(overFake(labelsOf, reads, tape()))).toBeNull();
		const wrong = tape();
		wrong.exchanges[0]!.status = 201;
		expect(await failure(overFake(labelsOf, reads, wrong))).toContain(
			'the label is read step 1 GET /projects/:project/labels/: the status is 200, recorded 201',
		);
		const asserts = { ...reads, given: { labels: ['red', 'blue'] } };
		expect(await failure(overFake(labelsOf, asserts, null))).toContain('fake-l-2');
	});

	test('over the recording: the world of the tape, and every recorded request is sent', async () => {
		expect(await failure(overRecording(labelsOf, reads, tape()))).toBeNull();
		expect(await failure(overRecording(labelsOf, reads, tape({ extra: true })))).toContain(
			'recorded requests the client did not send',
		);
		const wrong = tape();
		wrong.world.id.red = 'other';
		expect(await failure(overRecording(labelsOf, reads, wrong))).toContain('other');
	});

	test('every scenario is two tests; without a tape the second one fails and says how to record', async () => {
		writeFileSync(tapeFile(dir, reads.name), JSON.stringify(tape()));
		// Only playing it tells that the client asks for another project than the recorded one.
		const moved = tape();
		moved.world.main = 'Q';
		writeFileSync(tapeFile(dir, 'recorded elsewhere'), JSON.stringify(moved));
		const src = JSON.stringify(join(import.meta.dir, '../src/contract.ts'));
		writeFileSync(
			join(dir, 'sets.test.ts'),
			`import { contract } from ${src};
const run = async (client, w) => void (await client.listAll('/projects/' + w.main + '/labels/'));
const given = { labels: ['red'] };
contract((http) => http, [
	{ dir: import.meta.dir, scenarios: [{ name: ${JSON.stringify(reads.name)}, given, run }, { name: 'a new one', given, run }, { name: 'recorded elsewhere', given, run }] },
	{ dir: import.meta.dir + '/none', scenarios: [{ name: 'one of an unrecorded set', given, run }] },
]);
`,
		);
		const report = join(dir, 'report.xml');
		const child = Bun.spawn(
			[
				process.execPath,
				'test',
				'./sets.test.ts',
				'--reporter=junit',
				`--reporter-outfile=${report}`,
			],
			{ cwd: dir, stdout: 'ignore', stderr: 'pipe' },
		);
		const [code, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(code).toBe(1);
		const xml = await Bun.file(report).text();
		const cases = xml.split('<testcase ').slice(1);
		expect(
			cases.map((one) => [
				/name="([^"]*)"/.exec(one)?.[1],
				one.includes('<failure'),
				one.includes('<skipped'),
			]),
		).toEqual([
			['the label is read over the fake', false, false],
			['the label is read over the recording', false, false],
			['a new one over the fake', false, false],
			['a new one over the recording', true, false],
			['recorded elsewhere over the fake', false, false],
			['recorded elsewhere over the recording', true, false],
			['one of an unrecorded set over the fake', false, false],
			['one of an unrecorded set over the recording', true, false],
		]);
		const how =
			'not recorded: run `bun packages/plane-fake/scripts/record.ts` with PLANE_FAKE_URL, PLANE_FAKE_WORKSPACE and PLANE_FAKE_API_KEY set, then oxfmt over the tapes';
		expect(output.split(`error: ${how}`)).toHaveLength(3);
		expect(output).toContain('tape step 1: recorded GET /projects/P/labels/?per_page=100, sent');
	}, 60_000);
});

describe('refusal', () => {
	test('it is the status Plane refused with, and nothing else', async () => {
		const http = staged(undefined).server.http();
		expect(await refusal(http.request('GET', path`/work-items/NONE-1/`))).toBe(404);
		expect(await refusal(http.request('GET', path`/projects/none/states/`))).toBe(403);
		const failed = (call: Promise<unknown>) => refusal(call).then(String, String);
		expect(await failed(http.request('GET', path`/projects/`))).toContain('was not refused');
		expect(await failed(http.request('GET', path`/nothing/`))).toContain(
			'fake Plane has no route GET /nothing/',
		);
		expect(await failed(Promise.reject(new Error('another')))).toBe('Error: another');
	});
});
