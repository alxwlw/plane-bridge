import { PlaneApiError } from '@alxwlw/plane-app/http';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import {
	IncidentProjectMissing,
	type IncidentReport,
	type IncidentSignal,
} from '../src/incident.ts';
import { reportIncident, type Rollout, settle, type Work } from '../src/rollout.ts';
import { tenantOf } from './config-fixture.ts';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

const resolved: IncidentSignal = {
	status: 'resolved',
	source: 'github',
	key: 'deploy:acme/api:production',
	at: '2026-10-28T12:00:00.000Z',
	noteHtml: '<p>passes</p>',
};
const firing: IncidentSignal = {
	status: 'firing',
	source: 'github',
	key: 'deploy:acme/api:production',
	occurrence: '501',
	at: '2026-10-28T12:00:00.000Z',
	title: 'failed',
	bodyHtml: '<p>b</p>',
	noteHtml: '<p>n</p>',
	priority: 'urgent',
	label: 'deploy-failed',
};
const deploy: Work = {
	kind: 'deploy',
	fact: {
		repo: 'acme/api',
		environment: 'production',
		sha: SHA,
		deploymentId: 501,
		logUrl: null,
		at: '2026-10-28T11:00:00.000Z',
	},
};

const rolloutOf = (over: Partial<Rollout> = {}): Rollout => ({
	source: 'github',
	state: 'live',
	environment: 'production',
	sha: SHA,
	title: 'acme/api → production · abcdef0',
	creator: 'github-actions[bot]',
	incident: { event: 'deployment.success', signal: resolved },
	work: deploy,
	...over,
});

/** Runs `settle` on ports that record the order of their calls. */
async function run(
	rollout: Rollout,
	over: { tenant?: ReturnType<typeof tenantOf>; work?: () => Promise<boolean> } = {},
) {
	const order: string[] = [];
	const reports: IncidentReport[] = [];
	const works: Work[] = [];
	const lines: LogEntry[] = [];
	await settle(rollout, {
		tenant: over.tenant ?? tenantOf(),
		report: (incident) => {
			order.push('report');
			reports.push(incident);
		},
		work: async (work) => {
			order.push('work');
			works.push(work);
			return over.work ? over.work() : true;
		},
		log: (entry) => {
			order.push('mark');
			lines.push(entry);
		},
	});
	return { order, reports, works, lines };
}

describe('settle', () => {
	test('incident, then work, then the mark', async () => {
		const { order, reports, works, lines } = await run(rolloutOf({ source: 'vercel' }));
		expect(order).toEqual(['report', 'work', 'mark']);
		expect(reports).toEqual([{ event: 'deployment.success', signal: resolved }]);
		expect(works).toEqual([deploy]);
		expect(lines).toEqual([
			{
				event: 'deploy.marked',
				tenant: 'acme',
				source: 'vercel',
				annotation: 'deploy',
				title: 'acme/api → production · abcdef0',
				env: 'production',
				sha: SHA,
			},
		]);
	});

	test('failed in an environment: incident and mark, no work', async () => {
		const incident = { event: 'deployment.failure', signal: firing };
		const { order, reports } = await run(rolloutOf({ state: 'failed', incident, work: null }));
		expect(order).toEqual(['report', 'mark']);
		expect(reports).toEqual([incident]);
	});

	test('built: incident and work, no mark', async () => {
		expect((await run(rolloutOf({ state: 'built' }))).order).toEqual(['report', 'work']);
	});

	test('no environment: no mark', async () => {
		expect((await run(rolloutOf({ environment: null }))).order).toEqual(['report', 'work']);
		expect(
			(await run(rolloutOf({ state: 'failed', environment: null, work: null }))).order,
		).toEqual(['report']);
	});

	test('the Vercel twin only does its work', async () => {
		const twin = { creator: 'vercel[bot]' };
		expect((await run(rolloutOf(twin))).order).toEqual(['work']);
		expect((await run(rolloutOf({ ...twin, state: 'failed', work: null }))).order).toEqual([]);
	});

	test('with the Vercel input off the twin is an ordinary rollout', async () => {
		const off = tenantOf({ inputs: { grafana: null, vercel: null, dokploy: null } });
		const { order } = await run(rolloutOf({ creator: 'vercel[bot]' }), { tenant: off });
		expect(order).toEqual(['report', 'work', 'mark']);
	});

	test('an empty creator is not the twin', async () => {
		expect((await run(rolloutOf({ creator: '' }))).order).toEqual(['report', 'work', 'mark']);
	});

	test('an ignored deploy is not marked', async () => {
		const { order } = await run(rolloutOf(), { work: async () => false });
		expect(order).toEqual(['report', 'work']);
	});

	test('work that throws leaves no mark', async () => {
		const failure = new Error('github is down');
		const order: string[] = [];
		const settled = settle(rolloutOf(), {
			tenant: tenantOf(),
			report: () => order.push('report'),
			work: async () => {
				throw failure;
			},
			log: () => order.push('mark'),
		});
		await expect(settled).rejects.toBe(failure);
		expect(order).toEqual(['report']);
	});

	test('a rollout without a sha is marked without one', async () => {
		const { lines } = await run(rolloutOf({ sha: null }));
		expect(lines).toHaveLength(1);
		expect(Object.keys(lines[0] ?? {})).not.toContain('sha');
	});
});

