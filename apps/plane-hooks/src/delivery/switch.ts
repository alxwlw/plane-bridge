import type { GitHubApi } from '../github/client.ts';
import { madeByVercel } from '../rollout.ts';
import type { VercelSwitch } from '../vercel.ts';
import type { DeployFact } from './deploy.ts';
import type { EventDeps } from './deps.ts';
import { recentDeployments } from './environment.ts';

/** The deploy a promote or a rollback stands for; null — no repo or commit, no App, or no record of vercel[bot]. */
export async function switchFact(
	deps: Pick<EventDeps, 'github'>,
	switched: VercelSwitch,
): Promise<DeployFact | null> {
	const github = switched.repo === null ? null : await deps.github(switched.repo);
	return github === null ? null : vercelDeployFact(github, switched);
}

/**
 * The GitHub deploy a Vercel promote / rollback stands for. `at` is the time of the promote/rollback event itself
 * (`switched.at`): handleDeploy orders deploys by it and drops a fact older than its cursor as stale, so neither the
 * processing time nor the deployment's creation time may stand in. `deploymentId` is null — GitHub has no record
 * of the switch. The environment is the one where `vercel[bot]` has a Deployment record of `sha`. Observed on the
 * GitHub API rows: `Production` for a repository with one Vercel project (older records `Production – <project>`), and
 * `Production – <project>` for the projects of a repository with several; a preview is `Preview`. The
 * promote and rollback bodies are not captured live — per the Vercel docs a rollback carries only
 * `fromDeploymentId` / `toDeploymentId`, no sha, so it never gets here: the server answers it with a
 * `vercel.rollback.unresolved` warn line (resolving the id would need a Vercel API key). No repo, sha or such a
 * record → null. A deployment whose creator is gone (null) is not `vercel[bot]`.
 */
async function vercelDeployFact(
	github: GitHubApi,
	switched: VercelSwitch,
): Promise<DeployFact | null> {
	const { repo, sha } = switched;
	if (repo === null || sha === null) return null;
	for (const environment of ['Production', `Production – ${switched.project}`]) {
		const found = (await recentDeployments(github, repo, environment)).some(
			(deployment) => deployment.sha === sha && madeByVercel(deployment.creator),
		);
		if (found)
			return {
				repo,
				environment,
				sha,
				deploymentId: null,
				logUrl: switched.url,
				at: switched.at,
			};
	}
	return null;
}
