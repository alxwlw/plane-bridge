// The guards of a run where `record` puts them to work: the fence, the list of what may stay, and the waits.
import { path, type PlaneHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { Scenario } from '../src/index.ts';
import { LivePlane } from './live-plane.ts';
import { appOf, run } from './record-run.ts';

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
