import { describeError, type Log } from '@alxwlw/plane-kit/log';
import { isRetryable } from '@alxwlw/plane-kit/queue';

import { recordCheckDeploy } from './checks.ts';
import { type DeployDeps, type DeployFact, handleDeploy } from './delivery/deploy.ts';
import { handlePullRequest } from './delivery/pr.ts';
import { handlePreview, vercelDeployFact } from './delivery/preview.ts';
import { containsVia, type SyncResult } from './delivery/sync.ts';
import { type DokployBuild, recordDokployDeploy } from './dokploy.ts';
import { githubRollout } from './github/rollout.ts';
import type { GitHubEvent } from './github/webhook.ts';
import {
	IncidentProjectMissing,
	type IncidentReport,
	type IncidentSignal,
	type LineMark,
} from './incident.ts';
import { previousJob } from './previous-jobs.ts';
import { reportIncident, type Rollout, settle, type Work } from './rollout.ts';
import type { TenantRuntime } from './runtime.ts';
import type { InboxJob, Store } from './store.ts';
import type { VercelPreview, VercelSwitch } from './vercel.ts';

export type JobDeps = { store: Store; log: Log; now: () => number };
type GitHubJob = Exclude<GitHubEvent, { kind: 'ping' }>;

/** The deps of one event: the runtime's, plus a `contains` memo that lives as long as the event (never per runtime). */
export function eventDeps(runtime: TenantRuntime): DeployDeps {
	return { ...runtime.sync, contains: containsVia(runtime.sync.github) };
}

/**
 * Runs one inbox job. Its payload is the normalised event this service wrote when it accepted the delivery
 * (signatures are not checked again); a kind this build does not know throws, and the job is dropped as failed.
 */
export async function runJob(runtime: TenantRuntime, job: InboxJob, deps: JobDeps): Promise<void> {
	const payload: unknown = JSON.parse(job.payload);
	switch (job.kind) {
		case 'github':
			return githubJob(runtime, payload as GitHubJob, job.id, deps);
		case 'rollout':
			return rolloutJob(runtime, payload as Rollout, job.id, deps);
		case 'incident':
			return incidentJob(runtime, payload as IncidentReport, deps);
		default: {
			const previous = previousJob(job.kind, payload);
			if (previous === null) throw new Error(`inbox kind ${job.kind} is unknown to this build`);
			return previous.kind === 'rollout'
				? rolloutJob(runtime, previous.rollout, job.id, deps)
				: incidentJob(runtime, previous.report, deps);
		}
	}
}

async function githubJob(
	runtime: TenantRuntime,
	event: GitHubJob,
	jobId: number,
	deps: JobDeps,
): Promise<void> {
	if (event.kind === 'pull_request') {
		const { linked, synced } = await handlePullRequest(eventDeps(runtime), event);
		logSynced(runtime, synced, deps);
		deps.log({
			event: 'github.pull_request',
			tenant: runtime.tenant.id,
			repo: event.pull.repo,
			number: event.pull.number,
			action: event.action,
			linked,
		});
		return;
	}
	if (event.kind === 'check_run') return checkJob(runtime, event, deps);
	const rollout = githubRollout(event, runtime.tenant, () => new Date(deps.now()));
	if (rollout !== null) await rolloutJob(runtime, rollout, jobId, deps);
}

function rolloutJob(
	runtime: TenantRuntime,
	rollout: Rollout,
	jobId: number,
	deps: JobDeps,
): Promise<void> {
	return settle(rollout, {
		tenant: runtime.tenant,
		// The key makes a second run of this job a no-op for the report it has already queued.
		report: (incident) => {
			runtime.submit('incident', `incident:${jobId}`, incident);
		},
		work: (work) => runWork(runtime, work, rollout.source, deps),
		log: deps.log,
	});
}

async function runWork(
	runtime: TenantRuntime,
	work: Work,
	source: Rollout['source'],
	deps: JobDeps,
): Promise<boolean> {
	switch (work.kind) {
		case 'deploy':
			return deployJob(runtime, work.fact, source, deps);
		case 'switch':
			await switchJob(runtime, work.switched, source, deps);
			return true;
		case 'preview':
			await previewJob(runtime, work.preview, deps);
			return true;
		case 'record':
			await dokployJob(runtime, work.build, deps);
			return true;
	}
}

function incidentJob(runtime: TenantRuntime, report: IncidentReport, deps: JobDeps): Promise<void> {
	return reportIncident(report, {
		tenant: runtime.tenant.id,
		incidents: runtime.incidents,
		warnOnce: runtime.sync.warnOnce,
		log: deps.log,
	});
}

/** False — the deploy was ignored. */
async function deployJob(
	runtime: TenantRuntime,
	fact: DeployFact,
	source: Rollout['source'],
	deps: JobDeps,
): Promise<boolean> {
	const result = await handleDeploy(eventDeps(runtime), fact);
	const tenant = runtime.tenant.id;
	const kind = result.action === 'rolled_back' ? 'rolledback' : 'deployed';
	for (const note of result.notes)
		deps.log({ event: 'delivery.noted', tenant, key: note.key, kind, created: note.created });
	logSynced(runtime, result.synced, deps);
	if (result.release !== null) {
		deps.log({
			event: 'release',
			tenant,
			repo: fact.repo,
			sha: fact.sha,
			action: result.release.action,
			releaseId: result.release.releaseId,
		});
	}
	if (result.releaseError !== null) {
		// The deploy is done; a Free plan (402) or a missing scope only costs the release.
		deps.log({
			event: 'release',
			level: 'warn',
			tenant,
			repo: fact.repo,
			sha: fact.sha,
			error: result.releaseError,
		});
	}
	// One line per deploy, an ignored one too.
	deps.log({
		event: 'deploy',
		tenant,
		source,
		repo: fact.repo,
		action: result.action,
		env: fact.environment,
		sha: fact.sha,
	});
	return result.action !== 'ignored';
}

