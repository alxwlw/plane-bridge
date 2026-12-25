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
	/**
	 * This event is a deploy of `sha` that took effect `at` (ISO): from here on it stands in for the cursor, which
	 * is written only when the event is done. It is weighed against GitHub as the cursor is, so a job that runs late
	 * does not undo a later deploy GitHub already records.
	 */
	arrived(repo: string, environment: string, sha: string, at: string): void;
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

/** A deploy the hub knows of: the cursor, or the deploy of the event itself. */
type Known = { sha: string; at: string };

/**
 * The commit an environment runs: that of the later of the deploy the hub knows of and the last successful one
 * GitHub records, GitHub's when both carry one time. The hub knows of the event's own deploy, or else of the last
 * one it handled (the cursor). Only the hub knows of a promote, only GitHub of a deploy whose delivery was lost.
 * Neither — null.
 */
async function runningSha(
	github: GitHubApi,
	hub: () => Known | null,
	repo: string,
	environment: string,
): Promise<string | null> {
	const recorded = await lastSuccess(github, repo, environment);
	// Read after the await, so the cursor is the freshest one.
	const known = hub();
	if (recorded === null) return known?.sha ?? null;
	if (known === null || Date.parse(recorded.at) >= Date.parse(known.at)) return recorded.sha;
	return known.sha;
}

export function environmentsOf(deps: Pick<EventDeps, 'github' | 'cursor'>): Environments {
	/** The deploy of the event itself, per environment: it takes the place of the cursor. */
	const arrivals = new Map<string, Known>();
	const standing = kept<string | null>();
	const contained = kept<boolean>();
	const check = async (repo: string, environment: string, sha: string): Promise<boolean> => {
		const github = await deps.github(repo);
		if (!github) return false;
		const hub = () =>
			arrivals.get(JSON.stringify([repo, environment])) ?? deps.cursor.get(repo, environment);
		const running = await standing([repo, environment], () =>
			runningSha(github, hub, repo, environment),
		);
		if (running === null) return false;
		const comparison = await github.compare(repo, sha, running);
		return (
			comparison !== null && (comparison.status === 'ahead' || comparison.status === 'identical')
		);
	};
	return {
		contains: (repo, environment, sha) =>
			contained([repo, environment, sha], () => check(repo, environment, sha)),
		arrived: (repo, environment, sha, at) => {
			arrivals.set(JSON.stringify([repo, environment]), { sha, at });
		},
	};
}
