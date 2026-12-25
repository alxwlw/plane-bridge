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

/** The newest of them that succeeded, among those `accept` lets through; `at` — when it succeeded. null — none. */
export async function lastSuccess(
	github: GitHubApi,
	repo: string,
	environment: string,
	accept: (deployment: Deployment) => boolean = () => true,
): Promise<(Deployment & { at: string }) | null> {
	for (const deployment of await recentDeployments(github, repo, environment)) {
		if (!accept(deployment)) continue;
		const status = await github.latestStatus(repo, deployment.id);
		if (status?.state === 'success') return { ...deployment, at: status.at };
	}
	return null;
}

/** What the environments run, as one event sees it. An answer is kept for the event, a failed lookup is not. */
export type Environments = {
	/** Does the environment run a commit that contains `sha`? Nothing known of the environment — false. */
	contains(repo: string, environment: string, sha: string): Promise<boolean>;
	/** This event is a deploy: from here on the environment runs `sha`, whatever the cursor and GitHub say. */
	arrived(repo: string, environment: string, sha: string): void;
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

/**
 * The commit an environment runs: that of the later of the last deploy the hub handled (the cursor) and the last
 * successful one GitHub records, GitHub's when both carry one time. The cursor alone knows of a promote, GitHub
 * alone of a deploy whose delivery was lost. Neither — null.
 */
async function runningSha(
	github: GitHubApi,
	cursors: EventDeps['cursor'],
	repo: string,
	environment: string,
): Promise<string | null> {
	const recorded = await lastSuccess(github, repo, environment);
	const cursor = cursors.get(repo, environment);
	if (recorded === null) return cursor?.sha ?? null;
	if (cursor === null || Date.parse(recorded.at) >= Date.parse(cursor.at)) return recorded.sha;
	return cursor.sha;
}

export function environmentsOf(deps: Pick<EventDeps, 'github' | 'cursor'>): Environments {
	/** The deploy of the event itself: its cursor is written only when the event is done. */
	const arrivals = new Map<string, string>();
	const standing = kept<string | null>();
	const contained = kept<boolean>();
	const check = async (repo: string, environment: string, sha: string): Promise<boolean> => {
		const github = await deps.github(repo);
		if (!github) return false;
		const running =
			arrivals.get(JSON.stringify([repo, environment])) ??
			(await standing([repo, environment], () =>
				runningSha(github, deps.cursor, repo, environment),
			));
		if (running === null) return false;
		const comparison = await github.compare(repo, sha, running);
		return (
			comparison !== null && (comparison.status === 'ahead' || comparison.status === 'identical')
		);
	};
	return {
		contains: (repo, environment, sha) =>
			contained([repo, environment, sha], () => check(repo, environment, sha)),
		arrived: (repo, environment, sha) => {
			arrivals.set(JSON.stringify([repo, environment]), sha);
		},
	};
}
