import { truncate } from '@alxwlw/plane-kit/html';

import type { CheckRunRule, Tenant } from './config.ts';
import type { GitHubApi } from './github/client.ts';
import type { CheckRun } from './github/webhook.ts';

/** GitHub rejects a deployment description over 140 characters. */
const DESCRIPTION_MAX = 140;

/** The rule `run` deploys by: every field of a rule matches (repo case-insensitive) and the run succeeded; else null. */
export function deployRule(rules: readonly CheckRunRule[], run: CheckRun): CheckRunRule | null {
	if (run.conclusion !== 'success' || run.branch === null) return null;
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
 * Records a successful deploy check run as a GitHub Deployment plus a success status, like a Dokploy deploy but
 * with the commit the check run names. Public repositories are never written to; the rule is matched again
 * because the config may have changed while the delivery waited in the inbox.
 * `github` — as SyncDeps.github: the tenant's App client for the repo, null — no App covers it.
 */
export async function recordCheckDeploy(
	deps: { tenant: Tenant; github: (repo: string) => Promise<GitHubApi | null> },
	run: CheckRun,
): Promise<{
	action: 'recorded' | 'unmapped' | 'public_repo' | 'no_app';
	deploymentId?: number;
}> {
	const rule = deployRule(deps.tenant.checks, run);
	if (rule === null) return { action: 'unmapped' };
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
	await github.createDeploymentStatus(rule.repo, deploymentId, 'success', run.detailsUrl);
	return { action: 'recorded', deploymentId };
}
