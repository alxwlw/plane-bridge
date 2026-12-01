import { utc } from '@alxwlw/plane-kit/html';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import { describeError } from '@alxwlw/plane-kit/log';

import { PRIORITIES } from '../plane.ts';
import {
	COMMENT_MAX,
	COMMENTS_SHOWN,
	DESCRIPTION_MAX,
	fanOut,
	findByKey,
	ITEMS_MAX,
	joinErrors,
	pickWorkspaces,
	safeLine,
	safeText,
	TITLE_MAX,
	type ToolDeps,
	type ToolResult,
} from './common.ts';

type WsError = { workspace: string; error: string };

function withErrors<T extends object>(data: T, errors: WsError[]): T | (T & { errors: WsError[] }) {
	return errors.length > 0 ? { ...data, errors } : data;
}

export async function listProjects(
	deps: ToolDeps,
	args: { workspace?: string },
): Promise<ToolResult> {
	const picked = pickWorkspaces(deps, args.workspace);
	if (typeof picked === 'string') return { ok: false, error: picked };
	const { done, errors } = await fanOut(picked, (ws) => ws.plane.projects());
	if (done.length === 0 && errors.length > 0) return { ok: false, error: joinErrors(errors) };
	const projects = done.flatMap(({ ws, value }) =>
		value
			.map((p) => ({
				workspace: ws.id,
				identifier: safeLine(p.identifier, TITLE_MAX),
				name: safeLine(p.name, TITLE_MAX),
			}))
			.sort((a, b) => (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0)),
	);
	return { ok: true, data: withErrors({ projects }, errors) };
}

function priorityRank(priority: string): number {
	const at = PRIORITIES.indexOf(priority as (typeof PRIORITIES)[number]);
	return at === -1 ? PRIORITIES.length : at;
}

export async function myItems(deps: ToolDeps, args: { workspace?: string }): Promise<ToolResult> {
	const picked = pickWorkspaces(deps, args.workspace);
	if (typeof picked === 'string') return { ok: false, error: picked };
	const { done, errors } = await fanOut(picked, (ws) => ws.plane.openItemsOf(ws.ownerId));
	if (done.length === 0 && errors.length > 0) return { ok: false, error: joinErrors(errors) };
	const all = done.flatMap(({ ws, value }) =>
		value.map((row) => {
			const key = `${row.projectIdentifier}-${row.sequenceId}`;
			return {
				key,
				workspace: ws.id,
				title: safeLine(row.name, TITLE_MAX),
				state: safeLine(row.stateName, TITLE_MAX),
				stateGroup: row.stateGroup,
				priority: row.priority,
				due: row.targetDate,
				url: workItemUrl(deps.webUrl, ws.slug, key),
			};
		}),
	);
	all.sort((a, b) => {
		if (a.due !== b.due) {
			if (a.due === null) return 1;
			if (b.due === null) return -1;
			return a.due < b.due ? -1 : 1;
		}
		const byPriority = priorityRank(a.priority) - priorityRank(b.priority);
		if (byPriority !== 0) return byPriority;
		return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
	});
	const items = all.slice(0, ITEMS_MAX);
	const data = withErrors({ items }, errors);
	return { ok: true, data: all.length > ITEMS_MAX ? { ...data, truncated: true } : data };
}

export async function itemCard(
	deps: ToolDeps,
	args: { key: string; workspace?: string },
): Promise<ToolResult> {
	const found = await findByKey(deps, args.key, args.workspace);
	if ('error' in found) return { ok: false, error: found.error };
	const { ws, item } = found;
	try {
		// Both ids come from Plane's own answer, never from the agent's input.
		const [members, comments] = await Promise.all([
			ws.plane.members(),
			ws.plane.comments(item.projectId, item.id),
		]);
		const names = new Map(members.map((m) => [m.id, safeLine(m.displayName, TITLE_MAX)]));
		const nameOf = (id: string | null): string =>
			(id === null ? undefined : names.get(id)) ?? 'unknown';
		const ordered = [...comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
		const key = `${item.projectIdentifier}-${item.sequenceId}`;
		return {
			ok: true,
			data: {
				key,
				workspace: ws.id,
				title: safeLine(item.name, TITLE_MAX),
				state: safeLine(item.stateName, TITLE_MAX),
				stateGroup: item.stateGroup,
				priority: item.priority,
				due: item.targetDate,
				assignees: item.assignees.map(nameOf),
				url: workItemUrl(deps.webUrl, ws.slug, key),
				description: safeText(item.descriptionHtml ?? '', DESCRIPTION_MAX),
				comments: ordered.slice(-COMMENTS_SHOWN).map((c) => ({
					author: nameOf(c.actorId),
					at: utc(c.createdAt),
					text: safeText(c.html, COMMENT_MAX),
				})),
				commentsTotal: comments.length,
			},
		};
	} catch (err) {
		return { ok: false, error: describeError(err) };
	}
}
