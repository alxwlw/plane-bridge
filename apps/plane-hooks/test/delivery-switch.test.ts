import { describe, expect, test } from 'bun:test';

import { switchFact } from '../src/delivery/switch.ts';
import type { VercelSwitch } from '../src/vercel.ts';
import { FakeGitHub } from './fake-github.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';

const EVENT: VercelSwitch = {
	kind: 'promoted',
	project: 'web',
	repo: 'acme/api',
	sha: SHA,
	at: '2026-10-06T10:20:00.000Z',
	url: 'https://web-prom-example.vercel.app',
};

/** A FakeGitHub and the deps of a switch whose App covers every repository. */
function world() {
	const gh = new FakeGitHub();
	return { gh, deps: { github: async () => gh } };
}

describe('switchFact', () => {
	test('promote: the environment is the Production record of vercel[bot] for this sha; none — null', async () => {
		const w = world();
		expect(await switchFact(w.deps, EVENT)).toBeNull();

		w.gh.deploy('acme/api', 'Production', OTHER_SHA, 'success', 'vercel[bot]');
		w.gh.deploy('acme/api', 'Preview', SHA, 'success', 'vercel[bot]');
		w.gh.deploy('acme/api', 'Production', SHA, 'success', 'github-actions[bot]');
		w.gh.deploy('acme/api', 'Production', SHA, 'success', '');
		expect(await switchFact(w.deps, EVENT)).toBeNull();

		w.gh.deploy('acme/api', 'Production', SHA, 'success', 'vercel[bot]');
		expect(await switchFact(w.deps, EVENT)).toEqual({
			repo: 'acme/api',
			environment: 'Production',
			sha: SHA,
			deploymentId: null,
			logUrl: 'https://web-prom-example.vercel.app',
			at: '2026-10-06T10:20:00.000Z',
		});
	});

	test('at is the time of the promote or rollback event, not of the deployment or its handling', async () => {
		const w = world();
		w.gh.deploy('acme/api', 'Production', SHA, 'success', 'vercel[bot]');
		const rolled: VercelSwitch = { ...EVENT, kind: 'rolled_back', at: '2026-01-02T03:04:05.000Z' };
		expect((await switchFact(w.deps, rolled))?.at).toBe('2026-01-02T03:04:05.000Z');
	});

	test('several Vercel projects in one repository — the record «Production – <project>»', async () => {
		const w = world();
		w.gh.deploy('acme/api', 'Production – docs', SHA, 'success', 'vercel[bot]');
		expect(await switchFact(w.deps, EVENT)).toBeNull();
		w.gh.deploy('acme/api', 'Production – web', SHA, 'success', 'vercel[bot]');
		expect((await switchFact(w.deps, EVENT))?.environment).toBe('Production – web');
	});

	test('no repo or sha — null without a call to GitHub', async () => {
		const w = world();
		w.gh.deploy('acme/api', 'Production', SHA, 'success', 'vercel[bot]');
		expect(await switchFact(w.deps, { ...EVENT, repo: null })).toBeNull();
		expect(await switchFact(w.deps, { ...EVENT, sha: null })).toBeNull();
		expect(w.gh.calls).toEqual([]);
	});

	test('the last 20 records of each environment are looked through', async () => {
		const w = world();
		await switchFact(w.deps, EVENT);
		expect(w.gh.calls).toEqual([
			'listDeployments acme/api Production 20',
			'listDeployments acme/api Production – web 20',
		]);
	});

	test('an event without a url — logUrl null', async () => {
		const w = world();
		w.gh.deploy('acme/api', 'Production', SHA, 'success', 'vercel[bot]');
		expect((await switchFact(w.deps, { ...EVENT, url: null }))?.logUrl).toBeNull();
	});

	test('an App that does not cover the repository answers null', async () => {
		const asked: string[] = [];
		const github = async (repo: string) => {
			asked.push(repo);
			return null;
		};
		expect(await switchFact({ github }, EVENT)).toBeNull();
		expect(asked).toEqual(['acme/api']);
	});

	test('a switch without a repository asks no client', async () => {
		const github = async (): Promise<never> => {
			throw new Error('asked for a client');
		};
		expect(await switchFact({ github }, { ...EVENT, repo: null })).toBeNull();
	});
});
