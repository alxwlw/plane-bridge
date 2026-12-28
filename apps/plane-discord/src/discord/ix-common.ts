// Pieces shared by the interaction handler and the slash commands: payload parsing, reply shapes, error texts.
import { PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError, planeFailure } from '@alxwlw/plane-app/http';
import { esc, link, truncate } from '@alxwlw/plane-kit/html';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import { failure, type Log } from '@alxwlw/plane-kit/log';
import { isRecord } from '@alxwlw/plane-kit/record';

import { type Messages, messages } from '../i18n.ts';
import type { TenantRuntime } from '../runtime.ts';
import type { VisibleItem } from '../visibility.ts';
import { CHANNEL, DiscordApiError } from './rest.ts';

export const REPLY = { PONG: 1, MESSAGE: 4, DEFERRED: 5, MODAL: 9 } as const;
export const FLAG_EPHEMERAL = 64;
export const KEY_MAX = 20;
export const FILENAME_MAX = 200;
export const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const SNOWFLAKE = /^\d{1,20}$/;

/** A thread of any kind: announcement (10), public (11) or private (12). */
export const isThreadType = (type: unknown): boolean =>
	type === CHANNEL.ANNOUNCEMENT_THREAD ||
	type === CHANNEL.PUBLIC_THREAD ||
	type === CHANNEL.PRIVATE_THREAD;

export type Rec = Record<string, unknown>;
export const rec = (value: unknown): Rec | null => (isRecord(value) ? value : null);
export const own = (obj: Rec | null, key: string): unknown =>
	obj !== null && Object.hasOwn(obj, key) ? obj[key] : undefined;
export const str = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
export const snowflake = (value: unknown): string | null => {
	const s = str(value);
	return s !== null && SNOWFLAKE.test(s) ? s : null;
};

/** Backslash-escapes what would end or restyle a markdown link label. */
export const mdLabel = (text: string): string =>
	text.replace(/\s+/g, ' ').replace(/[\\`*_~|[\]<>]/g, '\\$&');

export const json = (body: unknown): Response =>
	new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
export const ephemeral = (content: string): Response =>
	json({
		type: REPLY.MESSAGE,
		data: { content, flags: FLAG_EPHEMERAL, allowed_mentions: { parse: [] } },
	});

/** `message` is what the user is told; `cause` is the error behind it, for the log. */
export class Failure extends Error {}

/** What the user is told; never the response body, never a path. */
export function describe(m: Messages, error: unknown): string {
	// Status 0, of a request or of the token request: no answer came.
	if ((error instanceof PlaneApiError || error instanceof PlaneAuthError) && error.status === 0)
		return m.planeNotResponding;
	if (error instanceof PlaneApiError) return m.planeAnswered(error.status);
	if (error instanceof DiscordApiError)
		return error.status === 0 ? m.discordNotResponding : m.discordAnswered(error.status);
	if (error instanceof Failure) return error.message;
	return m.internalError;
}

/**
 * The `ix.failed` log entry of a deferred job: ids, the error class, an upstream status and, for a Plane request with
 * no answer, its reason (the error's code or name), never a text.
 */
export function failedEntry(
	base: Record<string, string>,
	error: unknown,
	ms: number,
): Parameters<Log>[0] {
	const cause = error instanceof Failure ? (error.cause ?? error) : error;
	return {
		event: 'ix.failed',
		level: 'error',
		...base,
		error: failure(cause).error,
		...planeFailure(cause),
		...(cause instanceof DiscordApiError ? { status: cause.status } : {}),
		ms,
	};
}

export async function keyOf(
	rt: TenantRuntime,
	item: VisibleItem,
	sequenceId: number,
): Promise<string> {
	const key = await rt.keyOf(item, sequenceId);
	if (key === null) throw new Failure(messages(rt.tenant.locale).projectNotInPlane);
	return key;
}

export const itemLink = (webUrl: string, rt: TenantRuntime, key: string): string =>
	`[\`${key}\`](<${workItemUrl(webUrl, rt.tenant.workspace, key)}>)`;

/** `<ul>` of attachment links for a Plane comment; a non-http(s) URL is dropped. */
export const attachmentsHtml = (
	m: Messages,
	files: readonly { url: string; filename: string }[],
): string => {
	const items = files.flatMap((f) => {
		const a = link(f.url, truncate(f.filename === '' ? m.file : f.filename, FILENAME_MAX));
		return a === null ? [] : [`<li>${a}</li>`];
	});
	return items.length === 0 ? '' : `<ul>${items.join('')}</ul>`;
};

/** `<a>` to a Discord message. */
export const messageLinkHtml = (
	guildId: string,
	channelId: string,
	messageId: string,
	text: string,
): string =>
	`<a href="https://discord.com/channels/${guildId}/${channelId}/${messageId}">${esc(text)}</a>`;
