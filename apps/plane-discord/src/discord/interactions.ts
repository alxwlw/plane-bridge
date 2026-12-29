// Discord HTTP interactions: «message → work item», «add to work item» (design §3 «1c»), `/plane KEY` (phase 2)
// and `/plane-link KEY` (phase 3).
// Order of every request: signature over the raw bytes, then parse, then claim, then dispatch. A modal must open
// within 3 s (primary response, cache only); a form submit gets a deferred ephemeral reply and the work runs after it.
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { readBounded } from '@alxwlw/plane-kit/body';
import { commentIds } from '@alxwlw/plane-kit/comment-id';
import { esc, truncate } from '@alxwlw/plane-kit/html';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import { DEFAULT_LOCALE } from '@alxwlw/plane-kit/locale';
import type { Log } from '@alxwlw/plane-kit/log';

import type { Destination } from '../config.ts';
import { messages } from '../i18n.ts';
import type { ProjectSummary } from '../plane/client.ts';
import type { SeenWorkItem, TenantRuntime } from '../runtime.ts';
import type { Store } from '../store.ts';
import { discordToPlaneHtml, planeMentionHtml, titleFrom } from '../text.ts';
import type { ThreadLinks } from '../thread-links.ts';
import { messageCommandKind, PLANE_COMMAND, PLANE_LINK_COMMAND } from './commands.ts';
import {
	attachmentsHtml,
	describe,
	ephemeral,
	failedEntry,
	Failure,
	FILENAME_MAX,
	FLAG_EPHEMERAL,
	isThreadType,
	itemLink as linkTo,
	json,
	KEY_MAX,
	KEY_RE,
	keyOf,
	mdLabel,
	messageLinkHtml,
	own,
	type Rec,
	rec,
	REPLY,
	snowflake,
	str,
} from './ix-common.ts';
import { CHANNEL, type DiscordApi, DiscordApiError } from './rest.ts';
import { createSlashCommands } from './slash.ts';
import { verifyDiscordRequest } from './verify.ts';

export type InteractionDeps = {
	publicKey: string;
	runtimesByGuild: ReadonlyMap<string, TenantRuntime>;
	discord: DiscordApi;
	store: Store;
	links: ThreadLinks;
	/** Plane web address, for work-item links. */
	planeWebUrl: string;
	log: Log;
	now?: () => number;
	nonce?: () => string;
	/** Runs work after the deferred reply; prod: `deferredWork`, so that a stop waits for it. */
	defer: (work: () => Promise<void>) => void;
};

const TYPE = { PING: 1, COMMAND: 2, MODAL_SUBMIT: 5 } as const;
const COMPONENT = { STRING_SELECT: 3, TEXT_INPUT: 4, LABEL: 18 } as const;
const CHAT_INPUT_COMMAND = 1;
const MESSAGE_COMMAND = 3;

const MAX_INTERACTION_BODY = 4 * 1024 * 1024;
const TITLE_MAX = 255;
const DESCRIPTION_MAX = 4000;
const SELECT_MAX = 25;
const OPTION_LABEL_MAX = 100;
const ATTACHMENTS_MAX = 10;
const MENTIONS_MAX = 50;
const NAME_MAX = 80;
const FORM_TTL_MS = 15 * 60_000;
const FORMS_MAX = 1000;
const FIELDS_MAX = 20;
const WALK_DEPTH = 4;

const HTTP_URL = /^https?:\/\//i;
const CUSTOM_ID = /^(create|append):(.{1,64})$/;
const SOURCE = 'discord';

type Attachment = { url: string; filename: string };
type FormContext = {
	kind: 'create' | 'append';
	tenantId: string;
	guildId: string;
	/** Where the message lives (a thread itself, not its forum): the public reply goes here. */
	channelId: string;
	/** `channel.type` of the command payload; null when absent. A thread opens on the reply only in a text or announcement channel. */
	channelType: number | null;
	/** The mapped project of the routing channel; null when the form asks for one. */
	projectId: string | null;
	/** Where the work item goes: the setting of the routing channel, else that of the tenant. */
	createIn: Destination;
	/** Project ids the select offered: a submitted value outside it is refused. */
	offered: ReadonlySet<string>;
	messageId: string;
	author: { id: string | null; name: string };
	attachments: Attachment[];
	mentionNames: ReadonlyMap<string, string>;
	expires: number;
};

