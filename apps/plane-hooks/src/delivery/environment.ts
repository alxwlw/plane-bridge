import type { Deployment, GitHubApi } from '../github/client.ts';
import type { EventDeps } from './deps.ts';

const RECENT_DEPLOYMENTS = 20;

/** The last deployments of an environment, newest first: no lookup goes further back than these 20. */
export function recentDeployments(
	github: GitHubApi,
	repo: string,
	environment: string,
): Promise<Deployment[]> {
	return github.listDeployments(repo, environment, RECENT_DEPLOYMENTS);
}

/** The newest of them that succeeded, among those `accept` lets through; null — none. */
export async function lastSuccess(
	github: GitHubApi,
	repo: string,
	environment: string,
	accept: (deployment: Deployment) => boolean = () => true,
): Promise<Deployment | null> {
	for (const deployment of await recentDeployments(github, repo, environment)) {
		if (!accept(deployment)) continue;
		if ((await github.latestState(repo, deployment.id)) === 'success') return deployment;
	}
	return null;
}

/** What the environments run, as one event sees it. An answer is kept for the event, a failed lookup is not. */
export type Environments = {
	/** Does the environment run a commit that contains `sha`? Nothing known of the environment — false. */
	contains(repo: string, environment: string, sha: string): Promise<boolean>;
};

/** `ask` once per key; a failed lookup is not an answer, so the next ask repeats it. */
function kept<T>(): (key: readonly string[], ask: () => Promise<T>) => Promise<T> {
	const answers = new Map<string, Promise<T>>();
	return (key, ask) => {
		const id = JSON.stringify(key);
		let answer = answers.get(id);
		if (!answer) {
			answer = ask();
			answers.set(id, answer);
			answer.catch(() => answers.delete(id));
		}
		return answer;
	};
}

export function environmentsOf(deps: Pick<EventDeps, 'github'>): Environments {
	/** The deployment an environment runs. */
	const standing = kept<Deployment | null>();
	const contained = kept<boolean>();
	const check = async (repo: string, environment: string, sha: string): Promise<boolean> => {
		const github = await deps.github(repo);
		if (!github) return false;
		const running = await standing([repo, environment], () =>
			lastSuccess(github, repo, environment),
		);
		if (running === null) return false;
		const comparison = await github.compare(repo, sha, running.sha);
		return (
			comparison !== null && (comparison.status === 'ahead' || comparison.status === 'identical')
		);
	};
	return {
		contains: (repo, environment, sha) =>
			contained([repo, environment, sha], () => check(repo, environment, sha)),
	};
}
