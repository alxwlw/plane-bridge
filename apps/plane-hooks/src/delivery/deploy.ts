import { esc, link, p } from '@alxwlw/plane-kit/html';
import { describeError } from '@alxwlw/plane-kit/log';

import { matchRepo } from '../config.ts';
import type { Commit, GitHubApi, Pull } from '../github/client.ts';
import type { Messages } from '../i18n.ts';
import {
	publishRelease,
	type ReleaseDraft,
	type ReleaseItem,
	type ReleaseResult,
} from '../release.ts';
import { type EventDeps, withItem } from './deps.ts';
import { lastSuccess } from './environment.ts';
import { ownedKeys } from './keys.ts';
import { SOURCE, type SyncCause, type SyncResult, syncTask } from './sync.ts';

export type DeployFact = {
	repo: string;
	environment: string;
	sha: string;
	/** GitHub deployment id; null — a deploy GitHub has no record of (Vercel promote). */
	deploymentId: number | null;
	logUrl: string | null;
	/**
	 * When the deploy took effect, ISO: GitHub's `created_at` of the success status, Vercel's promote/rollback
	 * event time. handleDeploy orders deploys by it (a fact older than the cursor is stale), so neither the
	 * processing time nor the deployment's creation time may stand in.
	 */
	at: string;
};
export type DeployResult = {
	action: 'ignored' | 'identical' | 'delivered' | 'rolled_back';
	notes: Array<{ key: string; workItemId: string; created: boolean }>;
	synced: SyncResult[];
	release: ReleaseResult | null;
	/** describeError of a failed release (402 on Free and the rest); the deploy itself is done. */
	releaseError: string | null;
	/** The deploy this is the result of: a switch looks its own up. */
	fact: DeployFact;
};

/** A commit that no PR brought in stands for itself: its first message line may still name a work item. */
function commitAsPull(repo: string, commit: Commit): Pull {
	return {
		repo,
		number: 0,
		url: `https://github.com/${repo}/commit/${commit.sha}`,
		title: commit.message.split(/\r?\n/, 1)[0] ?? '',
		body: '',
		head: '',
		base: '',
		draft: false,
		state: 'closed',
		merged: true,
		mergeSha: commit.sha,
	};
}

/** The sha of the deploy before this one, from GitHub: newest successful deployment of the environment below `fact`. */
async function previousFromGitHub(github: GitHubApi, fact: DeployFact): Promise<string | null> {
	const past = await lastSuccess(
		github,
		fact.repo,
		fact.environment,
		(deployment) =>
			deployment.sha !== fact.sha &&
			(fact.deploymentId === null || deployment.id < fact.deploymentId),
	);
	return past?.sha ?? null;
}

type Range = { action: 'identical' } | { action: 'delivered' | 'rolled_back'; commits: Commit[] };

/** The commits this deploy changed on the environment, oldest first; `identical` — nothing changed. */
async function rangeOf(
	deps: EventDeps,
	github: GitHubApi,
	fact: DeployFact,
	previous: string | null,
): Promise<Range> {
	// An unknown message is an empty one here: no key in it, so nothing is moved on a guess.
	const head = async (): Promise<Commit> =>
		(await github.getCommit(fact.repo, fact.sha)) ?? { sha: fact.sha, message: '' };
	if (previous === null) return { action: 'delivered', commits: [await head()] };
	const forward = await github.compare(fact.repo, previous, fact.sha);
	// The previous sha is gone (force-push): only this sha is known; a vanished base is no rollback.
	if (forward === null) return { action: 'delivered', commits: [await head()] };
	if (forward.status === 'identical') return { action: 'identical' };
	if (forward.status === 'behind') {
		// The environment went back: the PRs that were in `previous` and are not in `fact.sha` are rolled back.
		const undone = await github.compare(fact.repo, fact.sha, previous);
		if (undone?.truncated) deps.warnOnce(`compare_truncated:${fact.repo}`, { repo: fact.repo });
		return { action: 'rolled_back', commits: undone?.commits ?? [] };
	}
	if (!forward.truncated) return { action: 'delivered', commits: forward.commits };
	deps.warnOnce(`compare_truncated:${fact.repo}`, { repo: fact.repo });
	// The kept commits are the oldest ones; the deployed head is the one that must not be lost.
	const kept = forward.commits.some((c) => c.sha === fact.sha)
		? forward.commits
		: [...forward.commits, await head()];
	return { action: 'delivered', commits: kept };
}

/** The PRs of the commits, each once; a commit without a PR becomes a stand-in PR. */
async function pullsOfCommits(
	github: GitHubApi,
	repo: string,
	commits: readonly Commit[],
): Promise<Pull[]> {
	const pulls = new Map<string, Pull>();
	for (const commit of commits) {
		const found = await github.mergedPullsForCommit(repo, commit.sha);
		if (found.length === 0) {
			const pseudo = commitAsPull(repo, commit);
			pulls.set(pseudo.url, pseudo);
		}
		for (const pull of found) pulls.set(pull.url, pull);
	}
	return [...pulls.values()];
}

/** `<repo> → <environment> · <sha7>` in code tags, then the run link when the deploy has one. */
function head(m: Messages, label: string, fact: DeployFact): string[] {
	const parts = [
		`${label}: <code>${esc(fact.repo)}</code> → ${esc(fact.environment)}`,
		`<code>${esc(fact.sha.slice(0, 7))}</code>`,
	];
	const run = fact.logUrl === null ? null : link(fact.logUrl, m.run);
	if (run !== null) parts.push(run);
	return parts;
}