describe('reportIncident', () => {
	/** Ports over a reporter that always throws `error`. */
	function failing(error: Error) {
		const lines: LogEntry[] = [];
		const warned: [string, Record<string, string>][] = [];
		return {
			lines,
			warned,
			ports: {
				tenant: 'acme',
				incidents: {
					report: async () => {
						throw error;
					},
				},
				warnOnce: (reason: string, entry: Record<string, string>) => warned.push([reason, entry]),
				log: (entry: LogEntry) => lines.push(entry),
			},
		};
	}
	const report = (signal: IncidentSignal): IncidentReport => ({ event: 'dokploy.failed', signal });
	const unavailable = () => new PlaneApiError(503, 'GET', '/work-items/');
	const forbidden = () => new PlaneApiError(403, 'GET', '/work-items/');

	for (const [name, signal, error] of [
		['firing, 503', firing, unavailable()],
		['firing, 403', firing, forbidden()],
		['resolved, 503', resolved, unavailable()],
		['firing, no incident project', firing, new IncidentProjectMissing('NOPE')],
	] as const) {
		test(`${name}: an error line, and it throws`, async () => {
			const f = failing(error);
			await expect(reportIncident(report(signal), f.ports)).rejects.toBe(error);
			expect(f.lines).toEqual([
				{
					event: 'dokploy.failed',
					tenant: 'acme',
					source: 'github',
					key: 'deploy:acme/api:production',
					level: 'error',
					action: 'error',
					workItemId: null,
					ms: expect.any(Number),
					error: expect.stringContaining(error.message),
				},
			]);
			expect(f.warned).toEqual([]);
		});
	}

	test('resolved, 403: done both times, no error line, the cause handed to warnOnce', async () => {
		const f = failing(forbidden());
		await reportIncident(report(resolved), f.ports);
		await reportIncident(report(resolved), f.ports);
		expect(f.lines).toEqual([]);
		const cause = 'PlaneApiError: Plane GET /work-items/ → 403';
		const call: [string, Record<string, string>] = [
			`incident_resolve_failed:github:${cause}`,
			{ source: 'github', error: cause },
		];
		expect(f.warned).toEqual([call, call]);
	});

	test('resolved, no incident project: done, warnOnce not called', async () => {
		const f = failing(new IncidentProjectMissing('NOPE'));
		await reportIncident(report(resolved), f.ports);
		expect([f.lines, f.warned]).toEqual([[], []]);
	});

	test('a report that goes through writes its line under the event of the report', async () => {
		const f = failing(new Error('unused'));
		f.ports.incidents.report = async () => ({ action: 'commented', workItemId: 'inc-1' }) as never;
		await reportIncident(report(resolved), f.ports);
		expect(f.lines).toEqual([
			{
				event: 'dokploy.failed',
				tenant: 'acme',
				source: 'github',
				key: 'deploy:acme/api:production',
				action: 'commented',
				workItemId: 'inc-1',
				ms: expect.any(Number),
			},
		]);
		// A duration, not NaN.
		expect(f.lines[0]?.ms).toBeGreaterThanOrEqual(0);
	});
});