type Fields = {
	text: (id: string) => string | undefined;
	chosen: (id: string) => string | undefined;
};

/** Text inputs (`value`) and selects (`values`) of a modal submit, found wherever the labels nest them. */
function collectFields(components: unknown): Fields {
	const texts = new Map<string, string>();
	const chosen = new Map<string, string>();
	const walk = (node: unknown, depth: number): void => {
		if (depth > WALK_DEPTH || texts.size + chosen.size >= FIELDS_MAX) return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child, depth + 1);
			return;
		}
		const item = rec(node);
		if (item === null) return;
		const id = str(item.custom_id);
		if (id !== null) {
			if (typeof item.value === 'string') texts.set(id, item.value);
			const first: unknown = Array.isArray(item.values) ? (item.values[0] as unknown) : undefined;
			if (typeof first === 'string') chosen.set(id, first);
		}
		walk(item.components, depth + 1);
		walk(item.component, depth + 1);
	};
	walk(components, 0);
	return { text: (id) => texts.get(id), chosen: (id) => chosen.get(id) };
}

/** At most `max` code points AND `max` UTF-16 units, so the prefill fits whichever way Discord counts. */
function fit(text: string, max: number): string {
	let n = max;
	let out = truncate(text, n);
	while (out.length > max) out = truncate(text, --n);
	return out;
}

const label = (text: string, component: Rec): Rec => ({
	type: COMPONENT.LABEL,
	label: text,
	component,
});
const textInput = (id: string, style: 1 | 2, max: number, extra: Rec): Rec => ({
	type: COMPONENT.TEXT_INPUT,
	custom_id: id,
	style,
	max_length: max,
	...extra,
});

