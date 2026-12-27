// The guards of a run where `record` puts them to work: the fence, the list of what may stay, and the waits.
import { path, type PlaneHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { idOf, type Scenario } from '../src/index.ts';
import { MISSING } from '../src/scenario.ts';
import { LivePlane } from './live-plane.ts';
import { appOf, apps, clock, run } from './record-run.ts';

describe('the guards of a run', () => {
	test('a scenario that writes into a project of others on the live side only is stopped', async () => {
		const plane = new LivePlane();
		const strays: Scenario<PlaneHttp> = {
			name: 'a label is made elsewhere',
			run: async (http, w) => {
				if (w.identifier === 'MAIN') return;
				await http.request('POST', path`/projects/${plane.road}/labels/`, {
					body: { name: 'stray' },
				});
			},
		};
		const { code, lines, tapes } = await run(plane, { apps: [appOf(strays)] });
		expect(plane.asked.filter(({ path: to }) => to.includes(plane.road))).toEqual([]);
		expect(lines.slice(2)).toEqual([
			'failed: a label is made elsewhere: no answer to POST /projects/:project/labels/: a write outside the projects and collections and pages of this run',
			'0 of 1 scenarios are recorded',
		]);
		expect([code, tapes.size]).toEqual([1, 0]);
	});

	test('a page the run made is removed though the pages cannot be listed', async () => {
		const plane = new LivePlane();
		const writes: Scenario<PlaneHttp> = {
			name: 'a page is written',
			given: { collections: [{ ref: 'own', access: 'private' }] },
			run: async (http, w) => {
				const body = { name: 'week', collection_id: idOf(w, 'own') };
				await http.request('POST', path`/pages/`, { body });
				if (w.identifier === 'MAIN') return;
				plane.instead = ({ method, path: to }) =>
					method === 'GET' && to === '/pages/' ? Response.json({}, { status: 500 }) : undefined;
			},
		};
		const { code, lines } = await run(plane, { apps: [appOf(writes)] });
		expect([...plane.server.pages.keys()]).toEqual([]);
		expect(lines.filter((line) => line.includes('pages of collection'))).toHaveLength(1);
		expect(code).toBe(1);
	});

	test('a deleted work item is deleted in its own project, when all that is given is there', async () => {
		const plane = new LivePlane();
		const deleted: Record<string, string> = {};
		const reads: Scenario<PlaneHttp> = {
			name: 'what is deleted is not read',
			given: {
				items: [
					{ ref: 'here', name: 'Deleted here', deleted: true },
					{ ref: 'there', name: 'Deleted there', project: 'other', deleted: true },
					{ ref: 'kept', name: 'Kept' },
				],
				modules: [{ ref: 'module', name: 'With one of them', items: ['here', 'kept'] }],
			},
			run: async (http, w) => {
				for (const [ref, project] of [
					['here', w.main],
					['there', w.other],
				] as const) {
					deleted[ref] = idOf(w, ref);
					const gone = path`/projects/${project}/work-items/${idOf(w, ref)}/`;
					await http.request('GET', gone, { allowed: [403] });
				}
			},
		};
		const { code, tapes } = await run(plane, { apps: [appOf(reads)] });
		expect(code).toBe(0);
		const [main, other] = plane.made;
		const writes = plane.asked.filter(({ method }) => method !== 'GET');
		expect(writes.slice(-5).map(({ method, path: to }) => `${method} ${to}`)).toEqual([
			`POST /projects/${main}/modules/${[...plane.server.modules.keys()].at(-1)}/module-issues/`,
			`DELETE /projects/${main}/work-items/${deleted.here}/`,
			`DELETE /projects/${other}/work-items/${deleted.there}/`,
			`DELETE /projects/${main}/`,
			`DELETE /projects/${other}/`,
		]);
		// A deleted one is of the scenario all the same: what was asked about it stays in the tape.
		const [tape] = [...tapes.values()];
		expect(tape?.exchanges.map(({ status }) => status)).toEqual([403, 403]);
	});

	test('a name read on the live side and sent back does not stay', async () => {
		const searches: Scenario<PlaneHttp> = {
			name: 'the first project is searched for',
			run: async (http) => {
				const [first] = await http.listAll(path`/projects/`);
				await http.request('GET', path`/work-items/search/`, {
					query: { search: String(first?.name) },
				});
			},
		};
		const plane = new LivePlane();
		const { code, tapes } = await run(plane, { apps: [appOf(searches)] });
		expect(code).toBe(0);
		const [tape] = [...tapes.values()];
		expect(plane.asked.map((a) => a.path)).toContain('/work-items/search/');
		expect(tape?.exchanges[1]?.query).toEqual({ search: 'text' });
		expect(JSON.stringify(tape)).not.toContain('Jane');
	});
});

describe('an answer other than the recorded one', () => {
	const unknownComment = `/comments/${MISSING}/`;
	const otherwise: [string, (plane: LivePlane) => void, string][] = [
		[
			'a deleted work item not shown, as an archived one is not',
			(plane) => {
				const gone = new Set<string>();
				plane.instead = ({ method, path: to }) => {
					if (method === 'DELETE' && /\/work-items\/[^/]+\/$/.test(to)) gone.add(to);
					return method === 'GET' && gone.has(to) ? Response.json({}, { status: 404 }) : undefined;
				};
			},
			'an unknown, an archived and a deleted work item are not shown by id',
		],
		[
			'another refusal of the edit of an unknown comment',
			(plane) => {
				plane.instead = ({ method, path: to }) =>
					method === 'PATCH' && to.endsWith(unknownComment)
						? Response.json({}, { status: 400 })
						: undefined;
			},
			'comments are listed newest first and edited',
		],
		[
			'links listed oldest first',
			(plane) => {
				const { links } = plane.server;
				// The route turns round what this gives.
				plane.server.linksOf = (id) =>
					[...links.values()].filter((link) => link.issue === id).toReversed();
			},
			'a link is listed',
		],
	];

	test.each(otherwise)(
		'fails its scenario: %s',
		async (_way, answers, scenario) => {
			const plane = new LivePlane();
			answers(plane);
			const { code, lines } = await run(plane, { apps });
			const failed = lines.filter((line) => line.startsWith('failed'));
			expect(failed.map((line) => line.split(':')[1]?.trim())).toEqual([scenario]);
			expect(code).toBe(1);
		},
		30_000,
	);
});

describe('an answer in an order Plane does not have', () => {
	test('labels of a list row in another order fail no scenario', async () => {
		const plane = new LivePlane();
		const add = plane.server.addItem.bind(plane.server);
		plane.server.addItem = (row) => add({ ...row, labels: row.labels?.toReversed() ?? [] });
		const { code, lines } = await run(plane, { apps });
		expect(lines.filter((line) => line.startsWith('failed'))).toEqual([]);
		expect(code).toBe(0);
	}, 30_000);
});

describe('a stop while Plane says to wait', () => {
	test('ends the wait of the scenario, and the removal keeps its own', async () => {
		const plane = new LivePlane();
		const stop = new AbortController();
		const time = clock();
		const limited = new Set<string>();
		plane.instead = ({ method, path: to }) => {
			const labels = method === 'GET' && to.endsWith('/labels/');
			const removal = method === 'DELETE';
			if (!(labels || removal) || limited.has(`${method} ${to}`)) return undefined;
			limited.add(`${method} ${to}`);
			return new Response(null, { status: 429, headers: { 'Retry-After': labels ? '30' : '5' } });
		};
		const asks: Scenario<PlaneHttp> = {
			name: 'labels are listed',
			run: async (http, w) => {
				await http.listAll(path`/projects/${w.main}/labels/`);
			},
		};
		const { code, lines } = await run(plane, {
			apps: [appOf(asks)],
			stop: stop.signal,
			clock: {
				now: time.now,
				sleep: (ms) => {
					if (ms !== 30_000) return time.sleep(ms);
					// Ctrl-C in a wait that would never end by itself.
					setImmediate(() => stop.abort());
					return new Promise<void>(() => {});
				},
			},
		});
		expect(lines.slice(2)).toEqual([
			'failed: labels are listed: no answer to GET /projects/:project/labels/: stopped',
			'0 of 1 scenarios are recorded',
		]);
		expect(time.slept).toEqual([5000, 5000]);
		expect(plane.identifiers()).toEqual(['ROAD']);
		expect(code).toBe(1);
	});
});
