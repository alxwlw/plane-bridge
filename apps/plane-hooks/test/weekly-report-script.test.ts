import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { spy } from '@alxwlw/plane-fake';
import { describe, expect, test } from 'bun:test';

import { USAGE, weeklyReport } from '../scripts/weekly-report.ts';
import type { Tenant } from '../src/config.ts';
import { TEST_KEY_PEM, serviceConfigOf, tenantOf } from './config-fixture.ts';
import {
	addItem,
	BEFORE,
	COLLECTION,
	DUE,
	reportClient,
	reportServer,
	reportTenant,
	STRANGER,
} from './report-world.ts';

const ARGS = ['--tenant', 'acme', '--week', '2026-12-28'];
const TITLE = 'Week 2026-12-28 – 2027-01-03';
const url = (pageId: string) => `https://plane.example.com/example-ws/wiki/${pageId}/`;

function world(tenant: Tenant = reportTenant()) {
	const server = reportServer();
	addItem(server, { name: 'Ship the thing' });
	const { plane, calls } = reportClient(server);
	const spied = spy(plane);
	const asked: string[] = [];
	const sleeps: number[] = [];
	const clock = { now: DUE };
	const config = serviceConfigOf([tenant, tenantOf({ id: 'beta' })]);
	const run = async (args: string[] = ARGS) => {
		const out: string[] = [];
		const code = await weeklyReport(args, {
			config,
			plane: (of) => {
				asked.push(of.id);
				return plane;
			},
			now: () => clock.now,
			print: (line) => out.push(line),
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		return { code, out };
	};
	const pages = () => [...server.pages.values()];
	const writes = () => calls.filter((call) => !call.startsWith('GET '));
	return { server, plane, calls, spied, asked, sleeps, clock, run, pages, writes };
}

describe('scripts/weekly-report.ts', () => {
	test('--dry-run prints the page and its numbers, and neither reads the collection nor writes', async () => {
		const w = world();
		w.server.addProject({ id: 'p2', identifier: 'WEB', name: 'web' });
		w.server.addState({ id: 'web-done', project: 'p2', name: 'Done', group: 'completed' });
		w.server.addState({ id: 'dropped', project: 'p1', name: 'Cancelled', group: 'cancelled' });
		// 3 closed, 1 cancelled, 5 created, 2 started, 7 items.
		addItem(w.server);
		addItem(w.server, { project: 'p2', state: 'web-done' });
		addItem(w.server, { state: 'dropped' });
		addItem(w.server, { state: 'todo' });
		addItem(w.server, { state: 'doing', created_at: BEFORE, last_activity_at: BEFORE });
		addItem(w.server, { state: 'doing', created_at: BEFORE, last_activity_at: BEFORE });
		w.server.collections.delete(COLLECTION);

		const { code, out } = await w.run([...ARGS, '--dry-run']);

		expect(code).toBe(0);
		expect(out).toHaveLength(2);
		expect(out[0]).toStartWith('<h2>Summary</h2>');
		expect(out[0]).toContain('Ship the thing');
		expect(out[1]).toBe('closed=3 cancelled=1 created=5 started=2 items=7');
		expect(w.spied.calls).not.toContain('collection');
		expect(w.spied.calls).not.toContain('findPages');
		expect(w.writes()).toEqual([]);
		expect(w.pages()).toEqual([]);
	});

	test('--dry-run of a report with the modules part adds its numbers', async () => {
		const w = world(reportTenant({}, { modules: { unfiledAfterDays: 7 } }));
		const old = { created_at: BEFORE, last_activity_at: BEFORE, state: 'todo' };
		// 3 in no module, 2 modules with nothing open, 1 finished module with open items.
		for (let i = 0; i < 3; i++) addItem(w.server, old);
		const [first, second] = [addItem(w.server, old), addItem(w.server, old)];
		for (const name of ['One', 'Two'])
			w.server.addModule({ project: 'p1', name, status: 'in-progress' });
		w.server.addModule({
			project: 'p1',
			name: 'Three',
			status: 'completed',
			items: [first.id, second.id],
		});

		const { code, out } = await w.run([...ARGS, '--dry-run']);

		expect(code).toBe(0);
		expect(out[0]).toContain('Modules at the time of the build');
		expect(out[1]).toBe(
			'closed=1 cancelled=0 created=1 started=0 items=6 unfiled=3 idle=2 leftovers=1',
		);
		expect(w.writes()).toEqual([]);
	});

	test('files the page and prints its address; the next run names the same one', async () => {
		const w = world();

		const made = await w.run();
		const id = w.pages()[0]?.id ?? '';
		expect(made).toEqual({ code: 0, out: [`created ${url(id)}`] });
		expect(w.pages().map((page) => page.name)).toEqual([TITLE]);

		expect(await w.run()).toEqual({ code: 0, out: [`exists ${url(id)}`] });
		expect(w.pages()).toHaveLength(1);
		expect(w.asked).toEqual(['acme', 'acme']);
	});

	test('an archived page does not count: a new one is filed', async () => {
		const w = world();
		const old = w.server.addPage({
			collection_id: COLLECTION,
			name: TITLE,
			archived_at: '2027-01-05T00:00:00Z',
		});

		const { code, out } = await w.run();

		const made = w.pages().find((page) => page.id !== old.id);
		expect({ code, out }).toEqual({ code: 0, out: [`created ${url(made?.id ?? '')}`] });
		expect(w.pages()).toHaveLength(2);
	});

	test('a week before `from` is built', async () => {
		const w = world(reportTenant({}, { from: '2027-03-01' }));

		const { code } = await w.run();

		expect(code).toBe(0);
		expect(w.pages()).toHaveLength(1);
	});

	test.each([
		['UTC', '2027-01-04T00:00:00.000Z'],
		['Europe/Kyiv', '2027-01-03T22:00:00.000Z'],
	])('a week is over at Monday 00:00 in %s, not before', async (timeZone, monday) => {
		const w = world(reportTenant({}, { timeZone }));

		w.clock.now = Date.parse(monday) - 1;
		expect(await w.run()).toEqual({ code: 2, out: ['the week is not over'] });
		expect(await w.run([...ARGS, '--dry-run'])).toEqual({
			code: 2,
			out: ['the week is not over'],
		});
		expect(w.asked).toEqual([]);

		w.clock.now += 1;
		expect((await w.run()).code).toBe(0);
		expect(w.pages()).toHaveLength(1);
	});

	test.each([
		['a Tuesday', ['--tenant', 'acme', '--week', '2026-12-29']],
		['no date', ['--tenant', 'acme', '--week', 'last']],
		['an extra argument', [...ARGS, 'now']],
		['an unknown option', [...ARGS, '--force']],
		['no tenant', ['--week', '2026-12-28']],
		['no week', ['--tenant', 'acme']],
		['an unknown tenant', ['--tenant', 'gamma', '--week', '2026-12-28']],
		['a tenant without weeklyReport', ['--tenant', 'beta', '--week', '2026-12-28']],
		['nothing', []],
	])('%s: the usage and exit code 2', async (_name, args) => {
		const w = world();

		expect(await w.run(args)).toEqual({ code: 2, out: [USAGE] });
		expect(w.asked).toEqual([]);
		expect(USAGE).toBe(
			'usage: bun scripts/weekly-report.ts --tenant <id> --week <Monday YYYY-MM-DD> [--dry-run]',
		);
	});

	test('a refusal is told by its reason', async () => {
		const w = world();
		w.server.collections.get(COLLECTION)!.members.push(STRANGER);

		expect(await w.run()).toEqual({ code: 1, out: ['failed: reason=collection_readers'] });
		expect(w.pages()).toEqual([]);
	});

	test.each([
		['a refusal of Plane', new PlaneApiError(403, 'GET', 'SECRET'), 'status=403'],
		[
			'no answer of Plane',
			new PlaneApiError(0, 'GET', 'SECRET', 'ECONNRESET'),
			'status=0 reason=ECONNRESET',
		],
		['a refused token', new PlaneAuthError(400), 'reason=token status=400'],
	])('%s is told without the path', async (_name, error, fields) => {
		for (const args of [ARGS, [...ARGS, '--dry-run']]) {
			const w = world();
			w.plane.members = () => Promise.reject(error);

			expect(await w.run(args)).toEqual({ code: 1, out: [`failed: ${fields}`] });
			expect(w.pages()).toEqual([]);
		}
	});

	test('another error is told by its name, not its message', async () => {
		const w = world();
		w.plane.members = () => Promise.reject(new RangeError('a secret name'));

		const { code, out } = await w.run();

		expect(code).toBe(1);
		expect(out).toHaveLength(1);
		expect(out[0]).toStartWith('failed: error=RangeError');
		expect(out[0]).not.toContain('secret');
	});

	test('a passing failure of a read is repeated', async () => {
		const w = world();
		w.spied.failNext('members', new PlaneApiError(503, 'GET', 'FAKE'));

		expect((await w.run()).code).toBe(0);
		expect(w.sleeps).toEqual([1000]);
	});

	test('run as a script: the config of the service and a token of the report of its own', async () => {
		const scopes: string[] = [];
		const plane = Bun.serve({
			port: 0,
			async fetch(req) {
				scopes.push(new URLSearchParams(await req.text()).get('scope') ?? '');
				return new Response('{}', { status: 400 });
			},
		});
		const dir = mkdtempSync(join(tmpdir(), 'weekly-report-'));
		try {
			const file = JSON.parse(
				readFileSync(join(import.meta.dir, '..', 'tenants.example.json'), 'utf8'),
			);
			file.tenants[0].weeklyReport = {
				collection: COLLECTION,
				readers: [STRANGER],
				from: '2026-01-05',
			};
			const config = join(dir, 'tenants.json');
			writeFileSync(config, JSON.stringify(file));
			const child = Bun.spawn(
				[process.execPath, 'scripts/weekly-report.ts', '--tenant', 'acme', '--week', '2026-01-05'],
				{
					cwd: join(import.meta.dir, '..'),
					env: {
						PLANE_HOOKS_PLANE_URL: `http://127.0.0.1:${plane.port}`,
						PLANE_HOOKS_PUBLIC_URL: 'https://hooks.example.com',
						PLANE_HOOKS_CONFIG: config,
						PLANE_HOOKS_ACME_PLANE_SECRET: 'x',
						PLANE_HOOKS_GH_ACME_PRIVATE_KEY: Buffer.from(TEST_KEY_PEM).toString('base64'),
						PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET: 'x',
					},
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);

			const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);

			expect(stdout).toBe('failed: reason=token status=400\n');
			expect(code).toBe(1);
			expect(scopes[0]?.split(' ')).toContain('wiki.pages:write');
		} finally {
			await plane.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
