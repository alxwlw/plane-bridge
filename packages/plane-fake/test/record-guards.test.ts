// The guards of a run where `record` puts them to work: the fence, the list of what may stay, and the waits.
import { path, type PlaneHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { Scenario } from '../src/index.ts';
import { LivePlane } from './live-plane.ts';
import { appOf, clock, run } from './record-run.ts';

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
			'failed: a label is made elsewhere: no answer to POST /projects/:project/labels/: a write outside the projects of this run',
			'0 of 1 scenarios are recorded',
		]);
		expect([code, tapes.size]).toEqual([1, 0]);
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
