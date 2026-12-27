// The recorder and modules: what it asks of a live Plane to make one, over the stand-in.
import { describe, expect, test } from 'bun:test';

import { fenced, liveStage, patient } from '../src/live.ts';
import { httpOver } from '../src/server.ts';
import { ADDRESS, KEY, LivePlane, SLUG } from './live-plane.ts';
import { clock } from './record-run.ts';

describe('the stage of modules', () => {
	test('a status is sent with a module only when it is named', async () => {
		const plane = new LivePlane();
		const mine = new Set<string>();
		const fetch = fenced(patient(plane.fetch, clock()), mine);
		const http = httpOver((input, init) => {
			const headers = { ...(init.headers as Record<string, string>), 'X-API-Key': KEY };
			const url = input.replace('http://plane.fake', ADDRESS).replace('/fake/', `/${SLUG}/`);
			return fetch(url, { ...init, headers });
		});
		const stage = await liveStage(http, { made: (id) => mine.add(id) });

		await stage.arrange({
			modules: [
				{ ref: 'run', name: 'Running', status: 'in-progress', items: [] },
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
	});
});
