import { truncate } from '@alxwlw/plane-kit/html';

import type { CheckRunRule, Tenant } from './config.ts';
import type { GitHubApi } from './github/client.ts';
import type { CheckRun } from './github/webhook.ts';

/** GitHub rejects a deployment description over 140 characters. */
const DESCRIPTION_MAX = 140;

/**
 * The deploy state a check run's conclusion stands for: a build that failed or timed out is a failed deploy;
 * `cancelled`, `skipped`, `neutral` and the rest are none.
 */
const DEPLOY_STATE = new Map<string, 'success' | 'failure'>([
	['success', 'success'],
	['failure', 'failure'],
	['timed_out', 'failure'],
]);

function deployState(run: CheckRun): 'success' | 'failure' | null {
	return run.conclusion === null ? null : (DEPLOY_STATE.get(run.conclusion) ?? null);
}

/** The rule `run` reports a deploy by: every field of a rule matches (repo case-insensitive) and the run succeeded, failed or timed out; else null. */
export function deployRule(rules: readonly CheckRunRule[], run: CheckRun): CheckRunRule | null {
	if (deployState(run) === null || run.branch === null) return null;
	const repo = run.repo.toLowerCase();
	return (
		rules.find(
			(rule) =>
				rule.app === run.app &&
				rule.name === run.name &&
				rule.repo.toLowerCase() === repo &&
				rule.branch === run.branch,
		) ?? null
	);
}

/**
 * Records a deploy check run as a GitHub Deployment plus a status, like a Dokploy deploy but with the commit the
 * check run names: `success` takes the common deploy path, `failure` (a failed or timed-out build) opens the
 * deploy incident as any failed GitHub deployment does. Public repositories are never written to; the rule is
 * matched again because the config may have changed while the delivery waited in the inbox.
 * `github` — the runtime's lookup: the client of the App whose owner owns the repo, null — no App is installed on it.
 */
export async function recordCheckDeploy(
	deps: { tenant: Tenant; github: (repo: string) => Promise<GitHubApi | null> },
	run: CheckRun,
): Promise<{
	action: 'recorded' | 'unmapped' | 'public_repo' | 'no_app';
	deploymentId?: number;
}> {
	const rule = deployRule(deps.tenant.checks, run);
	const state = deployState(run);
	if (rule === null || state === null) return { action: 'unmapped' };
	const github = await deps.github(rule.repo);
	if (github === null) return { action: 'no_app' };
	const visibility = await github.repoVisibility(rule.repo);
	if (visibility === null) return { action: 'no_app' };
	if (visibility === 'public') return { action: 'public_repo' };
	const deploymentId = await github.createDeployment(rule.repo, {
		sha: run.sha,
		environment: rule.environment,
		description: truncate(run.name, DESCRIPTION_MAX),
	});
	await github.createDeploymentStatus(rule.repo, deploymentId, state, run.detailsUrl);
	return { action: 'recorded', deploymentId };
}
