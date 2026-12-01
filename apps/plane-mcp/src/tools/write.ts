import { PlaneApiError } from '@alxwlw/plane-app/http';
import { esc } from '@alxwlw/plane-kit/html';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import { describeError } from '@alxwlw/plane-kit/log';

import { PRIORITIES, type Priority } from '../plane.ts';
import { findByKey, TITLE_MAX, type ToolDeps, type ToolResult } from './common.ts';

/** Description and comment, in code points. */
export const TEXT_MAX = 20_000;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const length = (text: string): number => Array.from(text).length;
const fail = (error: string): ToolResult => ({ ok: false, error });

/** A POST that got no response (timeout, reset) may still have gone through; a failed read sent nothing. */
function writeError(err: unknown): ToolResult {
	const text = describeError(err);
	return fail(
		err instanceof PlaneApiError && err.status === 0 && err.method === 'POST'
			? `${text}; it may have been created: check before retrying`
			: text,
	);
}

/** Agent text → Plane HTML: paragraphs on blank lines, lines joined by <br>, everything escaped. '' → ''. */
export function textToHtml(text: string): string {
	return text
		.replace(/\r\n?/g, '\n')
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter((paragraph) => paragraph !== '')
		.map((paragraph) => `<p>${paragraph.split('\n').map(esc).join('<br>')}</p>`)
		.join('');
}

function isRealDate(value: string): boolean {
	const match = DATE.exec(value);
	if (match === null) return false;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const parsed = new Date(Date.UTC(year, month - 1, day));
	// A day or month out of range rolls the month over, so the month alone tells.
	return parsed.getUTCMonth() === month - 1;
}

export async function createItem(
	deps: ToolDeps,
	args: {
		workspace?: string;
		project: string;
		title: string;
		description?: string;
		priority?: Priority;
		due?: string;
		assignToOwner?: boolean;
	},
): Promise<ToolResult> {
	// All checks that need no API call come first.
	const ids = deps.workspaces.map((w) => w.id);
	const wanted = args.workspace ?? (deps.workspaces.length === 1 ? ids[0] : undefined);
	if (wanted === undefined) return fail(`workspace is required: one of ${ids.join(', ')}`);
	const ws = deps.workspaces.find((w) => w.id === wanted);
	if (ws === undefined)
		return fail(`unknown workspace ${JSON.stringify(wanted)}: one of ${ids.join(', ')}`);

	const title = typeof args.title === 'string' ? args.title.trim() : '';
	if (length(title) < 1 || length(title) > TITLE_MAX)
		return fail(`title must be 1..${TITLE_MAX} characters`);

	const description = args.description ?? '';
	if (length(description) > TEXT_MAX)
		return fail(`description is longer than ${TEXT_MAX} characters`);

	const priority = args.priority ?? 'none';
	if (!PRIORITIES.includes(priority))
		return fail(`priority must be one of ${PRIORITIES.join(', ')}`);

	if (args.due !== undefined && !isRealDate(args.due)) return fail('due must be a date YYYY-MM-DD');

	try {
		const projects = await ws.plane.projects();
		const wantedProject = typeof args.project === 'string' ? args.project.trim().toLowerCase() : '';
		const project = projects.find((p) => p.identifier.toLowerCase() === wantedProject);
		if (project === undefined)
			return fail(
				`no project ${JSON.stringify(args.project)} in ${ws.id}: one of ${projects.map((p) => p.identifier).join(', ')}`,
			);
		// The only assignee that ever goes out is the tenant owner.
		const created = await ws.plane.createItem(project.id, {
			name: title,
			descriptionHtml: textToHtml(description),
			priority,
			targetDate: args.due ?? null,
			assignees: args.assignToOwner === false ? [] : [ws.ownerId],
		});
		const key = `${project.identifier}-${created.sequenceId}`;
		return {
			ok: true,
			data: { key, workspace: ws.id, url: workItemUrl(deps.webUrl, ws.slug, key) },
		};
	} catch (err) {
		return writeError(err);
	}
}

export async function addComment(
	deps: ToolDeps,
	args: { key: string; workspace?: string; text: string },
): Promise<ToolResult> {
	const text = typeof args.text === 'string' ? args.text.trim() : '';
	if (length(text) < 1 || length(text) > TEXT_MAX)
		return fail(`text must be 1..${TEXT_MAX} characters`);
	const found = await findByKey(deps, args.key, args.workspace, { strict: true });
	if ('error' in found) return fail(found.error);
	const { ws, item } = found;
	try {
		// Both ids come from Plane's own answer, never from the agent's input.
		const created = await ws.plane.createComment(item.projectId, item.id, textToHtml(text));
		const key = `${item.projectIdentifier}-${item.sequenceId}`;
		return {
			ok: true,
			data: {
				key,
				workspace: ws.id,
				url: workItemUrl(deps.webUrl, ws.slug, key),
				commentId: created.id,
			},
		};
	} catch (err) {
		return writeError(err);
	}
}
