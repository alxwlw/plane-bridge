// Every route of the fake is compared with a live Plane, except the ones named here.
import { resolve } from 'node:path';

import { Glob } from 'bun';
import { expect, test } from 'bun:test';

import { PlaneServer, readTape } from '../src/index.ts';

const root = resolve(import.meta.dir, '../../..');
const TAPES = ['packages/plane-fake/recordings/*.json', 'apps/*/test/recordings/*.json'];

/**
 * No tape holds these: the releases are left out of the recording by the owner's decision (the spec of the shared fake,
 * its section on what is not included), and an agent run and the installation take a bot token, which the recorder does
 * not have. A route added here is a route nobody checks.
 */
const UNRECORDED = [
	'GET /auth/o/app-installation/',
	'GET /releases/',
	'PATCH /releases/:release/changelog/',
	'POST /releases/',
	'POST /releases/:release/work-items/',
	'POST /runs/:run/activities/',
];

test('every route is in a recording, but the ones that cannot be', () => {
	const recorded = new Set(
		TAPES.flatMap((pattern) => [...new Glob(pattern).scanSync({ cwd: root, absolute: true })])
			.flatMap((file) => readTape(file)?.exchanges ?? [])
			.map(({ method, path }) => PlaneServer.routeOf(method, path)),
	);
	const unrecorded = PlaneServer.routes.filter((route) => !recorded.has(route));
	expect(unrecorded.toSorted()).toEqual(UNRECORDED.toSorted());
});
