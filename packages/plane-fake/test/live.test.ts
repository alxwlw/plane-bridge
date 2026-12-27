import { path, PlaneApiError, type PlaneHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { type App, takesOf } from '../scripts/record.ts';
import { allowed, foreign } from '../src/clean.ts';
import { overRecording, rehearsed } from '../src/contract.ts';
import { differences, idOf, type Scenario, type Tape, tapeFile } from '../src/index.ts';
import { failure, fenced, liveStage, patient, until } from '../src/live.ts';
import { httpOver } from '../src/server.ts';
import { ADDRESS, type Asked, KEY, LivePlane, PRIVATE, SLUG } from './live-plane.ts';
import { appOf, apps, clock, run } from './record-run.ts';

const listed: Scenario<PlaneHttp> = {
	name: 'one label is listed',
	given: { labels: ['listed'] },
	run: async (http, w) => {
		const rows = await http.listAll(path`/projects/${w.main}/labels/`);
		expect(rows.map((row) => row.id)).toContain(idOf(w, 'listed'));
	},
};
const written: Scenario<PlaneHttp> = {
	name: 'one label is made',
	run: async (http, w) => {
		await http.request('POST', path`/projects/${w.main}/labels/`, { body: { name: 'made' } });
	},
};
const small = [appOf(listed, written)];
const names = (tapes: Map<string, Tape>) => [...tapes.keys()].map((file) => file.split('/').at(-1));
const refused = (status: number) => Response.json({ detail: `${KEY} at ${ADDRESS}` }, { status });

describe('a run', () => {
	// The files a run has to write, counted from what the applications export: a shared scenario has one for all.
	const perApp = apps.map(({ sets }) =>
		sets.flatMap(({ dir, scenarios }) => scenarios.map(({ name }) => tapeFile(dir, name))),
	);
	const tapeCount = new Set(perApp.flat()).size;
	const orders = { 'by name': apps, 'the other way round': apps.toReversed() };
	for (const [order, ordered] of Object.entries(orders)) {
		test(`a run records every scenario and its tape plays back, the apps ${order}`, async () => {
			expect(apps.length).toBeGreaterThan(0);
			expect(perApp.filter((tapes) => tapes.length === 0)).toEqual([]);
			const plane = new LivePlane();
			const { code, lines, tapes } = await run(plane, { apps: ordered });
			expect(lines.filter((line) => !/^(?:recorded:|made the project) /.test(line))).toEqual([
				`${tapeCount} of ${tapeCount} scenarios are recorded`,
			]);
			expect(code).toBe(0);
			expect(plane.identifiers()).toEqual(['ROAD']);

			const problems: string[] = [];
			let plays = 0;
			for (const { client, sets } of ordered)
				for (const { dir: home, scenarios } of sets)
					for (const scenario of scenarios) {
						const tape = tapes.get(tapeFile(home, scenario.name));
						if (tape === undefined) throw new Error(`no tape of ${scenario.name}`);
						await overRecording(client, scenario, tape);
						const { exchanges } = await rehearsed(client, scenario);
						problems.push(...differences(scenario.name, exchanges, tape.exchanges));
						problems.push(...foreign(tape, allowed(scenario.given, exchanges)));
						expect(tape.recorded).toEqual({
							edition: 'PLANE_COMMERCIAL',
							version: 'v4.1.0',
							at: new Date().toISOString().slice(0, 10),
						});
						plays++;
					}
			expect(problems).toEqual([]);
			// The scenarios as the applications list them, a shared one once for each that has it. A literal on purpose: a
			// shared one dropped from the `sets` of an application, or one listed twice, shows nowhere else.
			expect(plays).toBe(65);
			const text = JSON.stringify([...tapes.values()]);
			expect(PRIVATE.filter((word) => text.includes(word))).toEqual([]);
		});
	}

	test('no request touches a project the run did not make', async () => {
		const plane = new LivePlane();
		await run(plane);
		const [main, other] = plane.made;
		const writes = plane.asked.filter(({ method }) => method !== 'GET');
		expect(writes.length).toBeGreaterThan(100);
		// The writes of the wiki are held by test/live-wiki.test.ts.
		const outside = writes.filter(
			({ method, path: to }) =>
				!/^\/(?:collections|pages)\//.test(to) &&
				!(method === 'POST' && to === '/projects/') &&
				!to.startsWith(`/projects/${main}/`) &&
				!to.startsWith(`/projects/${other}/`),
		);
		expect(outside).toEqual([]);
		expect(plane.asked.filter(({ path: to }) => to.includes(plane.road))).toEqual([]);
		// Private, and with the modules a new project may have switched off.
		const made = writes.filter(({ path: to }) => to === '/projects/').map(({ body }) => body);
		expect(made).toEqual([
			{ name: 'ZZFAKE', identifier: 'ZZFAKE', network: 0, module_view: true },
			{ name: 'ZZFAKEB', identifier: 'ZZFAKEB', network: 0, module_view: true },
		]);
		const labels = writes.filter(({ path: to }) => to.endsWith('/labels/'));
		expect(labels.map(({ body }) => /^#[0-9a-f]{6}$/.test(String(body.color)))).not.toContain(
			false,
		);
	});

	test('at most 40 requests start within a minute', async () => {
		const plane = new LivePlane();
		const time = clock();
		const starts: number[] = [];
		const { code } = await run(plane, {
			clock: time,
			fetch: (input, init) => {
				starts.push(time.now());
				return plane.fetch(input, init);
			},
		});
		expect(code).toBe(0);
		const spans = starts.slice(40).map((at, i) => at - starts[i]!);
		expect(spans.length).toBeGreaterThan(100);
		expect(Math.min(...spans)).toBe(60_000);
	});

	test('what a scenario only reads does not become its own', async () => {
		const plane = new LivePlane();
		const reads: Scenario<PlaneHttp> = {
			name: 'a work item of others is read',
			run: async (http, w) => {
				// The fake has no such work item.
				await http.request('GET', path`/work-items/ROAD-7/`, { allowed: [404] });
				await http.request('GET', path`/work-items/search/`, { query: { search: 'quetzal' } });
				await http.request('GET', path`/members/`);
				await http.request('POST', path`/projects/${w.main}/labels/`, { body: { name: 'mute' } });
			},
		};
		// Plane may make a thing and say nothing of it: it has no id then, and a row without one is not it.
		plane.instead = ({ method, path: to }) => {
			if (to === '/members/') return Response.json([{ id: null, name: 'Jane' }]);
			return method === 'POST' && to.endsWith('/labels/')
				? new Response(null, { status: 201 })
				: undefined;
		};
		const { code, tapes } = await run(plane, { apps: [appOf(reads)] });
		expect(code).toBe(0);
		const [tape] = [...tapes.values()];
		expect(tape?.exchanges.map(({ status }) => status)).toEqual([200, 200, 200, 201]);
		expect(tape?.exchanges[1]?.answer).toEqual({ detail: 'text', issues: [] });
		expect(tape?.exchanges[2]?.answer).toEqual([]);
	});

	test('a new project with a sixth state is recorded with it', async () => {
		const plane = new LivePlane();
		plane.sixth = true;
		const { code, tapes } = await run(plane);
		expect(code).toBe(0);
		const [app] = apps;
		const [{ dir: home, scenarios } = { dir: '', scenarios: [] }] = app!.sets;
		const scenario = scenarios.find(({ name }) => name.includes('state of every group'))!;
		const tape = tapes.get(tapeFile(home, scenario.name))!;
		await overRecording(app!.client, scenario, tape);
		const page = tape.exchanges[0]!.answer as { results: Array<Record<string, unknown>> };
		expect(page.results.map((row) => [row.name, row.group]).at(-1)).toEqual([
			'In Progress',
			'started',
		]);
		expect(page.results).toHaveLength(6);
	});
});

describe('when something fails', () => {
	test('a failure in the middle still removes both projects', async () => {
		const plane = new LivePlane();
		plane.instead = (_asked, nth) => (nth === 6 ? refused(500) : undefined);
		const { code, lines, tapes } = await run(plane);
		expect(plane.asked[5]).toMatchObject({
			method: 'GET',
			path: `/projects/${plane.made[0]}/states/`,
		});
		expect(code).toBe(1);
		expect(plane.made).toHaveLength(1);
		expect(plane.identifiers()).toEqual(['ROAD']);
		expect(tapes.size).toBe(0);
		expect(lines).toEqual([
			`made the project ${plane.made[0]}`,
			'not recorded: Plane answered 500 to GET /projects/:project/states/',
		]);
	});

	// Every request of a short run in turn: refused, and answered by nobody after Plane has done it.
	for (const [kind, answer] of [
		['refused', () => refused(403)],
		['lost', () => 'lost' as const],
	] as const)
		test(`no project stays unnamed, whichever request is ${kind}`, async () => {
			const whole = new LivePlane();
			expect((await run(whole, { apps: small })).code).toBe(0);
			const steps = whole.asked.length;
			expect(steps).toBeGreaterThan(10);
			for (let broken = 1; broken <= steps; broken++) {
				const plane = new LivePlane();
				plane.instead = (_asked, nth) => (nth === broken ? answer() : undefined);
				const { code, lines, tapes } = await run(plane, { apps: small });
				const left = plane.made.filter((id) => plane.server.projects.has(id));
				const said = lines.filter((line) => line.startsWith('MAY BE LEFT'));
				expect([broken, said.length]).toEqual([broken, left.length]);
				for (const id of left) expect(said.join()).toContain(id);
				expect([broken, code]).toEqual([broken, tapes.size === 2 && left.length === 0 ? 0 : 1]);
				// One more request may be sent only to remove, or to look: a write is never repeated.
				const posts = plane.asked.filter(({ method }) => method === 'POST');
				const texts = posts.map(({ path: to, body }) => `${to} ${JSON.stringify(body)}`);
				expect(new Set(texts).size).toBe(texts.length);
			}
		});

	const making = ({ method, path: to }: Asked) => method === 'POST' && to === '/projects/';
	const listing = ({ method, path: to }: Asked) => method === 'GET' && to === '/projects/';
	type Doubt = [string, string[], (asked: Asked, made: boolean) => Response | 'unsent' | undefined];
	const doubts: Doubt[] = [
		['nobody answers and it is not listed', ['ZZFAKE'], (a) => (making(a) ? 'unsent' : undefined)],
		[
			'the answer has no id and it is not listed',
			['ZZFAKE'],
			(a) => (making(a) ? Response.json({}, { status: 201 }) : undefined),
		],
		[
			'the answer is a refusal and the list is refused too',
			['ZZFAKE'],
			(a, made) => (making(a) || (made && listing(a)) ? refused(400) : undefined),
		],
		[
			'it is listed without an id',
			['ZZFAKE'],
			(a, made) =>
				making(a)
					? refused(500)
					: made && listing(a)
						? Response.json([{ identifier: 'ZZFAKE' }])
						: undefined,
		],
		[
			'the answer is a refusal and it is not listed',
			[],
			(a) => (making(a) ? refused(400) : undefined),
		],
		...[500, 502, 504].map((status): Doubt => [
			`the answer is ${status} and it is not listed`,
			['ZZFAKE'],
			(a) => (making(a) ? refused(status) : undefined),
		]),
		[
			'the answer is a gateway error and it is listed',
			['theirs'],
			(a, made) =>
				making(a)
					? refused(504)
					: made && listing(a)
						? Response.json([{ id: 'theirs', identifier: 'ZZFAKE' }])
						: undefined,
		],
		[
			'the answer is a refusal and the identifier is listed',
			[],
			(a, made) =>
				making(a)
					? refused(409)
					: made && listing(a)
						? Response.json([{ id: 'theirs', identifier: 'ZZFAKE' }])
						: undefined,
		],
		[
			'the answer names another identifier',
			[],
			(a) =>
				making(a)
					? Response.json({ id: 'theirs', identifier: 'SECRET' }, { status: 201 })
					: undefined,
		],
		[
			'the answer is no creation and it is not listed',
			[],
			(a) => (making(a) ? Response.json({ id: 'another', identifier: 'ZZFAKE' }) : undefined),
		],
	];
	for (const [when, left, instead] of doubts)
		test(`a project Plane may have made is ${left.length > 0 ? 'named' : 'not named'}: ${when}`, async () => {
			const plane = new LivePlane();
			plane.instead = (asked) => instead(asked, plane.asked.some(making));
			const { code, lines } = await run(plane, { apps: small });
			expect(code).toBe(1);
			expect(lines.slice(1)).toEqual(
				left.map((id) => `MAY BE LEFT, look on Plane and remove it by hand: the project ${id}`),
			);
			expect(plane.asked.filter(({ method }) => method === 'DELETE')).toEqual([]);
		});

	test('a key Plane does not know is a refusal like any other', async () => {
		const plane = new LivePlane();
		const { code, lines } = await run(plane, {
			plane: { url: ADDRESS, workspace: SLUG, key: 'another' },
		});
		expect(code).toBe(1);
		expect(lines).toEqual(['not recorded: Plane answered 401 to GET /api/v1/users/me/']);
	});

	test('a project that cannot be removed is named', async () => {
		const plane = new LivePlane();
		plane.instead = ({ method, path: to }) =>
			method === 'DELETE' && to.startsWith(`/projects/${plane.made[0]}/`)
				? refused(403)
				: undefined;
		const { code, lines, tapes } = await run(plane, { apps: small });
		expect(code).toBe(1);
		expect(tapes.size).toBe(2);
		expect(plane.identifiers()).toEqual(['ROAD', 'ZZFAKE']);
		expect(lines.filter((line) => line.startsWith('MAY BE LEFT'))).toEqual([
			`MAY BE LEFT, look on Plane and remove it by hand: the project ${plane.made[0]}`,
		]);
	});

	test('a project Plane archived is brought back and removed', async () => {
		const plane = new LivePlane();
		let archived = true;
		plane.instead = ({ method, path: to }) => {
			if (method !== 'DELETE' || !to.startsWith(`/projects/${plane.made[1]}/`)) return undefined;
			if (to.endsWith('/archive/')) archived = false;
			return archived ? refused(400) : undefined;
		};
		const { code } = await run(plane, { apps: small });
		expect(code).toBe(0);
		expect(plane.identifiers()).toEqual(['ROAD']);
	});

	test('a removal nobody confirms is not taken for done', async () => {
		const plane = new LivePlane();
		const removing = () => plane.asked.some(({ method }) => method === 'DELETE');
		plane.instead = ({ method, path: to }) => {
			if (method === 'DELETE' && to === `/projects/${plane.made[1]}/`) return refused(500);
			return to === '/projects/' && removing() ? refused(502) : undefined;
		};
		const { code, lines } = await run(plane, { apps: small });
		expect(code).toBe(1);
		expect(lines.filter((line) => line.startsWith('MAY BE LEFT'))).toEqual([
			`MAY BE LEFT, look on Plane and remove it by hand: the project ${plane.made[1]}`,
		]);
	});

	test('a scenario that does not hold has no tape, and the others are recorded', async () => {
		const plane = new LivePlane();
		plane.instead = ({ method, path: to }) =>
			method === 'GET' && to.endsWith('/labels/') ? Response.json([]) : undefined;
		const { code, lines, tapes } = await run(plane, { apps: small });
		expect(code).toBe(1);
		expect(names(tapes)).toEqual(['one-label-is-made.json']);
		expect(plane.identifiers()).toEqual(['ROAD']);
		expect(lines.slice(2)).toEqual([
			'failed: one label is listed: broke off; what Plane answered: /kept/one-label-is-listed.json',
			'recorded: one label is made',
			'1 of 2 scenarios are recorded',
		]);
	});

	test('the projects are removed when the recorder itself breaks', async () => {
		const plane = new LivePlane();
		const broken = run(plane, {
			apps: small,
			print: (line) => {
				if (!line.startsWith('made')) throw new Error('no terminal');
			},
		});
		expect(await broken.then(String, String)).toBe('Error: no terminal');
		expect(plane.made).toHaveLength(2);
		expect(plane.identifiers()).toEqual(['ROAD']);
	});
});

describe('before the first project', () => {
	const untouched = (plane: LivePlane) =>
		expect(plane.asked.filter(({ method }) => method !== 'GET')).toEqual([]);

	for (const identifier of ['ZZFAKE', 'ZZFAKEB'])
		test(`nothing is written when a project of that identifier exists: ${identifier}`, async () => {
			const plane = new LivePlane();
			plane.addProject('5a1e0000-0000-4000-8000-000000000001', identifier, 'of somebody');
			const { code, lines } = await run(plane);
			expect(code).toBe(1);
			untouched(plane);
			expect(lines).toEqual([
				`not recorded: nothing is made, there is a project already: ${identifier} 5a1e0000-0000-4000-8000-000000000001`,
			]);
		});

	const thing = (name: string, over: Partial<Scenario<PlaneHttp>>): Scenario<PlaneHttp> => ({
		name,
		run: () => Promise.resolve(),
		...over,
	});
	const made = (body: Record<string, string>) => async (http: PlaneHttp, w: { main: string }) => {
		await http.request('POST', path`/projects/${w.main}/work-items/`, { body });
	};
	const twice: Array<[string, Scenario<PlaneHttp>[]]> = [
		[
			'the label red is in two scenarios: one, two',
			[thing('one', { given: { labels: ['red'] } }), thing('two', { given: { labels: ['red'] } })],
		],
		[
			'the work item A is in two scenarios: one, two',
			[
				thing('one', { given: { items: [{ ref: 'a', name: 'A' }] } }),
				thing('two', { run: made({ name: 'A' }) }),
			],
		],
		[
			'the external id x-1 is in two scenarios: one, two',
			[
				thing('one', { given: { items: [{ ref: 'a', name: 'A', external_id: 'x-1' }] } }),
				thing('two', { run: made({ name: 'B', external_id: 'x-1', external_source: 's' }) }),
			],
		],
		[
			'the external id c-1 is in two scenarios: one, two',
			[
				thing('one', { given: { items: [{ ref: 'a', name: 'A', external_id: 'c-1' }] } }),
				thing('two', {
					given: { items: [{ ref: 'b', name: 'B' }] },
					run: async (http, w) => {
						await http.request(
							'POST',
							path`/projects/${w.main}/work-items/${idOf(w, 'b')}/comments/`,
							{
								body: { external_id: 'c-1', external_source: 's' },
							},
						);
					},
				}),
			],
		],
		[
			'the module M is in two scenarios: one, two',
			[
				thing('one', { given: { modules: [{ ref: 'm', name: 'M', items: [] }] } }),
				thing('two', { given: { modules: [{ ref: 'n', name: 'M', items: [] }] } }),
			],
		],
		['there are no scenarios', []],
		['two scenarios have one tape: One, one', [thing('One', {}), thing('one', {})]],
		[
			'over the fake: one: Plane answered 404 to GET /work-items/:key/',
			[
				thing('one', {
					run: async (http) => {
						await http.request('GET', path`/work-items/ZZNOPE-1/`);
					},
				}),
			],
		],
	];
	for (const [message, scenarios] of twice)
		test(`refused with no request at all: ${message}`, async () => {
			const plane = new LivePlane();
			const { code, lines } = await run(plane, { apps: [appOf(...scenarios)] });
			expect({ code, lines, asked: plane.asked }).toEqual({
				code: 1,
				lines: [`not recorded: ${message}`],
				asked: [],
			});
		});

	test('the name of a scenario is one in all directories', async () => {
		const plane = new LivePlane();
		const here = appOf(thing('one', {}));
		const there = { ...here, sets: [{ dir: 'there', scenarios: [thing('one', {})] }] };
		const { lines } = await run(plane, { apps: [here, there as App] });
		expect(lines).toEqual(['not recorded: the name one is in two scenarios: one, one']);
	});

	test('a shared scenario is taken once, with the first client that has it', () => {
		const [a, b] = [appOf(listed), appOf(listed, written)];
		expect(
			takesOf([a, b]).map(({ client, scenario }) => [client === a.client, scenario.name]),
		).toEqual([
			[true, 'one label is listed'],
			[false, 'one label is made'],
		]);
	});
});

describe('the stage', () => {
	const stand = () => {
		const plane = new LivePlane();
		const http = httpOver((input, init) =>
			plane.fetch(
				input
					.replace('http://plane.fake', ADDRESS)
					.replace('/workspaces/fake/', `/workspaces/${SLUG}/`),
				{ ...init, headers: { 'X-API-Key': KEY } },
			),
		);
		return { plane, http };
	};

	test('the projects are removed by the ids Plane gave this run, not by their identifier', async () => {
		const { plane, http } = stand();
		const stage = await liveStage(http);
		const [main, other] = plane.made;
		// Somebody renames the project of the run and makes one of the same identifier.
		plane.server.projects.get(main!)!.identifier = 'ZZMOVED';
		plane.addProject('theirs', 'ZZFAKE', 'of somebody');
		expect(await stage.drop()).toEqual([]);
		expect(plane.identifiers()).toEqual(['ROAD', 'ZZFAKE']);
		const removed = plane.asked.filter(({ method }) => method === 'DELETE').map((a) => a.path);
		expect(removed).toEqual([`/projects/${main}/`, `/projects/${other}/`]);
	});

	test('a project Plane had before is never taken for a new one', async () => {
		const { plane, http } = stand();
		plane.instead = ({ method, path: to }) =>
			method === 'POST' && to === '/projects/'
				? Response.json({ id: plane.road, identifier: 'ZZFAKE' }, { status: 201 })
				: undefined;
		const failed = await liveStage(http).then(() => null, String);
		expect(failed).toContain('Plane answered 201 to POST /projects/, and not with a new project');
		expect(plane.asked.filter(({ method }) => method === 'DELETE')).toEqual([]);
		expect(plane.identifiers()).toEqual(['ROAD']);
	});

	test('what the run starts with: both projects and all their states', async () => {
		const { plane, http } = stand();
		plane.sixth = true;
		const { own } = await liveStage(http);
		const states = [...plane.server.states.values()].filter((row) => row.project !== plane.road);
		expect(states).toHaveLength(12);
		expect([...own].toSorted()).toEqual([...plane.made, ...states.map((s) => s.id)].toSorted());
	});

	for (const group of ['backlog', 'unstarted', 'started', 'completed', 'cancelled'])
		test(`a project without a state of a group cannot be used, and is removed: ${group}`, async () => {
			const { plane, http } = stand();
			plane.instead = ({ path: to }) => {
				for (const row of plane.server.states.values())
					if (to.endsWith('/states/') && row.group === group) row.group = 'triage';
				return undefined;
			};
			const failed = await liveStage(http).then(() => null, String);
			expect(failed).toContain(`no state of the group ${group}`);
			expect(plane.made).toHaveLength(1);
			expect(plane.identifiers()).toEqual(['ROAD']);
		});
});

describe('the way to Plane', () => {
	const answers = (...given: Array<[number, Record<string, string>?]>) => {
		const inits: RequestInit[] = [];
		const inner = (_input: string, init: RequestInit) => {
			inits.push(init);
			const [status, headers = {}] = given[inits.length - 1] ?? [200];
			return Promise.resolve(new Response(`"${status}"`, { status, headers }));
		};
		return { inits, inner };
	};

	test('after a 429 the same request waits as long as Plane says, or ten seconds', async () => {
		const { inits, inner } = answers(
			[429, { 'Retry-After': '7' }],
			[429],
			[429, { 'Retry-After': 'soon' }],
		);
		const time = clock();
		const response = await patient(inner, time)(`${ADDRESS}/x`, {
			method: 'POST',
			body: '{"a":1}',
		});
		expect([response.status, await response.text()]).toEqual([200, '"200"']);
		expect(time.slept).toEqual([7000, 10_000, 10_000]);
		expect(inits.map(({ method, body }) => [method, body])).toEqual(
			Array.from({ length: 4 }, () => ['POST', '{"a":1}']),
		);
	});

	test('one wait is never longer than the minute Plane counts in', async () => {
		const { inner } = answers(
			[429, { 'Retry-After': '86400' }],
			[429, { 'Retry-After': '61' }],
			[429, { 'Retry-After': '59' }],
		);
		const time = clock();
		await patient(inner, time)(`${ADDRESS}/x`, {});
		expect(time.slept).toEqual([60_000, 60_000, 59_000]);
	});

	test('the request is not sent again before the wait is over', async () => {
		const stop = new AbortController();
		for (const ends of [undefined, () => stop.signal]) {
			const { inits, inner } = answers([429]);
			const gate = Promise.withResolvers<void>();
			const time = { now: () => 0, sleep: () => gate.promise };
			const asked = patient(inner, time, ends)(`${ADDRESS}/x`, {});
			await new Promise((turn) => setImmediate(turn));
			expect(inits).toHaveLength(1);
			gate.resolve();
			expect((await asked).status).toBe(200);
			expect(inits).toHaveLength(2);
		}
	});

	test('a stop ends a wait, and the request is not sent again', async () => {
		for (const early of [true, false]) {
			const { inits, inner } = answers([429, { 'Retry-After': '7' }]);
			const stop = new AbortController();
			if (early) stop.abort();
			// A wait that never ends by itself.
			const forever = {
				now: () => 0,
				sleep: () => {
					setImmediate(() => stop.abort());
					return new Promise<void>(() => {});
				},
			};
			const said = await patient(
				inner,
				forever,
				() => stop.signal,
			)(`${ADDRESS}/x`, {}).then(String, String);
			expect([said, inits.length]).toEqual(['stopped: stopped', 1]);
		}
	});

	test('the fifth 429 is the answer', async () => {
		const { inits, inner } = answers([429], [429], [429], [429], [429]);
		const time = clock();
		expect((await patient(inner, time)(`${ADDRESS}/x`, {})).status).toBe(429);
		expect(inits).toHaveLength(5);
		expect(time.slept).toHaveLength(4);
	});

	test('another refusal, and no answer, are not asked again', async () => {
		const { inits, inner } = answers([503]);
		expect((await patient(inner, clock())(`${ADDRESS}/x`, {})).status).toBe(503);
		expect(inits).toHaveLength(1);
		let sent = 0;
		const lost = patient(() => {
			sent++;
			return Promise.reject(new Error('reset'));
		}, clock());
		expect(await lost(`${ADDRESS}/x`, { method: 'POST' }).then(String, String)).toBe(
			'Error: reset',
		);
		expect(sent).toBe(1);
	});

	test('the waits are not on the time of the caller, and a redirect is not followed', async () => {
		const { inits, inner } = answers([204]);
		const empty = () => Promise.resolve(new Response(null, { status: 204 }));
		await patient(inner, clock())(`${ADDRESS}/x`, { signal: AbortSignal.abort() }).catch(
			() => null,
		);
		expect(inits[0]?.signal?.aborted).toBe(false);
		expect(inits[0]?.redirect).toBe('manual');
		const response = await patient(empty, clock())(`${ADDRESS}/x`, {});
		expect([response.status, await response.text()]).toEqual([204, '']);
	});

	test('a write outside the projects of the run is refused before it is sent', async () => {
		const sent: string[] = [];
		const fence = fenced(
			(input, init) => {
				sent.push(`${init.method ?? 'GET'} ${input}`);
				return Promise.resolve(new Response());
			},
			new Set(['mine']),
		);
		const api = `${ADDRESS}/api/v1/workspaces/${SLUG}`;
		const open: Array<[string | undefined, string]> = [
			['POST', '/projects/'],
			['DELETE', '/projects/mine/'],
			['PATCH', '/projects/mine/work-items/x/'],
			['DELETE', '/projects/mine/work-items/x/'],
			['GET', '/projects/theirs/states/'],
			[undefined, '/members/'],
		];
		for (const [method, to] of open)
			await fence(`${api}${to}`, method === undefined ? {} : { method });
		expect(sent).toEqual(open.map(([method = 'GET', to]) => `${method} ${api}${to}`));
		for (const [method, to] of [
			['DELETE', `${api}/projects/theirs/`],
			['DELETE', `${api}/projects/theirs/work-items/x/`],
			['POST', `${api}/projects/theirs/labels/`],
			['PATCH', `${api}/projects/`],
			['DELETE', `${api}/projects/`],
			['POST', `${api}/releases/`],
			['POST', `${api}/releases/mine/`],
			['POST', `${api}/projects//labels/`],
			['DELETE', `${api}/projects//theirs/`],
			['DELETE', `${api}/projects/mine/../theirs/`],
			['POST', `${ADDRESS}/api/v1/users/me/`],
		] as const) {
			const said = await fence(to, { method }).then(() => 'sent', String);
			expect(said).toContain('a write outside the projects and collections and pages of this run');
		}
		expect(sent).toHaveLength(open.length);
	});

	test('a recorded answer is the accepted one, not the 429 before it', async () => {
		const plane = new LivePlane();
		const limited = new Set<string>();
		plane.instead = ({ method, path: to }) => {
			if (limited.has(`${method} ${to}`)) return undefined;
			limited.add(`${method} ${to}`);
			return new Response('slow down', { status: 429, headers: { 'Retry-After': '3' } });
		};
		const { code, tapes } = await run(plane, { apps: small });
		expect(code).toBe(0);
		const statuses = [...tapes.values()].flatMap((tape) => tape.exchanges.map((e) => e.status));
		expect(statuses).toEqual([200, 201]);
	});
});

describe('what is said of an error', () => {
	const none = (reason?: string) =>
		failure(new PlaneApiError(0, 'GET', '/projects/x/states/', reason));

	test('the route and why there was no answer, unless that names an address', () => {
		const route = 'no answer to GET /projects/:project/states/';
		expect(none('ECONNRESET')).toBe(`${route}: ECONNRESET`);
		expect(none('a write outside')).toBe(`${route}: a write outside`);
		expect(none(ADDRESS)).toBe(`${route}: unknown`);
		expect(none()).toBe(`${route}: unknown`);
	});

	test('the lines of the scenario and its client, and nothing of the message', async () => {
		const [app] = apps;
		const { scenario } = takesOf([app!])[0]!;
		const plane = new LivePlane();
		plane.instead = ({ method, path: to }) =>
			method === 'GET' && to === '/projects/' && plane.made.length === 2
				? Response.json([{ id: KEY, name: ADDRESS }])
				: undefined;
		const { lines } = await run(plane, {
			apps: [{ ...app!, sets: [{ dir: 'recordings', scenarios: [scenario] }] }],
		});
		expect(lines[2]).toMatch(
			/^failed: projects are listed: not as expected at http\.ts:\d+(?:, client\.ts:\d+)+, shared\.ts:\d+; what Plane answered: \/kept\/projects-are-listed\.json$/,
		);
		expect(failure(new Error(ADDRESS))).toBe('broke off');
		expect(failure(ADDRESS)).toBe('broke off');
		expect(failure(Object.assign(new Error(), { stack: undefined }))).toBe('broke off');
	});
});

describe('a stop', () => {
	test('no call starts after it, whichever it is', async () => {
		const stop = new AbortController();
		const answered: PlaneHttp = {
			request: () => Promise.resolve({ status: 200, body: 'asked' }),
			listAll: () => Promise.resolve([{ listed: true }]),
			upsert: () => Promise.resolve({ id: 'x', created: true }),
		};
		const http = until(answered, stop.signal);
		const calls = [
			() => http.request('GET', path`/a/`),
			() => http.listAll(path`/a/`),
			() => http.upsert(path`/a/`, {}),
		];
		expect(await Promise.all(calls.map((call) => call()))).toEqual([
			{ status: 200, body: 'asked' },
			[{ listed: true }],
			{ id: 'x', created: true },
		]);
		stop.abort();
		for (const call of calls) expect(await call().then(String, String)).toBe('Error: stopped');
	});

	test('during the set-up the project that is there is removed', async () => {
		const plane = new LivePlane();
		const stop = new AbortController();
		plane.instead = ({ method }) => {
			if (method === 'POST') stop.abort();
			return undefined;
		};
		const { code, lines } = await run(plane, { stop: stop.signal });
		expect(code).toBe(1);
		expect(lines).toEqual([`made the project ${plane.made[0]}`, 'not recorded: stopped']);
		expect(plane.identifiers()).toEqual(['ROAD']);
	});

	test('during a scenario it ends there, and both projects are removed', async () => {
		const plane = new LivePlane();
		const stop = new AbortController();
		plane.instead = ({ method, path: to }) => {
			if (method === 'POST' && to.endsWith('/labels/')) stop.abort();
			return undefined;
		};
		const { code, lines, tapes } = await run(plane, { apps: small, stop: stop.signal });
		expect(code).toBe(1);
		expect(tapes.size).toBe(0);
		expect(lines.slice(2)).toEqual([
			'failed: one label is listed: stopped',
			'0 of 2 scenarios are recorded',
		]);
		expect(plane.made).toHaveLength(2);
		expect(plane.identifiers()).toEqual(['ROAD']);
	});
});
