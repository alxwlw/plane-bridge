import { esc } from '@alxwlw/plane-kit/html';

import type { DeliveryConfig } from '../config.ts';
import { matchRepo } from '../config.ts';
import type { Pull } from '../github/client.ts';
import type { Messages } from '../i18n.ts';
import type { StateSummary } from '../plane.ts';
import type { EventDeps } from './deps.ts';
import { ownedKeys, PULL_URL, pullUrl } from './keys.ts';
import { type Candidate, refusal, standingOf } from './position.ts';

export const SOURCE = 'plane-hooks';

export type SyncCause =
	| { kind: 'pr'; pull: Pull; deliveryId: string }
	| { kind: 'deploy'; repo: string; environment: string; sha: string };
export type SyncResult = {
	key: string;
	action: 'moved' | 'noop' | 'skipped';
	from?: string;
	to?: string;
	reason?: string;
};

/** The cause of a move as the journal names it: `pr:<repo>#<number>` or `deploy:<repo>:<environment>:<sha>`. */
export function causeKey(cause: SyncCause): string {
	return cause.kind === 'pr'
		? `pr:${cause.pull.repo}#${cause.pull.number}`
		: `deploy:${cause.repo}:${cause.environment}:${cause.sha}`;
}

/** The PRs the work item belongs to: its links plus `extra`, minus those the hub cannot see or that name another task. */
async function pullsOf(
	deps: EventDeps,
	delivery: DeliveryConfig,
	key: string,
	item: { id: string; project: string },
	identifiers: ReadonlySet<string>,
	extra: readonly Pull[],
): Promise<Candidate[]> {
	const found: Candidate[] = [];
	const seen = new Set<string>();
	const consider = (pull: Pull) => {
		const rule = matchRepo(delivery.repos, pull.repo);
		if (rule && ownedKeys(pull, identifiers).includes(key)) found.push({ pull, rule });
	};
	for (const pull of extra) {
		const url = pullUrl(pull.repo, pull.number);
		if (seen.has(url)) continue;
		seen.add(url);
		consider(pull);
	}
	for (const link of await deps.plane.listLinks(item.project, item.id)) {
		const match = PULL_URL.exec(link.url);
		if (!match || seen.has(link.url)) continue;
		seen.add(link.url);
		const repo = match[1] as string;
		if (!matchRepo(delivery.repos, repo)) continue;
		const github = await deps.github(repo);
		if (!github) continue;
		const pull = await github.getPull(repo, Number(match[2]));
		if (pull) consider(pull);
	}
	return found;
}

function transitionComment(
	m: Messages,
	cause: SyncCause,
	stateName: string,
): { reason: string; html: string } {
	if (cause.kind === 'pr') {
		const label = `${cause.pull.repo}#${cause.pull.number}`;
		return {
			reason: `pr:${label}:${cause.deliveryId}`,
			html: `<p>${m.transitionPrHtml(stateName, `<a href="${esc(pullUrl(cause.pull.repo, cause.pull.number))}">${esc(label)}</a>`)}</p>`,
		};
	}
	return {
		reason: `deploy:${cause.repo}:${cause.environment}:${cause.sha}`,
		html: `<p>${m.transitionDeployHtml(stateName, cause.sha.slice(0, 7), cause.environment)}</p>`,
	};
}

/** Decides where the work item `key` stands by all its PRs and moves it there, forward only. */
export async function syncTask(
	deps: EventDeps,
	key: string,
	cause: SyncCause,
	extra: readonly Pull[] = [],
): Promise<SyncResult> {
	const skipped = (reason: string): SyncResult => ({ key, action: 'skipped', reason });
	const noop = (reason: string): SyncResult => ({ key, action: 'noop', reason });
	const delivery = deps.tenant.delivery;
	if (delivery === null) return skipped('delivery off');

	const item = await deps.plane.getWorkItemByKey(key);
	if (item === null) return skipped('unknown key');
	const identifier = key.slice(0, key.lastIndexOf('-'));
	if (deps.tenant.incidents?.project === identifier) return skipped('incident project');

	const identifiers = await deps.identifiers();
	for (const name of Object.keys(delivery.projects)) {
		if (!identifiers.has(name)) deps.warnOnce(`project_missing:${name}`, { project: name });
	}
	const candidates = await pullsOf(deps, delivery, key, item, identifiers, extra);

	let loaded: Promise<readonly StateSummary[]> | undefined;
	const states = () => (loaded ??= deps.states(item.project));
	const standing = await standingOf({
		candidates,
		delivery,
		project: identifier,
		states,
		contains: (repo, environment, sha) => deps.environments.contains(repo, environment, sha),
	});
	for (const name of standing.missing)
		deps.warnOnce(`state_missing:${identifier}:${name}`, { project: identifier, state: name });
	if (standing.kind === 'nowhere') return noop(standing.reason);
	const target = standing.state;

	// The task may have been moved by a person while the awaits above ran: decide on a fresh read.
	const fresh = await deps.plane.getWorkItem(item.project, item.id);
	const held = (list: readonly StateSummary[]) => list.find((s) => s.id === fresh.state);
	// A state made after the list was read: the event is not repeated, so the list is.
	const current =
		held(await states()) ??
		held(await deps.states(item.project, (list) => held(list) !== undefined));
	if (!current) return noop('unknown state');
	const refused = refusal(current, target, delivery.hold);
	if (refused !== null) return noop(refused);

	// Comment first: its external_id makes a repeat harmless (409), so a failed state write is retried whole.
	const { reason, html } = transitionComment(deps.messages, cause, target.name);
	await deps.plane.createComment(item.project, item.id, {
		comment_html: html,
		// Plane's duplicate check spans the project: the work item id keeps two tasks of one PR apart.
		external_id: `state:${item.id}:${target.id}:${reason}`,
		external_source: SOURCE,
	});
	await deps.plane.setWorkItemState(item.project, item.id, target.id);
	deps.moved({ key, from: current.name, to: target.name, cause: causeKey(cause) });
	return { key, action: 'moved', from: current.name, to: target.name };
}
