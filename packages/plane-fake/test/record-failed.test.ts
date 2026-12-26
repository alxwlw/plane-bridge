// What a run keeps of a scenario that failed: the answers of Plane, clean, and away from the tapes.
import { path, type PlaneHttp, type PlanePath } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { allowed, foreign } from '../src/clean.ts';
import { rehearsed } from '../src/contract.ts';
import type { Scenario } from '../src/index.ts';
import { ADDRESS, KEY, LivePlane, PRIVATE } from './live-plane.ts';
import { appOf, run } from './record-run.ts';

const labels: Scenario<PlaneHttp>['run'] = async (http, w) => {
	await http.listAll(path`/projects/${w.main}/labels/`);
};
const holds: Scenario<PlaneHttp> = { name: 'labels are listed', run: labels };
const listsLabels = ({ method, path: to }: { method: string; path: string }) =>
	method === 'GET' && to.endsWith('/labels/');
const broken = () => Response.json({ detail: `${KEY} at ${ADDRESS}` }, { status: 500 });

describe('a scenario that fails', () => {
	test('keeps what Plane answered, clean as a tape, and its line says where', async () => {
		const plane = new LivePlane();
		plane.instead = (asked) => (listsLabels(asked) ? broken() : undefined);
		const refused: Scenario<PlaneHttp> = {
			name: 'Members, then labels',
			given: { labels: ['kept-one'] },
			run: async (http, w) => {
				await http.listAll(path`/members/`);
				await labels(http, w);
			},
		};
		const { code, lines, tapes, kept } = await run(plane, { apps: [appOf(refused)] });
		expect(lines.slice(2)).toEqual([
			'failed: Members, then labels: Plane answered 500 to GET /projects/:project/labels/; what Plane answered: /kept/members-then-labels.json',
			'0 of 1 scenarios are recorded',
		]);
		expect([code, tapes.size, kept.size]).toEqual([1, 0, 1]);
		const tape = kept.get('/kept/members-then-labels.json')!;
		expect(tape.recorded.version).toBe('v4.1.0');
		expect(tape.world.id).toEqual({ 'kept-one': expect.stringMatching(/^00000000-/) });
		expect(tape.exchanges.map(({ status }) => status)).toEqual([200, 500]);
		expect(tape.exchanges[0]?.answer).toMatchObject([{ id: tape.world.me, display_name: 'text' }]);
		expect(tape.exchanges[1]).toMatchObject({
			path: `/projects/${tape.world.main}/labels/`,
			answer: { detail: 'text' },
		});
		const { exchanges } = await rehearsed((http) => http, refused);
		expect(foreign(tape, allowed(refused.given, exchanges))).toEqual([]);
		const text = JSON.stringify(tape);
		expect(PRIVATE.filter((word) => text.includes(word))).toEqual([]);
	});

	test('keeps nothing when Plane answered nothing to it, and when it was not set up', async () => {
		for (const [method, end, said] of [
			['GET', '/labels/', 'no answer to GET /projects/:project/labels/: ECONNRESET'],
			['POST', '/labels/', 'no answer to POST /projects/:project/labels/: ECONNRESET'],
		] as const) {
			const plane = new LivePlane();
			plane.instead = (asked) =>
				asked.method === method && asked.path.endsWith(end) ? 'unsent' : undefined;
			const scenario = { ...holds, given: { labels: ['set-up'] } };
			const { lines, kept } = await run(plane, { apps: [appOf(scenario)] });
			expect(lines[2]).toBe(`failed: labels are listed: ${said}`);
			expect(kept.size).toBe(0);
		}
	});

	test('does not stop the run when its answers cannot be cleaned or kept', async () => {
		const plane = new LivePlane();
		plane.instead = ({ path: to }) => (to.includes('%zz') ? broken() : undefined);
		const asksOnPlane = (name: string, to: string): Scenario<PlaneHttp> => ({
			name,
			run: async (http, w) => {
				if (w.identifier === 'MAIN') return;
				await http.request('GET', to as PlanePath);
			},
		});
		const { code, lines, tapes } = await run(plane, {
			apps: [
				appOf(
					asksOnPlane('not cleaned', '/projects/%zz/'),
					asksOnPlane('not kept', '/projects/none/states/'),
					holds,
				),
			],
			keep: () => {
				throw new Error(`no space left for ${KEY}`);
			},
		});
		expect(lines.slice(2)).toEqual([
			'failed: not cleaned: Plane answered 500 to GET /projects/:project/; what Plane answered could not be kept',
			'failed: not kept: Plane answered 403 to GET /projects/:project/states/; what Plane answered could not be kept',
			'recorded: labels are listed',
			'1 of 3 scenarios are recorded',
		]);
		expect([code, tapes.size]).toEqual([1, 1]);
		expect(plane.identifiers()).toEqual(['ROAD']);
	});

	test('is also one whose tape could not be written', async () => {
		const { lines, kept } = await run(new LivePlane(), {
			apps: [appOf(holds)],
			write: () => {
				throw new Error('read-only');
			},
		});
		expect(lines[2]).toBe(
			'failed: labels are listed: broke off; what Plane answered: /kept/labels-are-listed.json',
		);
		expect([...kept.values()].map((tape) => tape.exchanges.length)).toEqual([1]);
	});
});
