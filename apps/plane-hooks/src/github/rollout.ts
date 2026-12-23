import { esc, link, p, truncate } from '@alxwlw/plane-kit/html';

import { matchRepo, type Tenant } from '../config.ts';
import type { DeployFact } from '../delivery/deploy.ts';
import { messages } from '../i18n.ts';
import type { Rollout } from '../rollout.ts';
import type { GitHubEvent } from './webhook.ts';

const TITLE_MAX = 200;

type StatusEvent = Extract<GitHubEvent, { kind: 'deployment_status' }>;

/**
 * The deploy a successful `deployment_status` stands for. `at` is that status's own `created_at` (`event.at`):
 * handleDeploy orders the deploys of an environment by it and drops one older than its cursor as stale, so
 * neither the processing time nor the deployment's creation time may stand in.
 */
function deployFact(event: StatusEvent): DeployFact {
	return {
		repo: event.deployment.repo,
		environment: event.deployment.environment,
		sha: event.deployment.sha,
		deploymentId: event.deployment.id,
		logUrl: event.logUrl,
		at: event.at,
	};
}

/**
 * The rollout a `deployment_status` stands for; null — none. A success is a deploy whatever its environment; only
 * environments listed in the repo's rule have a mark and an incident. A failed deployment is one incident per repo
 * and environment (`deploy:<repo>:<env>`), which the next successful one resolves.
 */
export function githubRollout(
	event: StatusEvent,
	tenant: Tenant,
	now: () => Date = () => new Date(),
): Rollout | null {
	const { deployment, state } = event;
	const m = messages(tenant.locale);
	if (state !== 'failure' && state !== 'error' && state !== 'success') return null;
	const rule = matchRepo(tenant.delivery?.repos ?? [], deployment.repo);
	const environment = rule?.environments.find((env) => env.name === deployment.environment);
	const common = { source: 'github', sha: deployment.sha, creator: deployment.creator } as const;
	const success = {
		...common,
		state: 'live',
		environment: environment?.name ?? null,
		title: `${deployment.repo} → ${deployment.environment} · ${deployment.sha.slice(0, 7)}`,
		work: { kind: 'deploy', fact: deployFact(event) },
	} as const;
	if (!environment) return state === 'success' ? { ...success, incident: null } : null;

	const key = `deploy:${deployment.repo}:${environment.name}`;
	const sha7 = deployment.sha.slice(0, 7);
	const at = now().toISOString();
	if (state === 'success') {
		return {
			...success,
			incident: {
				event: 'deployment.success',
				signal: {
					status: 'resolved',
					source: 'github',
					key,
					at,
					noteHtml: p(m.deployPassesAgainHtml(sha7)),
				},
			},
		};
	}
	const commitUrl = `https://github.com/${deployment.repo}/commit/${deployment.sha}`;
	const logLink = link(event.logUrl, m.deployLog);
	const title = truncate(
		`${m.deployFailed}: ${deployment.repo} → ${environment.name} · ${sha7}`,
		TITLE_MAX,
	);
	return {
		...common,
		state: 'failed',
		environment: environment.name,
		title,
		work: null,
		incident: {
			event: `deployment.${state}`,
			signal: {
				status: 'firing',
				source: 'github',
				key,
				occurrence: String(deployment.id),
				at,
				title,
				bodyHtml: [
					p(m.deployRepoHtml(deployment.repo, environment.name)),
					p(m.commitHtml(link(commitUrl, sha7) ?? `<code>${esc(sha7)}</code>`)),
					...(logLink ? [p(logLink)] : []),
				].join(''),
				noteHtml: p(`${m.deployFailed}: <code>${esc(sha7)}</code>${logLink ? `, ${logLink}` : ''}`),
				priority: environment.release ? 'urgent' : 'high',
				label: 'deploy-failed',
				env: environment.name,
			},
		},
	};
}
