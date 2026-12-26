import { createHash, timingSafeEqual } from 'node:crypto';

import { esc, link, p, truncate } from '@alxwlw/plane-kit/html';
import { isRecord } from '@alxwlw/plane-kit/record';

import type { Tenant } from './config.ts';
import type { GitHubApi } from './github/client.ts';
import { type Messages, messages } from './i18n.ts';
import type { IncidentReport, IncidentSignal } from './incident.ts';
import { BadPayload, optString } from './payload.ts';
import type { Rollout } from './rollout.ts';

/** GitHub rejects a deployment description over 140 characters. */
const DESCRIPTION_MAX = 140;
const ERROR_MAX = 2000;
const TEST_TITLE = 'Test Notification';
const BACKUP_TITLE = /^(?:Database|Volume) Backup (?:Successful|Failed)$/;

/** A build that went through, as far as recording it on GitHub needs it. */
export type DokployBuild = { app: string; at: string; url: string | null };

/** What a Dokploy notification means for plane-hooks. */
export type DokployDelivery =
	| { kind: 'rollout'; rollout: Rollout }
	/** A backup is no rollout: only its incident. */
	| { kind: 'backup'; report: IncidentReport }
	| { kind: 'ignored'; type: string };

/** Constant-time check of the static `Authorization: Bearer <secret>` header of Dokploy's Custom notification. */
export function verifyDokploy(headers: Headers, secret: string): boolean {
	const header = headers.get('authorization');
	if (header === null || !header.startsWith('Bearer ')) return false;
	// Hashing first makes both sides the same length for timingSafeEqual.
	return timingSafeEqual(
		createHash('sha256').update(header.slice('Bearer '.length)).digest(),
		createHash('sha256').update(secret).digest(),
	);
}

/**
 * Body of Dokploy's Custom notification → what plane-hooks does about it. The body is flat, every value a
 * string, and carries no commit, branch or repository. There is no uniform event field: a build is
 * `type: "build"` with `status`, a backup is told by its `title` and succeeds or fails by `status`.
 * The tenant gives the language of the incident texts and the environment of an app listed in its `dokploy.apps`.
 * Throws BadPayload on a body Dokploy would not send.
 */
export function parseDokployWebhook(body: unknown, tenant: Tenant): DokployDelivery {
	if (!isRecord(body)) throw new BadPayload('dokploy: body is not an object');
	const title = optString(body.title) ?? '';
	const status = optString(body.status);
	const type = optString(body.type);

	if (BACKUP_TITLE.test(title)) return backup(body, title, status, messages(tenant.locale));
	if (type === 'build' && (status === 'success' || status === 'error'))
		return build(body, status, tenant);
	// The Test button of the Custom notification sends only {title, message, timestamp}: no type, no status.
	if (title === TEST_TITLE) return { kind: 'ignored', type: 'test' };
	const kind = optString(body.alertType) ?? type;
	if (kind === null) throw new BadPayload('dokploy: no event type');
	return { kind: 'ignored', type: kind };
}

function build(
	body: Record<string, unknown>,
	status: 'success' | 'error',
	tenant: Tenant,
): DokployDelivery {
	const m = messages(tenant.locale);
	const app = optString(body.applicationName);
	if (app === null) throw new BadPayload(`dokploy: build ${status} without applicationName`);
	const at = timestampOf(body);
	const key = `dokploy:${app}:build`;
	const buildLink = optString(body.buildLink);
	const url = buildLink !== null && /^https?:\/\//i.test(buildLink) ? buildLink : null;
	const facts = {
		source: 'dokploy' as const,
		// An app the config does not list has no environment to mark.
		environment: tenant.dokploy.find((rule) => rule.name === app)?.environment ?? null,
		sha: null,
		creator: null,
	};
	if (status === 'success') {
		return {
			kind: 'rollout',
			rollout: {
				...facts,
				// The status of the GitHub Deployment this build is recorded as says that it is live.
				state: 'built',
				title: app,
				incident: {
					event: 'dokploy.deployed',
					signal: {
						status: 'resolved',
						source: 'dokploy',
						key,
						at,
						noteHtml: p(m.buildPassesAgainHtml(app)),
					},
				},
				work: { kind: 'record', build: { app, at, url } },
			},
		};
	}
	const project = optString(body.projectName);
	const detail = link(url, m.dokployDeploys);
	const signal: IncidentSignal = {
		status: 'firing',
		source: 'dokploy',
		key,
		occurrence: at,
		at,
		title: truncate(`${m.buildFailed}: ${app}`, 200),
		bodyHtml: [
			p(m.buildAppHtml(app, project)),
			errorBlock(body.errorMessage),
			detail ? p(detail) : '',
		].join(''),
		noteHtml: p(`${m.buildFailed}: <code>${esc(app)}</code>`),
		priority: 'high',
		label: 'deploy-failed',
	};
	return {
		kind: 'rollout',
		rollout: {
			...facts,
			state: 'failed',
			title: signal.title,
			incident: { event: 'dokploy.failed', signal },
			work: null,
		},
	};
}

