import { describeError, type Log } from '@alxwlw/plane-kit/log';
import { isRetryable } from '@alxwlw/plane-kit/queue';

import type { Tenant } from './config.ts';
import type { DeployFact } from './delivery/deploy.ts';
import type { DokployBuild } from './dokploy.ts';
import {
	IncidentProjectMissing,
	type IncidentReport,
	type IncidentReporter,
	reportLogged,
} from './incident.ts';
import type { VercelPreview, VercelSwitch } from './vercel.ts';

export type Work =
	/** A deploy GitHub has a record of. */
	| { kind: 'deploy'; fact: DeployFact }
	/** A Vercel promote, or a rollback that names its commit: the fact is looked up on GitHub first. */
	| { kind: 'switch'; switched: VercelSwitch }
	| { kind: 'preview'; preview: VercelPreview }
	/** A Dokploy build, to be recorded as a GitHub Deployment. */
	| { kind: 'record'; build: DokployBuild };

/** What one event says about one rollout, whatever its source. Plain data: it is the payload of an inbox job. */
export type Rollout = {
	source: 'github' | 'vercel' | 'dokploy';
	/**
	 * failed — it did not reach the environment; live — the environment runs it; built — it is ready, and another
	 * event will say that it is live (a Vercel promote, the status of a GitHub Deployment).
	 */
	state: 'failed' | 'live' | 'built';
	/** As the mark names it; null — none that counts: a preview, or one the tenant's config does not name. */
	environment: string | null;
	sha: string | null;
	/** Text of the mark. */
	title: string;
	/** Who created the GitHub deployment; null for the other sources. */
	creator: string | null;
	incident: IncidentReport | null;
	work: Work | null;
};

export type RolloutPorts = {
	tenant: Tenant;
	/** Queues the report as a job of its own; a second run of the same rollout does not queue it again. */
	report: (incident: IncidentReport) => void;
	/** False — the deploy was ignored: older than the last one of its environment, or no App covers the repo. */
	work: (work: Work) => Promise<boolean>;
	log: Log;
};

/** Whether Vercel created this GitHub deployment. */
export function madeByVercel(creator: string | null): boolean {
	return creator === 'vercel[bot]';
}

/** Applies the rules to one rollout. Throws what `work` throws, before the mark: the queue runs it again. */
export async function settle(rollout: Rollout, ports: RolloutPorts): Promise<void> {
	// The Vercel input reports and marks a Vercel deploy itself; its GitHub twin only does the work.
	const twin = madeByVercel(rollout.creator) && ports.tenant.inputs.vercel !== null;
	if (!twin && rollout.incident !== null) ports.report(rollout.incident);
	const done = rollout.work === null || (await ports.work(rollout.work));
	if (!done || twin || rollout.state === 'built' || rollout.environment === null) return;
	// The one line the deploy marks of the dashboards are drawn from.
	ports.log({
		event: 'deploy.marked',
		tenant: ports.tenant.id,
		source: rollout.source,
		annotation: 'deploy',
		title: rollout.title,
		env: rollout.environment,
		...(rollout.sha === null ? {} : { sha: rollout.sha }),
	});
}

/**
 * Writes one incident signal of a queued job. A failure that may clear (5xx, 429, network) and any failure of a
 * firing signal are thrown: the queue retries the first and drops the job as failed. A "Resolved" update that no
 * retry would help (the incident project missing, a 4xx) is a warn line once per cause per process, and done.
 */
export async function reportIncident(
	report: IncidentReport,
	ports: {
		tenant: string;
		incidents: IncidentReporter;
		warnOnce: (reason: string, entry: Record<string, string>) => void;
		log: Log;
	},
): Promise<void> {
	const { signal } = report;
	const givenUp = (error: unknown) => signal.status === 'resolved' && !isRetryable(error);
	const reported = await reportLogged(ports, report, { quiet: givenUp });
	if (reported.ok) return;
	const { error } = reported;
	if (!givenUp(error)) throw error;
	// A missing project was already warned about, once, by the tenant's incident reporter.
	if (error instanceof IncidentProjectMissing) return;
	const cause = describeError(error);
	ports.warnOnce(`incident_resolve_failed:${signal.source}:${cause}`, {
		source: signal.source,
		error: cause,
	});
}
