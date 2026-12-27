import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { esc, link, p, truncate } from '@alxwlw/plane-kit/html';
import { isRecord } from '@alxwlw/plane-kit/record';

import type { Messages } from './i18n.ts';
import type { IncidentSignal } from './incident.ts';
import { BadPayload, optString } from './payload.ts';
import type { Rollout } from './rollout.ts';

const TITLE_MAX = 200;
const BRANCH_MAX = 80;

export type DeployTarget = 'production' | 'staging' | 'preview';

/** 40 hex digits — the only shape an HMAC-SHA1 signature can take; anything else fails before the body is read. */
export function isVercelSignatureShaped(header: string | null): header is string {
	return header !== null && /^[0-9a-f]{40}$/i.test(header);
}

/** `x-vercel-signature` is the hex HMAC-SHA1 of the raw body keyed with the webhook secret (Vercel «Securing webhooks»). */
export function verifyVercelSignature(
	raw: Uint8Array,
	header: string | null,
	secret: string,
): boolean {
	if (!isVercelSignatureShaped(header)) return false;
	const expected = createHmac('sha1', secret).update(raw).digest();
	return timingSafeEqual(expected, Buffer.from(header, 'hex'));
}

export type VercelPreview = {
	/** The Vercel project name (`payload.deployment.name`). */
	project: string;
	/** `<org>/<repo>` from the deployment meta; null for a deploy without git metadata. */
	repo: string | null;
	branch: string | null;
	url: string;
	sha: string | null;
};
/** A promote or a rollback: which commit of which project now takes the traffic. */
export type VercelSwitch = {
	kind: 'promoted' | 'rolled_back';
	project: string;
	repo: string | null;
	sha: string | null;
	/** When the event itself happened (its own `createdAt`): the order of deploys on an environment. */
	at: string;
	url: string | null;
};
/** What a Vercel delivery means for plane-hooks: GitHub Deployments carry the deploys, Vercel adds the rest. */
export type VercelDelivery =
	| { kind: 'rollout'; id: string | null; rollout: Rollout }
	/** An instant rollback: the body names no commit. */
	| { kind: 'unresolved'; project: string; toDeploymentId: string }
	| { kind: 'ignored'; type: string };

/**
 * Vercel account webhook → what it says about one rollout. deployment.error opens or extends an incident keyed by
 * project + target + branch; deployment.succeeded resolves it (a preview additionally yields the preview link;
 * production is only built, its promote says it is live); promote and rollback are the switch of production
 * traffic. `id` is the event's own, null when the body has none. Other types are ignored. Throws BadPayload on a
 * body Vercel would not send.
 *
 * Seen live (observed on a live preview redeploy): `payload.target` is null for a preview, `meta.githubCommitOrg` /
 * `githubCommitRepo` / `githubCommitRef` / `githubCommitSha` are present, `meta.githubPrId` is a string, and
 * `deployment.created` arrives before `deployment.succeeded` (it is ignored). promote and rollback were not captured.
 */
export function parseVercelEvent(body: unknown, m: Messages): VercelDelivery {
	if (!isRecord(body)) throw new BadPayload('vercel: body is not an object');
	const type = optString(body.type);
	if (type === null) throw new BadPayload('vercel: no event type');
	if (type === 'deployment.promoted' || type === 'deployment.rollback')
		return parseSwitch(body, type === 'deployment.promoted' ? 'promoted' : 'rolled_back');
	if (type !== 'deployment.error' && type !== 'deployment.succeeded')
		return { kind: 'ignored', type };

	const payload = isRecord(body.payload) ? body.payload : {};
	const deployment = isRecord(payload.deployment) ? payload.deployment : {};
	const project = isRecord(payload.project) ? payload.project : {};
	const deploymentId = optString(deployment.id);
	const projectId = optString(project.id);
	const name = optString(deployment.name);
	const host = optString(deployment.url);
	if (deploymentId === null || projectId === null || name === null || host === null) {
		throw new BadPayload(`vercel: ${type} without deployment id/name/url or project id`);
	}

	const meta = isRecord(deployment.meta) ? deployment.meta : {};
	const ref = optString(meta.githubCommitRef);
	const branch = ref ?? 'unknown';
	const sha = optString(meta.githubCommitSha);
	const sha7 = sha?.slice(0, 7);
	const message = optString(meta.githubCommitMessage);
	const target = deployTarget(payload.target);
	const inspector = optString(isRecord(payload.links) ? payload.links.deployment : undefined);
	const url = /^https?:\/\//i.test(host) ? host : `https://${host}`;
	const key = `deploy:${projectId}:${target}:${branchKey(branch)}`;
	const at = timestamp(body.createdAt);
	const label = sha7 ?? deploymentId;
	const said = {
		source: 'vercel',
		environment: target === 'preview' ? null : target,
		sha,
		creator: null,
	} as const;

	if (type === 'deployment.error') {
		const links = [link(inspector, m.vercelInspector), link(url, url)].filter(
			(html): html is string => html !== null,
		);
		const signal: IncidentSignal = {
			status: 'firing',
			source: 'vercel',
			key,
			occurrence: deploymentId,
			at,
			title: truncate(`${m.deployFailed}: ${name} (${target}) · ${branch}`, TITLE_MAX),
			bodyHtml: [
				p(m.vercelProjectHtml(name, target, branch)),
				sha ? p(m.commitHtml(`<code>${esc(sha)}</code>`)) : '',
				message ? p(esc(message)) : '',
				links.length > 0 ? p(links.join(' · ')) : '',
			].join(''),
			noteHtml: p(
				`${m.deployFailed}: ${link(inspector, deploymentId) ?? `<code>${esc(deploymentId)}</code>`}${sha7 ? ` · <code>${esc(sha7)}</code>` : ''}`,
			),
			priority: target === 'production' ? 'high' : 'medium',
			label: 'deploy-failed',
		};
		return {
			kind: 'rollout',
			id: optString(body.id),
			rollout: {
				...said,
				state: 'failed',
				title: m.vercelFailedSummary(name, target, label),
				incident: { event: 'deployment.error', signal },
				work: null,
			},
		};
	}

	const resolved: IncidentSignal = {
		status: 'resolved',
		source: 'vercel',
		key,
		at,
		noteHtml: p(m.deployPassesAgainHtml(sha7 ?? deploymentId)),
	};
	return {
		kind: 'rollout',
		id: optString(body.id),
		rollout: {
			...said,
			state: target === 'production' ? 'built' : 'live',
			title: `${name} → ${target} · ${label}`,
			incident: { event: 'deployment.succeeded', signal: resolved },
			work:
				target === 'preview'
					? {
							kind: 'preview',
							preview: { project: name, repo: repoOf(meta), branch: ref, url, sha },
						}
					: null,
		},
	};
}