/** The "Deployed" note on a work item: where, which commit, and the PRs of this task that were in the deploy. */
function deployedHtml(m: Messages, fact: DeployFact, pulls: readonly Pull[]): string {
	const parts = head(m, m.deployed, fact);
	// A commit without a PR (number 0) has nothing to link: the sha above already names it.
	const prs = pulls
		.filter((pull) => pull.number > 0)
		.map((pull) => link(pull.url, `${pull.repo}#${pull.number}`))
		.filter((html) => html !== null);
	if (prs.length > 0) parts.push(`PR: ${prs.join(', ')}`);
	return p(parts.join(' · '));
}

/** The "Rolled back" note on a work item whose PR left the environment: the environment now stands at `fact.sha`. */
function rolledBackHtml(m: Messages, fact: DeployFact): string {
	return p(head(m, m.rolledBack, fact).join(' · '));
}

/**
 * One GitHub deploy of an environment: "Deployed" (or "Rolled back") on the work items of the PRs it carried, their
 * statuses by `syncTask`, the release of a production deploy, then the cursor. Any thrown error leaves the cursor
 * where it was, so the queue retries the same range; every write is idempotent.
 */
export async function handleDeploy(deps: EventDeps, fact: DeployFact): Promise<DeployResult> {
	const result = (action: DeployResult['action']): DeployResult => ({
		action,
		notes: [],
		synced: [],
		release: null,
		releaseError: null,
		fact,
	});
	const delivery = deps.tenant.delivery;
	const rule = delivery === null ? null : matchRepo(delivery.repos, fact.repo);
	const environment = rule?.environments.find((env) => env.name === fact.environment);
	if (environment === undefined) return result('ignored');
	const github = await deps.github(fact.repo);
	if (github === null) {
		deps.warnOnce(`no_app:${fact.repo}`, { repo: fact.repo });
		return result('ignored');
	}

	const cursor = deps.cursor.get(fact.repo, fact.environment);
	if (cursor?.sha === fact.sha) {
		// Nothing to write to Plane, but the commit stood here later than the cursor knew: without that time a deploy
		// whose delivery was lost in between would still read as the latest. A late redelivery must not move it back.
		if (Date.parse(fact.at) > Date.parse(cursor.at))
			deps.cursor.set(fact.repo, fact.environment, fact.sha, fact.at);
		return result('identical');
	}
	// An older deploy processed after a newer one (a retried delivery) must not read as a rollback.
	if (cursor !== null && Date.parse(fact.at) < Date.parse(cursor.at)) return result('ignored');
	// A lost earlier deploy is caught up by the cursor; the first run asks GitHub for the one before.
	const previous = cursor?.sha ?? (await previousFromGitHub(github, fact));
	const range = await rangeOf(deps, github, fact, previous);
	if (range.action === 'identical') {
		deps.cursor.set(fact.repo, fact.environment, fact.sha, fact.at);
		return result('identical');
	}
	// The cursor still names the previous commit; before the first move the environment is known to run this one.
	deps.environments.arrived(fact.repo, fact.environment, fact.sha);

	const out = result(range.action);
	const m = deps.messages;
	const rolledBack = range.action === 'rolled_back';
	const pulls = await pullsOfCommits(github, fact.repo, range.commits);
	const identifiers = await deps.identifiers();
	// key → the PRs of the range that own it; mentioned-only keys get nothing.
	const byKey = new Map<string, Pull[]>();
	for (const pull of pulls) {
		for (const key of ownedKeys(pull, identifiers))
			byKey.set(key, [...(byKey.get(key) ?? []), pull]);
	}

	const items: ReleaseItem[] = [];
	for (const [key, owned] of byKey) {
		await withItem(deps, key, undefined, async (item) => {
			if (!rolledBack) {
				for (const pull of owned.filter((p) => p.number > 0)) {
					await deps.plane.createLink(item.project, item.id, {
						url: pull.url,
						title: `GitHub: ${pull.repo}#${pull.number}`,
					});
				}
			}
			const comment = await deps.plane.createComment(item.project, item.id, {
				comment_html: rolledBack ? rolledBackHtml(m, fact) : deployedHtml(m, fact, owned),
				// Plane's duplicate check spans the project: the work item id keeps one deploy's notes apart.
				external_id: `${rolledBack ? 'rolledback' : 'deployed'}:${item.id}:${fact.repo}:${fact.environment}:${fact.sha}`,
				external_source: SOURCE,
			});
			out.notes.push({ key, workItemId: item.id, created: comment.created });
			items.push({ key, workItemId: item.id });
			if (!rolledBack) {
				const cause: SyncCause = {
					kind: 'deploy',
					repo: fact.repo,
					environment: fact.environment,
					sha: fact.sha,
				};
				out.synced.push(await syncTask(deps, key, cause, owned));
			}
		});
	}

	if (environment.release && range.action === 'delivered') {
		const headline = pulls.find((pull) => pull.number > 0 && pull.mergeSha === fact.sha)?.title;
		const draft: ReleaseDraft = {
			repository: fact.repo,
			sha: fact.sha,
			at: fact.at,
			runUrl: fact.logUrl ?? '',
			// Newest first, as the draft wants them.
			commits: [...range.commits].reverse(),
			...(headline === undefined ? {} : { headline }),
		};
		try {
			out.release = await publishRelease({ plane: deps.plane, messages: m }, draft, items);
		} catch (err) {
			out.releaseError = describeError(err);
		}
	}
	deps.cursor.set(fact.repo, fact.environment, fact.sha, fact.at);
	return out;
}