/** The deploy a promote or a rollback stands for; GitHub may have no record of one. */
async function switchJob(
	runtime: TenantRuntime,
	switched: VercelSwitch,
	source: Rollout['source'],
	deps: JobDeps,
): Promise<void> {
	const client = switched.repo === null ? null : await runtime.sync.github(switched.repo);
	const fact = client === null ? null : await vercelDeployFact(client, switched);
	if (fact === null) {
		// A rollback carries no sha in the Vercel docs; a deploy GitHub has no record of is none either.
		deps.log({
			event: 'vercel.switch',
			level: 'warn',
			tenant: runtime.tenant.id,
			kind: switched.kind,
			project: switched.project,
			action: 'no_deploy',
		});
		return;
	}
	await deployJob(runtime, fact, source, deps);
}

async function previewJob(
	runtime: TenantRuntime,
	preview: VercelPreview,
	deps: JobDeps,
): Promise<void> {
	for (const result of await handlePreview(eventDeps(runtime), preview)) {
		deps.log({
			event: 'delivery.noted',
			tenant: runtime.tenant.id,
			key: result.key,
			kind: 'preview',
			created: result.action === 'created',
			action: result.action,
		});
	}
}

async function dokployJob(
	runtime: TenantRuntime,
	build: DokployBuild,
	deps: JobDeps,
): Promise<void> {
	const result = await recordDokployDeploy(
		{ tenant: runtime.tenant, github: runtime.sync.github },
		build,
	);
	// No App, no branch head or a public repository: the config does not match GitHub — worth a warn.
	const expected = result.action === 'recorded' || result.action === 'unmapped';
	deps.log({
		event: 'dokploy.recorded',
		tenant: runtime.tenant.id,
		app: build.app,
		action: result.action,
		deploymentId: result.deploymentId,
		...(expected ? {} : { level: 'warn' }),
	});
}

async function checkJob(
	runtime: TenantRuntime,
	event: Extract<GitHubEvent, { kind: 'check_run' }>,
	deps: JobDeps,
): Promise<void> {
	const result = await recordCheckDeploy(
		{ tenant: runtime.tenant, github: runtime.sync.github },
		event.run,
	);
	// No App or a public repository: the config does not match GitHub — worth a warn.
	const expected = result.action === 'recorded' || result.action === 'unmapped';
	deps.log({
		event: 'checks.recorded',
		tenant: runtime.tenant.id,
		repo: event.run.repo,
		checkRunId: event.run.id,
		name: event.run.name,
		sha: event.run.sha,
		conclusion: event.run.conclusion,
		action: result.action,
		deploymentId: result.deploymentId,
		...(expected ? {} : { level: 'warn' }),
	});
}

/**
 * One `delivery.synced` line per result of the attempt that finished the job. The journal row of a move is
 * written by `SyncDeps.moved` when the move lands, so a move made by an earlier, failed attempt is kept too.
 */
function logSynced(runtime: TenantRuntime, results: readonly SyncResult[], deps: JobDeps): void {
	const tenant = runtime.tenant.id;
	for (const result of results) {
		deps.log({
			event: 'delivery.synced',
			tenant,
			key: result.key,
			action: result.action,
			from: result.from,
			to: result.to,
			reason: result.reason,
		});
	}
}

/**
 * The "Resolved" update on a deploy path (a Vercel preview, a Dokploy deploy): it never blocks the delivery and
 * never makes it run twice. Success writes the usual line. A failure that may clear (5xx, 429, network) writes the
 * error line and queues the signal as its own `incident.resolve` job, which the queue retries alone; one that will
 * not (the incident project missing, a 4xx) is a warn line once per cause per process.
 */
export async function resolveBestEffort(
	runtime: TenantRuntime,
	signal: IncidentSignal,
	event: string,
	log: Log,
): Promise<void> {
	const started = performance.now();
	const line = { event, tenant: runtime.tenant.id, source: signal.source, key: signal.key };
	try {
		const result = await runtime.incidents.report(signal);
		log({ ...line, action: result.action, workItemId: result.workItemId, ms: since(started) });
	} catch (error) {
		if (isRetryable(error)) {
			log({
				...line,
				level: 'error',
				action: 'error',
				workItemId: null,
				ms: since(started),
				error: describeError(error),
			});
			runtime.submit('incident.resolve', null, signal);
			return;
		}
		// A missing project was already warned about, once, by the tenant's incident reporter.
		if (!(error instanceof IncidentProjectMissing)) {
			const cause = describeError(error);
			runtime.sync.warnOnce(`incident_resolve_failed:${signal.source}:${cause}`, {
				source: signal.source,
				error: cause,
			});
		}
	}
}

/** A Vercel production or staging deploy (or its failure) is a deploy mark whatever the incident outcome. */
export function deployAnnotation(summary: {
	title: string;
	env: string;
	sha?: string;
}): () => LineMark {
	return () => ({ annotation: 'deploy', title: summary.title, env: summary.env, sha: summary.sha });
}

function since(started: number): number {
	return Math.round(performance.now() - started);
}
