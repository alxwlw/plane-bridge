// Jobs a previous version left in the inbox. Kinds and payloads are written here as that version stored them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { previousJob } from '../src/previous-jobs.ts';
import { Store } from '../src/store.ts';
import { FakeGitHub } from './fake-github.ts';
import { FakePlane, itemsOf } from './fake-plane.ts';
import { tenantOf, world } from './server-harness.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A service started on a database file that holds one pending job. */
async function restarted(
	kind: string,
	payload: unknown,
	options: Parameters<typeof world>[0] = {},
) {
	const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-previous-'));
	dirs.push(dir);
	const path = join(dir, 'hub.sqlite');
	const old = new Store(path);
	old.inboxAdd('acme', kind, null, JSON.stringify(payload), '2026-10-28T10:00:00Z');
	old.close();
	const w = world({ ...options, store: new Store(path) });
	await w.idle();
	return w;
}

const left = (w: ReturnType<typeof world>) => [w.store.inboxPending(), w.store.inboxFailedList()];

describe('a job of the previous version runs after the start', () => {
	test('vercel.preview: the preview comment', async () => {
		const plane = FakePlane.delivery();
		const item = plane.addWorkItem('OPS-12', 'In Progress');
		const w = await restarted(
			'vercel.preview',
			{
				project: 'terminal',
				repo: 'acme/api',
				branch: 'feat/ops-12-plane-hooks',
				url: 'https://terminal-example.vercel.app',
				sha: '0123456789abcdef0123456789abcdef01234567',
			},
			{ plane },
		);
		expect(plane.server.commentsOf(item).map((c) => c.external_id)).toEqual([
			`preview:${item}:terminal`,
		]);
		expect(w.lines('deploy.marked')).toEqual([]);
		expect(left(w)).toEqual([[], []]);
	});

	test('vercel.deploy: the work item moves, one mark of source vercel', async () => {
		const base = tenantOf();
		const tenant = {
			...base,
			delivery: {
				...base.delivery!,
				repos: [
					{
						repo: 'acme/api',
						environments: [{ name: 'Production', state: 'Done', release: false }],
					},
				],
			},
		};
		// Longer than the seven characters the title shows.
		const sha = 'v1v1v1v1v1';
		const gh = new FakeGitHub();
		gh.commit('v0', [], 'init');
		gh.commit(sha, ['v0'], 'ENG-3 ship (#3)');
		gh.pull({ repo: 'acme/api', number: 3, title: 'ENG-3 ship' }).mergePull('acme/api', 3, sha);
		gh.deploy('acme/api', 'Production', 'v0', 'success', 'vercel[bot]');
		gh.deploy('acme/api', 'Production', sha, 'success', 'vercel[bot]');
		const plane = FakePlane.delivery();
		const item = plane.addWorkItem('ENG-3', 'In Review');
		const w = await restarted(
			'vercel.deploy',
			{
				repo: 'acme/api',
				environment: 'Production',
				sha,
				deploymentId: null,
				logUrl: 'https://terminal-prom-example.vercel.app',
				at: '2026-10-06T10:20:00.000Z',
			},
			{ tenants: [tenant], gh, plane },
		);
		expect(itemsOf(plane).find((i) => i.id === item)?.state).toBe('eng-done');
		expect(w.lines('deploy.marked')).toEqual([
			{
				event: 'deploy.marked',
				tenant: 'acme',
				source: 'vercel',
				annotation: 'deploy',
				title: 'acme/api → Production · v1v1v1v',
				env: 'Production',
				sha,
			},
		]);
		expect(left(w)).toEqual([[], []]);
	});

	test('dokploy.deployed: a Deployment on GitHub', async () => {
		const gh = new FakeGitHub();
		gh.branch('acme/api', 'main', 'a1');
		const w = await restarted(
			'dokploy.deployed',
			{
				kind: 'deployed',
				app: 'api',
				at: '2026-10-29T10:10:00.000Z',
				url: 'https://dokploy.example.com/d/a1',
				resolve: {
					status: 'resolved',
					source: 'dokploy',
					key: 'dokploy:api:build',
					at: '2026-10-29T10:10:00.000Z',
					noteHtml: '<p>passes</p>',
				},
			},
			{ gh },
		);
		expect(gh.calls.filter((call) => call.startsWith('create'))).toEqual([
			'createDeployment acme/api production a1',
			'createDeploymentStatus acme/api 1 success https://dokploy.example.com/d/a1',
		]);
		expect(w.lines('dokploy.recorded').map((l) => [l.app, l.action])).toEqual([
			['api', 'recorded'],
		]);
		// The stored "Resolved" signal was reported when the event arrived: it is not reported again.
		expect(w.lines('dokploy.deployed')).toEqual([]);
		expect(w.lines('deploy.marked')).toEqual([]);
		expect(left(w)).toEqual([[], []]);
	});

	test('incident.resolve: the signal is reported', async () => {
		const w = await restarted('incident.resolve', {
			status: 'resolved',
			source: 'github',
			key: 'deploy:acme/api:staging',
			at: '2026-10-28T10:00:00.000Z',
			noteHtml: '<p>passes</p>',
		});
		expect(w.lines('incident.resolve').map((l) => [l.key, l.action])).toEqual([
			['deploy:acme/api:staging', 'noop'],
		]);
		expect(left(w)).toEqual([[], []]);
	});

	test('a kind no build ever wrote is failed with its error', async () => {
		const w = await restarted('vercel.unknown', {});
		expect(w.store.inboxFailedList().map((job) => job.error)).toEqual([
			'inbox kind vercel.unknown is unknown to this build',
		]);
		expect(w.store.inboxPending()).toEqual([]);
	});
});

describe('previousJob', () => {
	test('a preview keeps its sha and names its project; no environment, so no mark', () => {
		const preview = {
			project: 'terminal',
			repo: 'acme/api',
			branch: 'main',
			url: 'https://terminal-example.vercel.app',
			sha: 'a1',
		};
		expect(previousJob('vercel.preview', preview)).toEqual({
			kind: 'rollout',
			rollout: {
				source: 'vercel',
				state: 'live',
				environment: null,
				sha: 'a1',
				title: 'terminal → preview',
				creator: null,
				incident: null,
				work: { kind: 'preview', preview },
			},
		});
	});

	test('a Dokploy deploy keeps the app, time and link of the build', () => {
		const build = { app: 'api', at: '2026-10-29T10:10:00.000Z', url: null };
		expect(previousJob('dokploy.deployed', { kind: 'deployed', ...build })).toEqual({
			kind: 'rollout',
			rollout: {
				source: 'dokploy',
				state: 'built',
				environment: null,
				sha: null,
				title: 'api',
				creator: null,
				incident: null,
				work: { kind: 'record', build },
			},
		});
	});
});
