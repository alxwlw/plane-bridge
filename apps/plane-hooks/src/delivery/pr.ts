import { matchRepo } from '../config.ts';
import type { GitHubEvent } from '../github/webhook.ts';
import { type EventDeps, tolerateGone, withItem } from './deps.ts';
import { mentionedKeys, ownedKeys, pullUrl } from './keys.ts';
import { type SyncResult, syncTask } from './sync.ts';

export type PullEvent = Extract<GitHubEvent, { kind: 'pull_request' }>;

/**
 * Links the PR into every work item it names (title and branch: owned; description: mentioned), then syncs the
 * owned ones. A repository without a rule gets the links only; a tenant without `delivery` gets nothing.
 */
export async function handlePullRequest(
	deps: EventDeps,
	event: PullEvent,
): Promise<{ linked: number; synced: SyncResult[] }> {
	const delivery = deps.tenant.delivery;
	if (delivery === null) return { linked: 0, synced: [] };
	const { pull } = event;
	const identifiers = await deps.identifiers();
	const owned = ownedKeys(pull, identifiers);
	const mentioned = mentionedKeys(pull, identifiers);
	const ruled = matchRepo(delivery.repos, pull.repo) !== null;

	let linked = 0;
	const synced: SyncResult[] = [];
	for (const key of [...owned, ...mentioned]) {
		const created = await withItem(deps, key, false, async (item) => {
			const outcome = await deps.plane.createLink(item.project, item.id, {
				url: pullUrl(pull.repo, pull.number),
				title: `GitHub: ${pull.repo}#${pull.number}`,
			});
			return outcome === 'created';
		});
		if (created) linked++;
	}
	if (!ruled) return { linked, synced };
	for (const key of owned) {
		const result = await tolerateGone<SyncResult>(
			deps,
			key,
			{ key, action: 'skipped', reason: 'plane refused' },
			() => syncTask(deps, key, { kind: 'pr', pull, deliveryId: event.deliveryId }, [pull]),
		);
		synced.push(result);
	}
	return { linked, synced };
}