function backup(
	body: Record<string, unknown>,
	title: string,
	status: string | null,
	m: Messages,
): DokployDelivery {
	const app = optString(body.applicationName);
	if (app === null) throw new BadPayload(`dokploy: ${title} without applicationName`);
	if (status !== 'success' && status !== 'error')
		throw new BadPayload(`dokploy: ${title} with an unknown status`);
	const volume = title.startsWith('Volume');
	const part = optString(volume ? body.volumeName : body.databaseName);
	const name = part === null ? app : `${app}/${part}`;
	const key = `dokploy:${name}:backup`;
	const at = timestampOf(body);
	if (status === 'success') {
		return {
			kind: 'backup',
			report: {
				event: 'dokploy.resolved',
				signal: {
					status: 'resolved',
					source: 'dokploy',
					key,
					at,
					noteHtml: p(m.backupPassesAgainHtml(name)),
				},
			},
		};
	}
	return {
		kind: 'backup',
		report: {
			event: 'dokploy.failed',
			signal: {
				status: 'firing',
				source: 'dokploy',
				key,
				occurrence: at,
				at,
				title: truncate(`${m.backupFailed}: ${name}`, 200),
				bodyHtml: [p(m.backupTargetHtml(volume, name)), errorBlock(body.errorMessage)].join(''),
				noteHtml: p(`${m.backupFailed}: <code>${esc(name)}</code>`),
				priority: 'high',
				label: 'alert',
			},
		},
	};
}

function errorBlock(value: unknown): string {
	const text = optString(value);
	return text === null ? '' : p(`<code>${esc(truncate(text, ERROR_MAX))}</code>`);
}

/** The event's own time: it orders deploys and names one firing, so a missing or unparseable one is a bad payload. */
function timestampOf(body: Record<string, unknown>): string {
	const raw = optString(body.timestamp);
	const date = new Date(raw ?? Number.NaN);
	if (Number.isNaN(date.getTime()))
		throw new BadPayload('dokploy: event without a valid timestamp');
	return date.toISOString();
}

/**
 * Records a successful deploy as a GitHub Deployment plus a success status. Dokploy's notification names no
 * commit, so the sha is the head of the app's branch at notification time, read through the tenant's App;
 * the description says so. Public repositories are never written to (a deploy record there would publish it): a visibility that is not
 * private/internal, or unknown, stops before any write.
 * `github` — the runtime's lookup: the client of the App whose owner owns the repo, null — no App is installed on it.
 */
export async function recordDokployDeploy(
	deps: { tenant: Tenant; github: (repo: string) => Promise<GitHubApi | null> },
	build: DokployBuild,
): Promise<{
	action: 'recorded' | 'unmapped' | 'no_sha' | 'public_repo' | 'no_app';
	deploymentId?: number;
}> {
	const rule = deps.tenant.dokploy.find((app) => app.name === build.app);
	if (rule === undefined) return { action: 'unmapped' };
	const github = await deps.github(rule.repo);
	if (github === null) return { action: 'no_app' };
	const visibility = await github.repoVisibility(rule.repo);
	if (visibility === null) return { action: 'no_app' };
	if (visibility === 'public') return { action: 'public_repo' };
	const sha = await github.branchHead(rule.repo, rule.branch);
	if (sha === null) return { action: 'no_sha' };
	const deploymentId = await github.createDeployment(rule.repo, {
		sha,
		environment: rule.environment,
		description: truncate(
			messages(deps.tenant.locale).dokployDeployDescription(rule.branch),
			DESCRIPTION_MAX,
		),
	});
	await github.createDeploymentStatus(rule.repo, deploymentId, 'success', build.url);
	return { action: 'recorded', deploymentId };
}