export function createInteractionHandler(
	deps: InteractionDeps,
): (req: Request) => Promise<Response> {
	const now = deps.now ?? Date.now;
	const nonce = deps.nonce ?? (() => crypto.randomUUID());
	const { defer, log } = deps;
	const forms = new Map<string, FormContext>();
	/** The last filing into Intake of each message still running. */
	const filings = new Map<string, Promise<void>>();

	// Plane drops the `external_id` of a request: only our own record tells a second call of a message from the first,
	// so the second waits until the first has written it. A message id is unique across Discord.
	async function inTurn(key: string, work: () => Promise<void>): Promise<void> {
		const turn = (filings.get(key) ?? Promise.resolve()).then(work);
		const settled = turn.catch(() => {});
		filings.set(key, settled);
		try {
			await turn;
		} finally {
			if (filings.get(key) === settled) filings.delete(key);
		}
	}

	function remember(id: string, context: FormContext): void {
		for (const [key, value] of forms) {
			if (value.expires > now() && forms.size < FORMS_MAX) break;
			forms.delete(key);
		}
		forms.set(id, context);
	}

	// A signed request refused with an ephemeral answer: ids and a reason, never a text.
	function refuse(
		tenantId: string | undefined,
		interaction: string,
		reason: string,
		text: string,
	): Response {
		log({ event: 'ix.refused', level: 'warn', tenant: tenantId, interaction, reason });
		return ephemeral(text);
	}

	const slash = createSlashCommands({ deps, now, defer, log, refuse });

	const edit = (token: string, content: string) => deps.discord.editOriginal(token, { content });

	function mentionFor(rt: TenantRuntime, ctx: FormContext): (discordUserId: string) => string {
		return (discordUserId) => {
			const planeId = rt.users.toPlane(discordUserId);
			return planeId !== null
				? planeMentionHtml(planeId)
				: esc(ctx.mentionNames.get(discordUserId) ?? messages(rt.tenant.locale).user);
		};
	}

	function authorHtml(rt: TenantRuntime, ctx: FormContext): string {
		const planeId = ctx.author.id === null ? null : rt.users.toPlane(ctx.author.id);
		return planeId !== null ? planeMentionHtml(planeId) : esc(ctx.author.name);
	}

	const messageLink = (ctx: FormContext, text: string): string =>
		messageLinkHtml(ctx.guildId, ctx.channelId, ctx.messageId, text);

	const itemLink = (rt: TenantRuntime, key: string): string => linkTo(deps.planeWebUrl, rt, key);

	async function runCreate(
		rt: TenantRuntime,
		ctx: FormContext,
		fields: Fields,
		token: string,
	): Promise<void> {
		const tenant = rt.tenant;
		const m = messages(tenant.locale);
		const title = truncate((fields.text('title') ?? '').replace(/\s+/g, ' ').trim(), TITLE_MAX);
		if (title === '') return edit(token, m.titleRequired);
		let projectId = ctx.projectId;
		if (projectId === null) {
			const chosen = fields.chosen('project');
			if (chosen === undefined) return edit(token, m.noProjectChosen);
			if (!ctx.offered.has(chosen)) return edit(token, m.projectNotOffered);
			projectId = chosen;
		}
		const project = rt.project(projectId);
		if (project === null)
			return edit(token, ctx.projectId === null ? m.projectNotOffered : m.creationHidden);

		let item: SeenWorkItem | null = null;
		let created = false;
		const known = deps.store.getDiscordItem(tenant.id, ctx.messageId);
		if (known) {
			// A project or label hidden after the item was made answers like a missing item: no key, link or name,
			// and no second item in another project.
			const was = rt.project(known.projectId);
			if (was === null) return edit(token, m.itemMissing);
			try {
				item = await rt.read(was, known.workItemId);
				if (item === null) return edit(token, m.itemMissing);
			} catch (error) {
				// Deleted in Plane: the message may become a work item again. A deleted one is 403 by id, as is one the
				// project no longer holds or a project the bot is not in: with Intake it counts as gone only in the project of the form, where a lost access is
				// refused again by the lookup below.
				const gone =
					error instanceof PlaneApiError &&
					(error.status === 404 ||
						(error.status === 403 && ctx.createIn === 'intake' && known.projectId === projectId));
				if (!gone) throw error;
			}
		}
		if (item === null) {
			const found = await rt.plane.findWorkItemByExternalId(project, SOURCE, ctx.messageId);
			let workItemId: string;
			let filedNow = false;
			if (found) {
				workItemId = found.id;
			} else {
				const description = truncate(fields.text('description') ?? '', DESCRIPTION_MAX);
				const html =
					discordToPlaneHtml(m, description, mentionFor(rt, ctx)) +
					`<p>${m.fromDiscordHtml(messageLink(ctx, m.message), authorHtml(rt, ctx))}</p>` +
					attachmentsHtml(m, ctx.attachments);
				if (ctx.createIn === 'intake') {
					try {
						({ id: workItemId } = await rt.plane.createIntakeItem(project, {
							name: title,
							description_html: html,
						}));
					} catch (error) {
						if (error instanceof PlaneApiError && error.status === 400)
							throw new Failure(m.intakeRefused, { cause: error });
						throw error;
					}
					filedNow = true;
					created = true;
				} else {
					const made = await rt.plane.createWorkItem(project, {
						name: title,
						description_html: html,
						external_id: ctx.messageId,
						external_source: SOURCE,
					});
					workItemId = made.id;
					created = made.created;
				}
			}
			deps.store.putDiscordItem(tenant.id, ctx.messageId, projectId, workItemId);
			if (filedNow)
				deps.store.intakeRequests.file(
					{
						tenant: tenant.id,
						workItemId,
						projectId,
						channelId: ctx.channelId,
						messageId: ctx.messageId,
					},
					now(),
				);
			// Before the key, the name and the link: the item may be one that was there already, or carry a hidden label.
			item = await rt.read(project, workItemId);
			if (item === null) return edit(token, m.itemMissing);
		}

		const key = await keyOf(rt, item, item.sequenceId);
		const target = `${itemLink(rt, key)} ${m.quoted(mdLabel(item.name))}`;
		if (!created) return edit(token, m.alreadyExists(target));

		const note = ctx.createIn === 'intake' ? ` · ${m.inIntake}` : '';
		let reply: { id: string };
		try {
			reply = await deps.discord.sendMessage(ctx.channelId, {
				content: `→ [\`${key}\` ${m.quoted(mdLabel(item.name))}](<${workItemUrl(deps.planeWebUrl, tenant.workspace, key)}>)${note}`,
				replyTo: ctx.messageId,
			});
		} catch (error) {
			if (!(error instanceof DiscordApiError)) throw error;
			const reason = error.reason === 'no_access' ? m.noPostPermission : describe(m, error);
			return edit(token, m.createdWithProblem(target, reason));
		}
		if (ctx.channelType === CHANNEL.TEXT || ctx.channelType === CHANNEL.ANNOUNCEMENT) {
			try {
				const threadId = await deps.discord.startThreadFromMessage(
					ctx.channelId,
					reply.id,
					`${key} ${item.name}`,
				);
				deps.links.bindOpened({
					tenant: tenant.id,
					workItemId: item.id,
					channelId: ctx.channelId,
					threadId,
					projectId: item.projectId,
				});
			} catch (error) {
				if (!(error instanceof DiscordApiError)) throw error;
				// The item and the public reply stand; only the thread is missing.
				log({
					event: 'ix.thread_failed',
					level: 'warn',
					tenant: tenant.id,
					status: error.status,
					code: error.code,
				});
			}
		}
		try {
			await deps.discord.deleteOriginal(token);
		} catch {
			log({ event: 'ix.cleanup_failed', level: 'warn', tenant: tenant.id });
		}
	}

	async function runAppend(
		rt: TenantRuntime,
		ctx: FormContext,
		fields: Fields,
		token: string,
	): Promise<void> {
		const m = messages(rt.tenant.locale);
		const key = (fields.text('key') ?? '').trim().toUpperCase();
		if (key.length > KEY_MAX || !KEY_RE.test(key)) return edit(token, m.keyFormat);
		// A hidden project or item answers like a missing one: its keys are not confirmed from Discord.
		const item = await rt.readByKey(key);
		if (item === null) return edit(token, `${m.keyNotFound(key)}.`);
		const where = itemLink(rt, key);
		const { externalId, known } = commentIds(item.id, ctx.messageId);
		const dup = await rt.plane.findCommentByExternalId(item, SOURCE, known);
		if (dup) return edit(token, m.alreadyAdded(where));

		const text = truncate((fields.text('text') ?? '').trim(), DESCRIPTION_MAX);
		const html =
			(text === ''
				? ''
				: `<blockquote>${discordToPlaneHtml(m, text, mentionFor(rt, ctx))}</blockquote>`) +
			`<p>— ${authorHtml(rt, ctx)}, ${messageLink(ctx, m.messageInDiscord)}</p>` +
			attachmentsHtml(m, ctx.attachments);
		const { created } = await rt.plane.createComment(item, {
			comment_html: html,
			external_id: externalId,
			external_source: SOURCE,
		});
		await edit(token, created ? m.commentAdded(where) : m.alreadyAdded(where));
	}

	function submit(rt: TenantRuntime, ix: Rec, id: string, data: Rec | null): Response {
		const match = CUSTOM_ID.exec(str(own(data, 'custom_id')) ?? '');
		const token = str(ix.token);
		const ctx = match ? forms.get(match[2] as string) : undefined;
		if (
			!match ||
			token === null ||
			!ctx ||
			ctx.expires <= now() ||
			ctx.tenantId !== rt.tenant.id ||
			ctx.kind !== match[1]
		)
			return refuse(rt.tenant.id, id, 'expired_form', messages(rt.tenant.locale).formExpired);
		forms.delete(match[2] as string);
		const fields = collectFields(own(data, 'components'));
		const m = messages(rt.tenant.locale);
		const started = now();
		defer(async () => {
			const base = { tenant: rt.tenant.id, interaction: id, kind: ctx.kind };
			try {
				const work = () => (ctx.kind === 'create' ? runCreate : runAppend)(rt, ctx, fields, token);
				await (ctx.kind === 'create' && ctx.createIn === 'intake'
					? inTurn(ctx.messageId, work)
					: work());
				log({ event: 'ix.done', ...base, ms: now() - started });
			} catch (error) {
				log(failedEntry(base, error, now() - started));
				try {
					await edit(token, m.failed(describe(m, error)));
				} catch {
					log({ event: 'ix.reply_failed', level: 'error', ...base });
				}
			}
		});
		return json({ type: REPLY.DEFERRED, data: { flags: FLAG_EPHEMERAL } });
	}

	function command(rt: TenantRuntime, ix: Rec, id: string, data: Rec | null): Response {
		const tenant = rt.tenant;
		const m = messages(tenant.locale);
		const name = own(data, 'name');
		if (data !== null && data.type === CHAT_INPUT_COMMAND && name === PLANE_COMMAND)
			return slash.plane(rt, ix, id, data);
		if (data !== null && data.type === CHAT_INPUT_COMMAND && name === PLANE_LINK_COMMAND)
			return slash.link(rt, ix, id, data);
		const kind = messageCommandKind(name);
		if (data === null || data.type !== MESSAGE_COMMAND || kind === null)
			return refuse(tenant.id, id, 'unknown_command', m.unknownCommand);
		const targetId = snowflake(data.target_id);
		const resolvedMessages = rec(own(rec(data.resolved), 'messages'));
		const message = targetId === null ? null : rec(own(resolvedMessages, targetId));
		const messageId = snowflake(message?.id);
		if (message === null || messageId === null)
			return refuse(tenant.id, id, 'no_message', m.noMessage);

		const channel = rec(ix.channel);
		const channelId = snowflake(channel?.id) ?? snowflake(ix.channel_id);
		if (channelId === null) return refuse(tenant.id, id, 'no_channel', m.noChannel);
		const routeId =
			(isThreadType(channel?.type) ? snowflake(channel?.parent_id) : null) ?? channelId;
		const mapped = tenant.channels.find((c) => c.channelId === routeId);

		let offered: ProjectSummary[] = [];
		if (mapped) {
			if (kind === 'create' && rt.project(mapped.projectId) === null)
				return refuse(tenant.id, id, 'hidden_project', m.creationHidden);
		} else if (kind === 'create') {
			const cached = rt.offered();
			if (cached === null) return refuse(tenant.id, id, 'cold_cache', m.coldCache);
			offered = cached
				.sort((a, b) => a.identifier.localeCompare(b.identifier, 'en'))
				.slice(0, SELECT_MAX);
			if (offered.length === 0) return refuse(tenant.id, id, 'no_projects', m.noProjects);
		}

		const content = typeof message.content === 'string' ? message.content : '';
		const author = rec(message.author);
		const names = new Map<string, string>();
		const mentions = Array.isArray(message.mentions) ? message.mentions.slice(0, MENTIONS_MAX) : [];
		for (const raw of mentions) {
			const user = rec(raw);
			const id = snowflake(user?.id);
			const display = str(user?.global_name) ?? str(user?.username);
			if (id !== null && display !== null) names.set(id, truncate(display, NAME_MAX));
		}
		const attachments: Attachment[] = [];
		for (const raw of Array.isArray(message.attachments) ? message.attachments : []) {
			if (attachments.length >= ATTACHMENTS_MAX) break;
			const file = rec(raw);
			const url = str(file?.url);
			if (url !== null && HTTP_URL.test(url))
				attachments.push({ url, filename: truncate(str(file?.filename) ?? m.file, FILENAME_MAX) });
		}

		const formId = nonce();
		remember(formId, {
			kind,
			tenantId: tenant.id,
			guildId: tenant.guildId,
			channelId,
			channelType: typeof channel?.type === 'number' ? channel.type : null,
			projectId: mapped?.projectId ?? null,
			createIn: mapped?.createIn ?? tenant.createIn,
			offered: new Set(offered.map((p) => p.id)),
			messageId,
			author: {
				id: snowflake(author?.id),
				name: truncate(
					str(author?.global_name) ?? str(author?.username) ?? m.unknownAuthor,
					NAME_MAX,
				),
			},
			attachments,
			mentionNames: names,
			expires: now() + FORM_TTL_MS,
		});

		if (kind === 'append') {
			return json({
				type: REPLY.MODAL,
				data: {
					custom_id: `append:${formId}`,
					title: m.appendModalTitle,
					components: [
						label(
							m.keyLabel,
							textInput('key', 1, KEY_MAX, { required: true, placeholder: 'LAB-40' }),
						),
						label(
							m.textLabel,
							textInput('text', 2, DESCRIPTION_MAX, {
								required: false,
								...(content === '' ? {} : { value: fit(content, DESCRIPTION_MAX) }),
							}),
						),
					],
				},
			});
		}
		const title = fit(titleFrom(content), TITLE_MAX);
		const components = [
			label(
				m.titleLabel,
				textInput('title', 1, TITLE_MAX, {
					required: true,
					...(title === '' ? {} : { value: title }),
				}),
			),
			label(
				m.descriptionLabel,
				textInput('description', 2, DESCRIPTION_MAX, {
					required: false,
					...(content === '' ? {} : { value: fit(content, DESCRIPTION_MAX) }),
				}),
			),
		];
		if (!mapped)
			components.push(
				label(m.projectLabel, {
					type: COMPONENT.STRING_SELECT,
					custom_id: 'project',
					required: true,
					options: offered.map((p) => ({
						label: truncate(`${p.identifier} — ${p.name}`, OPTION_LABEL_MAX),
						value: p.id,
					})),
				}),
			);
		return json({
			type: REPLY.MODAL,
			data: { custom_id: `create:${formId}`, title: m.createModalTitle, components },
		});
	}

	return async (req) => {
		const bytes = await readBounded(req, MAX_INTERACTION_BODY);
		if (bytes === null) return new Response('payload too large', { status: 413 });
		// The signature is checked over the raw bytes before anything is parsed.
		const signed = await verifyDiscordRequest(
			deps.publicKey,
			req.headers.get('x-signature-ed25519'),
			req.headers.get('x-signature-timestamp'),
			bytes,
		);
		if (!signed) {
			log({ event: 'ix.rejected', level: 'warn', reason: 'bad_signature' });
			return new Response('invalid request signature', { status: 401 });
		}
		let ix: Rec | null = null;
		try {
			ix = rec(JSON.parse(new TextDecoder().decode(bytes)));
		} catch {
			// falls through to the same answer as a non-object
		}
		if (ix === null) {
			log({ event: 'ix.rejected', level: 'error', reason: 'bad_json' });
			return new Response('bad request', { status: 400 });
		}
		if (ix.type === TYPE.PING) return json({ type: REPLY.PONG });

		const guildId = snowflake(ix.guild_id);
		const rt = guildId === null ? undefined : deps.runtimesByGuild.get(guildId);
		const id = snowflake(ix.id);
		if (id === null) return ephemeral(messages(rt?.tenant.locale ?? DEFAULT_LOCALE).brokenRequest);
		try {
			if (!deps.store.deliveries.claim(`ix:${id}`, now())) {
				log({ event: 'ix.duplicate', interaction: id });
				return ephemeral(messages(rt?.tenant.locale ?? DEFAULT_LOCALE).alreadyHandled);
			}
			if (!rt) {
				log({ event: 'ix.unconfigured', interaction: id });
				return ephemeral(messages(DEFAULT_LOCALE).notConfigured);
			}
			const data = rec(ix.data);
			if (ix.type === TYPE.COMMAND) return command(rt, ix, id, data);
			if (ix.type === TYPE.MODAL_SUBMIT) return submit(rt, ix, id, data);
			return refuse(rt.tenant.id, id, 'unknown_command', messages(rt.tenant.locale).unknownCommand);
		} catch {
			log({ event: 'ix.failed', level: 'error', interaction: id, error: 'handler' });
			return ephemeral(messages(rt?.tenant.locale ?? DEFAULT_LOCALE).internal);
		}
	};
}
