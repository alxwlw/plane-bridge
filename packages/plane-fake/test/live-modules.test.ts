// The recorder and modules: what it asks of a live Plane to make one, over the stand-in.
import { describe, expect, test } from 'bun:test';

import { idOf } from '../src/index.ts';
import { fenced, liveStage, patient } from '../src/live.ts';
import { httpOver } from '../src/server.ts';
import { ADDRESS, KEY, LivePlane, SLUG } from './live-plane.ts';
import { clock } from './record-run.ts';

describe('the stage of modules', () => {
	test('a module is given its work items only when it has some, its status only when named', async () => {
		const plane = new LivePlane();
		const mine = new Set<string>();
		const fetch = fenced(patient(plane.fetch, clock()), mine);
		const http = httpOver((input, init) => {
			const headers = { ...(init.headers as Record<string, string>), 'X-API-Key': KEY };
			const url = input.replace('http://plane.fake', ADDRESS).replace('/fake/', `/${SLUG}/`);
			return fetch(url, { ...init, headers });
		});
		const stage = await liveStage(http, { made: (id) => mine.add(id) });

		const world = await stage.arrange({
			items: [{ ref: 'filed', name: 'Filed' }],
			modules: [
				{ ref: 'run', name: 'Running', status: 'in-progress', items: ['filed'] },
				{ ref: 'plain', name: 'Plain', items: [] },
			],
		});

		const made = plane.asked.filter(
			({ method, path: to }) => method === 'POST' && to.endsWith('/modules/'),
		);
		expect(made.map(({ body }) => body)).toStrictEqual([
			{ name: 'Running', status: 'in-progress' },
			{ name: 'Plain' },
		]);
		const [main] = plane.made;
		const given = plane.asked.filter(({ path: to }) => to.endsWith('/module-issues/'));
		expect(given.map(({ path: to, body }) => [to, body])).toStrictEqual([
			[
				`/projects/${main}/modules/${idOf(world, 'run')}/module-issues/`,
				{ issues: [idOf(world, 'filed')] },
			],
		]);
	});
});