/**
 * promote / rollback: fields per the Vercel webhook docs (not captured live); a rollback event carries no
 * `payload.deployment` there, only `fromDeploymentId` / `toDeploymentId`, so without a Vercel API key its sha is
 * unknown and it is `unresolved`.
 */
function parseSwitch(
	body: Record<string, unknown>,
	kind: 'promoted' | 'rolled_back',
): VercelDelivery {
	const payload = isRecord(body.payload) ? body.payload : {};
	const deployment = isRecord(payload.deployment) ? payload.deployment : {};
	const projectId = optString(isRecord(payload.project) ? payload.project.id : undefined);
	const deploymentId = optString(deployment.id);
	const toDeploymentId = optString(payload.toDeploymentId);
	const name = optString(deployment.name);
	const host = optString(deployment.url);
	if (kind === 'promoted') {
		if (deploymentId === null || name === null)
			throw new BadPayload('vercel: deployment.promoted without deployment id or name');
	} else if (toDeploymentId === null || (projectId === null && name === null)) {
		throw new BadPayload('vercel: deployment.rollback without toDeploymentId or project');
	}
	const meta = metaOf(body);
	const project = (name ?? projectId) as string;
	const sha = optString(meta.githubCommitSha);
	const at = eventTime(body.createdAt);
	if (kind === 'rolled_back' && sha === null)
		return { kind: 'unresolved', project, toDeploymentId: toDeploymentId as string };
	return {
		kind: 'rollout',
		id: optString(body.id),
		rollout: {
			source: 'vercel',
			state: 'live',
			environment: 'production',
			sha,
			title: `${project} → production · ${sha?.slice(0, 7) ?? deploymentId}`,
			creator: null,
			incident: null,
			work: {
				kind: 'switch',
				switched: {
					kind,
					project,
					repo: repoOf(meta),
					sha,
					at,
					url: host === null ? null : /^https?:\/\//i.test(host) ? host : `https://${host}`,
				},
			},
		},
	};
}

function metaOf(body: unknown): Record<string, unknown> {
	const payload = isRecord(body) && isRecord(body.payload) ? body.payload : {};
	const deployment = isRecord(payload.deployment) ? payload.deployment : {};
	return isRecord(deployment.meta) ? deployment.meta : {};
}

function repoOf(meta: Record<string, unknown>): string | null {
	const org = optString(meta.githubCommitOrg);
	const repo = optString(meta.githubCommitRepo);
	return org === null || repo === null ? null : `${org}/${repo}`;
}

/** The event's own time — it orders deploys, so a missing or unparseable one is a bad payload, not «now». */
function eventTime(value: unknown): string {
	const date =
		typeof value === 'number' || typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
	if (Number.isNaN(date.getTime())) throw new BadPayload('vercel: event without a valid createdAt');
	return date.toISOString();
}

function deployTarget(value: unknown): DeployTarget {
	return value === 'production' || value === 'staging' ? value : 'preview';
}

/** Plane caps external_id at 255 characters: a long branch name is replaced by a short hash of itself. */
function branchKey(branch: string): string {
	return branch.length > BRANCH_MAX
		? createHash('sha256').update(branch).digest('hex').slice(0, 16)
		: branch;
}

/** Vercel documents createdAt as epoch ms; ISO strings are accepted too. Anything else → receipt time: the value is informational. */
function timestamp(value: unknown): string {
	const date =
		typeof value === 'number' || typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
	return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
