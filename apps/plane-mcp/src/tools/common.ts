import { plainText, truncate } from '@alxwlw/plane-kit/html';
import { describeError } from '@alxwlw/plane-kit/log';

import type { ItemDetail, PlaneMcpApi } from '../plane.ts';

export type Workspace = { id: string; slug: string; ownerId: string; plane: PlaneMcpApi };
export type ToolDeps = { workspaces: readonly Workspace[]; webUrl: string };
export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export const DESCRIPTION_MAX = 4000;
export const COMMENT_MAX = 1000;
export const COMMENTS_SHOWN = 5;
export const ITEMS_MAX = 200;
export const TITLE_MAX = 255;

/** Drops C0, DEL and C1 controls, but keeps \t and \n. */
function stripControls(text: string): string {
	return Array.from(text)
		.filter((ch) => {
			const code = ch.codePointAt(0) ?? 0;
			return !(code <= 0x08 || (code >= 0x0b && code <= 0x1f) || (code >= 0x7f && code <= 0x9f));
		})
		.join('');
}

// Case is checked on the raw text: `ß`.toUpperCase() is `SS`, which must not turn junk into a key.
const KEY = /^[A-Z0-9]{1,12}-[1-9][0-9]*$/i;

/** Selected workspaces, or the error text for an unknown id: `unknown workspace "x": one of acme, beta`. */
export function pickWorkspaces(deps: ToolDeps, id: string | undefined): Workspace[] | string {
	if (id === undefined) return [...deps.workspaces];
	const found = deps.workspaces.filter((ws) => ws.id === id);
	if (found.length > 0) return found;
	return `unknown workspace ${JSON.stringify(id)}: one of ${deps.workspaces.map((ws) => ws.id).join(', ')}`;
}

/** Trimmed, upper-cased `^[A-Z0-9]{1,12}-[1-9][0-9]*$`, else null. */
export function normalizeKey(raw: string): string | null {
	const key = raw.trim();
	return KEY.test(key) ? key.toUpperCase() : null;
}

/** Plain text from Plane: plainText → drop control characters → truncate(max). */
export function safeText(html: string, max: number): string {
	return truncate(stripControls(plainText(html)), max);
}

/** The same for a field Plane keeps as plain text (a title): no plainText, only the control filter and truncate. */
export function safeLine(text: string, max: number): string {
	return truncate(stripControls(text), max);
}

/** Asks every workspace at once; the order of both lists is the order of `workspaces`. */
export async function fanOut<T>(
	workspaces: readonly Workspace[],
	call: (ws: Workspace) => Promise<T>,
): Promise<{
	done: { ws: Workspace; value: T }[];
	errors: { workspace: string; error: string }[];
}> {
	const settled = await Promise.allSettled(workspaces.map((ws) => call(ws)));
	const done: { ws: Workspace; value: T }[] = [];
	const errors: { workspace: string; error: string }[] = [];
	settled.forEach((res, i) => {
		const ws = workspaces[i];
		if (ws === undefined) return;
		if (res.status === 'fulfilled') done.push({ ws, value: res.value });
		else errors.push({ workspace: ws.id, error: describeError(res.reason) });
	});
	return { done, errors };
}

/** `acme: <…>; beta: <…>` */
export function joinErrors(errors: readonly { workspace: string; error: string }[]): string {
	return errors.map((e) => `${e.workspace}: ${e.error}`).join('; ');
}

/**
 * Looks the key up in the chosen workspace or in all of them at once. With `strict` (a write), a single hit among
 * all workspaces is refused when another workspace failed: that one may hold the same key.
 */
export async function findByKey(
	deps: ToolDeps,
	key: string,
	workspace: string | undefined,
	opts: { strict?: boolean } = {},
): Promise<{ ws: Workspace; item: ItemDetail } | { error: string }> {
	const normalized = normalizeKey(key);
	if (normalized === null) return { error: 'key must look like ABC-123' };
	const picked = pickWorkspaces(deps, workspace);
	if (typeof picked === 'string') return { error: picked };
	const { done, errors } = await fanOut(picked, (ws) => ws.plane.itemByKey(normalized));
	const found: { ws: Workspace; item: ItemDetail }[] = [];
	for (const { ws, value } of done) if (value !== null) found.push({ ws, item: value });
	const [first] = found;
	if (first !== undefined && found.length === 1) {
		if (opts.strict === true && workspace === undefined && errors.length > 0)
			return {
				error: `${normalized} found in ${first.ws.id}; ${errors.map((e) => `${e.workspace} failed: ${e.error}`).join('; ')}: pass workspace`,
			};
		return first;
	}
	if (found.length > 1)
		return {
			error: `${normalized} exists in ${found.map((f) => f.ws.id).join(' and ')}: pass workspace`,
		};
	if (done.length === 0) return { error: joinErrors(errors) };
	const where = done.map((d) => d.ws.id).join(', ');
	if (errors.length === 0) return { error: `no work item ${normalized} in ${where}` };
	const failed = errors.map((e) => `${e.workspace} failed: ${e.error}`).join('; ');
	return { error: `no work item ${normalized} in ${where}; ${failed}` };
}
