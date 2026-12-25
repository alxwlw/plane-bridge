import { esc, link, p } from '@alxwlw/plane-kit/html';

import type { Messages } from '../i18n.ts';
import type { VercelPreview } from '../vercel.ts';
import { type EventDeps, withItem } from './deps.ts';
import { ownedKeys } from './keys.ts';
import { SOURCE } from './sync.ts';

export type PreviewResult = { key: string; action: 'created' | 'updated' | 'noop' };

function previewHtml(m: Messages, preview: VercelPreview): string {
	const parts = [
		m.previewHtml(
			preview.project,
			link(preview.url, preview.url) ?? `<code>${esc(preview.url)}</code>`,
		),
	];
	if (preview.branch !== null) parts.push(m.previewBranchHtml(preview.branch));
	if (preview.sha !== null) parts.push(`<code>${esc(preview.sha.slice(0, 7))}</code>`);
	return p(parts.join(' · '));
}

/** The work items a preview belongs to: the keys of the branch's open PRs, else of the branch name. */
async function keysOf(deps: EventDeps, preview: VercelPreview): Promise<string[]> {
	if (preview.branch === null) return [];
	const identifiers = await deps.identifiers();
	const github = preview.repo === null ? null : await deps.github(preview.repo);
	const pulls =
		github === null || preview.repo === null
			? []
			: await github.openPullsForBranch(preview.repo, preview.branch);
	// Keys in a PR description are mentions: they get no preview.
	if (pulls.length === 0) return ownedKeys({ title: '', head: preview.branch }, identifiers);
	return [...new Set(pulls.flatMap((pull) => ownedKeys(pull, identifiers)))];
}

/**
 * One comment per work item and Vercel project, kept up to date: the first preview creates it, a new link
 * rewrites it, the same link changes nothing. The work item id in `external_id` keeps two work items of one
 * Plane project apart (its duplicate check spans the project).
 */
export async function handlePreview(
	deps: EventDeps,
	preview: VercelPreview,
): Promise<PreviewResult[]> {
	if (deps.tenant.delivery === null) return [];
	const html = previewHtml(deps.messages, preview);
	const results: PreviewResult[] = [];
	for (const key of await keysOf(deps, preview)) {
		const action = await withItem<PreviewResult['action'] | null>(deps, key, null, async (item) => {
			const externalId = `preview:${item.id}:${preview.project}`;
			const comments = await deps.plane.listComments(item.project, item.id);
			const existing = comments.find((comment) => comment.external_id === externalId);
			let commentId = existing?.id;
			let shown = existing?.comment_html ?? null;
			if (commentId === undefined) {
				const made = await deps.plane.createComment(item.project, item.id, {
					comment_html: html,
					external_id: externalId,
					external_source: SOURCE,
				});
				if (made.created) return 'created';
				// Created by a concurrent delivery after our read: its text is unknown, rewrite it.
				commentId = made.id;
				shown = null;
			}
			if (shown?.includes(`href="${esc(preview.url)}"`)) return 'noop';
			await deps.plane.updateComment(item.project, item.id, commentId, html);
			return 'updated';
		});
		if (action !== null) results.push({ key, action });
	}
	return results;
}
