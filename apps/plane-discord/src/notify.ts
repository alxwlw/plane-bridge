// Plane events → Discord topics and DMs (design §3 1a, 1b, §5 noise).
// The notifier does not send anything itself: Plane lookups happen in the returned promise (the caller retries
// the event as a whole when one fails), every Discord send is its own Delivery (the queue retries only that one).
import { PlaneApiError, planeFailure } from '@alxwlw/plane-app/http';
import { truncate } from '@alxwlw/plane-kit/html';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import type { Log } from '@alxwlw/plane-kit/log';
import { isRetryable } from '@alxwlw/plane-kit/queue';

import type { ChannelRoute, EventKind, Tenant } from './config.ts';
import {
	CHANNEL,
	CONTENT_MAX,
	deliveryNonce,
	DISCORD_ERR,
	type DiscordApi,
	DiscordApiError,
	type OutMessage,
} from './discord/rest.ts';
import { type Messages, messages } from './i18n.ts';
import type { MemberSummary, PlaneApi, ProjectSummary, StateSummary } from './plane/client.ts';
import type { PlaneEvent } from './plane/webhook.ts';
import type { Store } from './store.ts';
import { planeHtmlToDiscord, planeMentions, type UserMap, workItemKey } from './text.ts';
import { isHidden, isItemHidden, isItemHiddenById, mentionOwner } from './visibility.ts';

export type TenantRuntime = {
	tenant: Tenant;
	plane: PlaneApi;
	users: UserMap;
	/** `refresh: true` bypasses a cached answer (the caller missed an id: a project or state created after the load). */
	projects: (opts?: { refresh?: boolean }) => Promise<ProjectSummary[]>;
	states: (projectId: string, opts?: { refresh?: boolean }) => Promise<StateSummary[]>;
	members: () => Promise<MemberSummary[]>;
};
export type Delivery = { label: string; run: () => Promise<void> };
export type NotifyDeps = {
	runtimes: ReadonlyMap<string, TenantRuntime>;
	discord: DiscordApi;
	/** The bot's application id: the webhooks it owns carry it. */
	applicationId: string;
	store: Store;
	planeUrl: string;
	/** Plane web address, for work-item links (`planeUrl` is the API host: avatars). */
	planeWebUrl: string;
	channelType: (channelId: string) => Promise<number>;
	log: Log;
	/** Clock in ms (default `Date.now`); tests inject one. */
	now?: () => number;
};

type Item = { id: string; projectId: string; sequenceId: number; name: string };

const QUOTE_MAX = 1000;
const WEBHOOK_NAME = 'Plane';
// Discord refuses a webhook username that holds these (case-insensitive) and caps it at 80 characters.
const USERNAME_BANNED = /discord|clyde/gi;
const USERNAME_MAX = 80;
// How far back a retry looks for its own post that Discord took before the response was lost.
const DUP_LOOKBACK = 10;
const DUP_CLOCK_SKEW_MS = 5000;
const DISCORD_EPOCH_MS = 1420070400000n;

/** Creation time of a Discord snowflake id, ms since the Unix epoch; NaN for anything that is not one. */
function snowflakeMs(id: string): number {
	return /^\d+$/.test(id) ? Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS) : Number.NaN;
}

/** A project missing from the cached list may be new: ask again, past the cache, before giving up. */
async function findProject(
	rt: TenantRuntime,
	projectId: string,
): Promise<ProjectSummary | undefined> {
	const hit = (await rt.projects()).find((p) => p.id === projectId);
	return hit ?? (await rt.projects({ refresh: true })).find((p) => p.id === projectId);
}

/** The author's Plane name made acceptable as a webhook username; empty after cleaning → `Plane`. */
export function webhookUsername(displayName: string | undefined): string {
	// Repeat: the halves left by one pass can join into a new banned word («disdiscordcord»).
	let name = displayName ?? '';
	for (let prev = ''; prev !== name;) {
		prev = name;
		name = name.replace(USERNAME_BANNED, '');
	}
	const clean = name.replace(/\s+/g, ' ').trim();
	return clean === '' ? WEBHOOK_NAME : truncate(clean, USERNAME_MAX);
}

/**
 * An avatar is an https URL: an absolute one as is, or a path from the root of the Plane instance
 * (`/api/assets/v2/static/<id>/`, what self-hosted Plane gives) joined to `planeUrl` the way `workItemUrl`
 * joins it. `//host/…`, other schemes, a path without the leading `/` and junk leave Discord's default.
 */
export function webhookAvatar(
	avatarUrl: string | null | undefined,
	planeUrl: string,
): string | undefined {
	if (!avatarUrl) return undefined;
	const raw =
		avatarUrl.startsWith('/') && !avatarUrl.startsWith('//')
			? `${planeUrl.replace(/\/+$/, '')}${avatarUrl}`
			: avatarUrl;
	try {
		const url = new URL(raw);
		return url.protocol === 'https:' ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/** Module routes win; without one, the project's routes with moduleId null. Unique by channelId. */
export function routesFor(
	tenant: Tenant,
	projectId: string,
	moduleIds: readonly string[],
): ChannelRoute[] {
	const forProject = tenant.channels.filter((r) => r.projectId === projectId);
	const byModule = forProject.filter((r) => r.moduleId !== null && moduleIds.includes(r.moduleId));
	const picked = byModule.length > 0 ? byModule : forProject.filter((r) => r.moduleId === null);
	// The first entry of a channel listed twice wins.
	return picked.filter((r, i) => picked.findIndex((o) => o.channelId === r.channelId) === i);
}

/** Plane lookups happen here (retried as a whole); every Discord send is its own Delivery. */
export function createNotifier(deps: NotifyDeps): (event: PlaneEvent) => Promise<Delivery[]> {
	const skip = (event: PlaneEvent, reason: string, level?: 'error', status?: number) =>
		deps.log({
			event: 'notify.skip',
			level,
			tenant: event.tenant,
			reason,
			eventKey: event.eventKey,
			status,
		});

	/** Channels of the project (and of the item's modules) that take `kind`; modules are asked only if the map has some. */
	async function channelsFor(
		rt: TenantRuntime,
		projectId: string,
		workItemId: string,
		kind: EventKind,
	): Promise<ChannelRoute[]> {
		const moduleIds = [
			...new Set(
				rt.tenant.channels.flatMap((r) =>
					r.projectId === projectId && r.moduleId !== null ? [r.moduleId] : [],
				),
			),
		];
		const inModules =
			moduleIds.length > 0
				? await rt.plane.getWorkItemModules(projectId, workItemId, moduleIds)
				: [];
		return routesFor(rt.tenant, projectId, inModules).filter((r) => r.events.includes(kind));
	}

	/** Members are fetched at most once per event, and only when somebody is not in the user table. */
	function actors(rt: TenantRuntime, m: Messages) {
		let members: Promise<MemberSummary[]> | null = null;
		const list = () => (members ??= rt.members());
		return {
			list,
			async who(planeUserId: string): Promise<string> {
				const discordId = rt.users.toDiscord(planeUserId);
				if (discordId !== null) return `<@${discordId}>`;
				const found = (await list()).find((u) => u.id === planeUserId);
				return found?.displayName || m.someone;
			},
		};
	}

	/** Mapped people only; the author and the bot never get a DM; the first reason for a person stays. */
	function addRecipients(
		rt: TenantRuntime,
		into: Map<string, string>,
		exclude: ReadonlySet<string>,
		planeUserIds: readonly string[],
		reason: string,
	): void {
		for (const id of planeUserIds) {
			if (exclude.has(id)) continue;
			const discordId = rt.users.toDiscord(id);
			if (discordId !== null && !into.has(discordId)) into.set(discordId, reason);
		}
	}

	async function toForum(
		rt: TenantRuntime,
		item: Item,
		key: string,
		channelId: string,
		message: OutMessage,
		nonce: string,
	): Promise<void> {
		// Read at run time: an earlier delivery of another event may have created the post since this list was built.
		const threadId = deps.store.getThread(rt.tenant.id, item.id, channelId);
		if (threadId !== null) {
			try {
				await deps.discord.sendMessage(threadId, { ...message, nonce });
				return;
			} catch (err) {
				if (!(err instanceof DiscordApiError && err.status === 404)) throw err;
				deps.log({
					event: 'notify.thread_gone',
					level: 'warn',
					tenant: rt.tenant.id,
					channel: channelId,
					thread: threadId,
				});
			}
		}
		// No nonce here: Discord's forum-post endpoint does not take one, so a timed-out create may repeat (see rest.ts).
		const post = await deps.discord.createForumPost(channelId, `${key} ${item.name}`, message);
		deps.store.putThread(rt.tenant.id, item.id, channelId, post.threadId, item.projectId);
	}

	function channelDelivery(
		rt: TenantRuntime,
		event: PlaneEvent,
		item: Item,
		key: string,
		channelId: string,
		message: OutMessage,
	): Delivery {
		const label = `${event.eventKey}→channel:${channelId}`;
		// Stable across the queue's retries of this job: a timed-out POST that Discord did complete is not repeated.
		const nonce = deliveryNonce(label);
		return {
			label,
			run: async () => {
				const type = await deps.channelType(channelId);
				if (type === CHANNEL.FORUM || type === CHANNEL.MEDIA)
					await toForum(rt, item, key, channelId, message, nonce);
				else if (type === CHANNEL.TEXT || type === CHANNEL.ANNOUNCEMENT)
					await deps.discord.sendMessage(channelId, { ...message, nonce });
				else
					deps.log({
						event: 'notify.bad_channel',
						level: 'error',
						tenant: rt.tenant.id,
						channel: channelId,
						type,
					});
			},
		};
	}

	function dmDelivery(
		rt: TenantRuntime,
		event: PlaneEvent,
		discordId: string,
		message: OutMessage,
	): Delivery {
		const label = `${event.eventKey}→dm:${discordId}`;
		return {
			label,
			run: async () => {
				try {
					const channelId = await deps.discord.openDm(discordId);
					await deps.discord.sendMessage(channelId, { ...message, nonce: deliveryNonce(label) });
				} catch (err) {
					// The person closed DMs from server members: not an error of ours, and a retry cannot help.
					if (err instanceof DiscordApiError && err.code === DISCORD_ERR.CANNOT_DM) {
						deps.log({ event: 'dm.closed', level: 'warn', tenant: rt.tenant.id, user: discordId });
						return;
					}
					throw err;
				}
			},
		};
	}

	/** Channel messages (`what`) and DMs (one reason per person) for one work item. */
	async function assemble(
		rt: TenantRuntime,
		event: PlaneEvent,
		item: Item,
		actorId: string,
		what: string | null,
		channels: readonly ChannelRoute[],
		recipients: ReadonlyMap<string, string>,
	): Promise<Delivery[]> {
		if (channels.length === 0 && recipients.size === 0) {
			skip(event, 'no_effect');
			return [];
		}
		const project = await findProject(rt, item.projectId);
		if (!project) {
			skip(event, 'unknown_project', 'error');
			return [];
		}
		const key = workItemKey(project.identifier, item.sequenceId);
		const url = workItemUrl(deps.planeWebUrl, rt.tenant.workspace, key);
		const m = messages(rt.tenant.locale);
		const who = await actors(rt, m).who(actorId);
		const text = (action: string): OutMessage => ({
			content: [
				`**${key}** ${item.name}`,
				`${action} · ${who}`,
				`[${m.openInPlane}](<${url}>)`,
			].join('\n'),
		});
		const deliveries: Delivery[] = [];
		if (what !== null)
			for (const route of channels)
				deliveries.push(channelDelivery(rt, event, item, key, route.channelId, text(what)));
		for (const [discordId, reason] of recipients)
			deliveries.push(dmDelivery(rt, event, discordId, text(reason)));
		return deliveries;
	}

	async function onCreated(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'workitem.created' }>,
	): Promise<Delivery[]> {
		const bot = await rt.plane.botUserId();
		if (event.actorId === bot) return (skip(event, 'own'), []);
		const m = messages(rt.tenant.locale);
		const { item } = event;
		const exclude = new Set([bot, event.actorId]);
		const recipients = new Map<string, string>();
		addRecipients(rt, recipients, exclude, item.assignees, m.assigned);
		addRecipients(
			rt,
			recipients,
			exclude,
			planeMentions(item.descriptionHtml ?? ''),
			m.mentionedInDescription,
		);
		const channels = await channelsFor(rt, item.projectId, item.id, 'created');
		return assemble(rt, event, item, event.actorId, m.itemCreated, channels, recipients);
	}

	async function onUpdated(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'workitem.updated' }>,
	): Promise<Delivery[]> {
		const bot = await rt.plane.botUserId();
		if (event.actorId === bot) return (skip(event, 'own'), []);
		const m = messages(rt.tenant.locale);
		const { item, previous } = event;
		const exclude = new Set([bot, event.actorId]);
		const recipients = new Map<string, string>();
		if (previous.assignees !== undefined) {
			const before = new Set(previous.assignees);
			addRecipients(
				rt,
				recipients,
				exclude,
				item.assignees.filter((id) => !before.has(id)),
				m.assigned,
			);
		}
		if (previous.descriptionHtml !== undefined) {
			const before = new Set(planeMentions(previous.descriptionHtml ?? ''));
			addRecipients(
				rt,
				recipients,
				exclude,
				planeMentions(item.descriptionHtml ?? '').filter((id) => !before.has(id)),
				m.mentionedInDescription,
			);
		}
		let what: string | null = null;
		// The parser sets exactly one of the three `previous` keys; none of them means the state field changed
		// (old_value null → no previous state). Only a state change can close the item.
		if (previous.assignees === undefined && previous.descriptionHtml === undefined) {
			let states = await rt.states(item.projectId);
			if (!states.some((s) => s.id === item.stateId))
				states = await rt.states(item.projectId, { refresh: true });
			const now = states.find((s) => s.id === item.stateId);
			if (!now) return (skip(event, 'unknown_state', 'error'), []);
			if (now.group === 'completed' || now.group === 'cancelled') {
				const before =
					previous.stateId === undefined
						? undefined
						: states.find((s) => s.id === previous.stateId);
				if (before?.group !== now.group)
					what = now.group === 'completed' ? m.itemClosed : m.itemCancelled;
			}
		}
		const channels = what === null ? [] : await channelsFor(rt, item.projectId, item.id, 'closed');
		return assemble(rt, event, item, event.actorId, what, channels, recipients);
	}

	/** One delivery per bound thread: the webhook of the thread's parent channel posts under the author's name. */
	function threadDelivery(
		rt: TenantRuntime,
		event: PlaneEvent,
		target: { channelId: string; threadId: string },
		message: OutMessage & { username?: string; avatarUrl?: string },
	): Delivery {
		const create = async () => {
			// createWebhook has no idempotency key: a retry after a lost response would orphan the first webhook
			// (the channel holds 15), so one of ours that already exists is adopted instead.
			const listed = await deps.discord.listChannelWebhooks(target.channelId);
			let made: { id: string; token: string } | undefined;
			for (const h of listed)
				if (h.applicationId === deps.applicationId && h.token !== null) {
					made = { id: h.id, token: h.token };
					break;
				}
			made ??= await deps.discord.createWebhook(target.channelId, WEBHOOK_NAME);
			// Recorded at once: the echo of this webhook's own messages is skipped by `isOwnWebhook`.
			deps.store.putWebhook(target.channelId, made.id, made.token);
			return made;
		};
		// Execute Webhook takes no nonce: after a lost response the retry first looks for its own post in the thread.
		// The queue calls this same `run` on each retry, so the state lives in the closure.
		// `doubt`: start of the first execute that may have posted without our seeing the answer, and the webhooks
		// those executes used (the 404 path may switch to a new one).
		let doubt: { since: number; hooks: Set<string> } | null = null;
		const now = deps.now ?? Date.now;
		let threadGone = false;
		const post = async (hook: { id: string; token: string }) => {
			const startedAt = now();
			try {
				await deps.discord.executeWebhook(hook.id, hook.token, target.threadId, message);
			} catch (err) {
				if (
					err instanceof DiscordApiError &&
					// Live Discord answers 400, not 404, for a deleted thread. A 5xx or status 0 is doubt, not a fact.
					err.status >= 400 &&
					err.status < 500 &&
					err.status !== 429 &&
					err.code === DISCORD_ERR.UNKNOWN_CHANNEL
				)
					threadGone = true;
				// Transport failure or 5xx: Discord may have taken the post. A 429 or 4xx did not.
				if (err instanceof DiscordApiError && (err.status === 0 || err.status >= 500))
					(doubt ??= { since: startedAt, hooks: new Set() }).hooks.add(hook.id);
				throw err;
			}
		};
		/** One webhook posts every author's comments: only a message made since the doubtful attempt is ours. */
		const alreadyPosted = async (since: number, hooks: ReadonlySet<string>): Promise<boolean> => {
			const recent = await deps.discord.recentMessages(target.threadId, DUP_LOOKBACK);
			return recent.some(
				(m) =>
					m.webhookId !== null &&
					hooks.has(m.webhookId) &&
					m.content === truncate(message.content, CONTENT_MAX) &&
					snowflakeMs(m.id) >= since - DUP_CLOCK_SKEW_MS,
			);
		};
		const attempt = async () => {
			// Read at run time: an earlier delivery of another event may have created it since.
			const hook = deps.store.getWebhook(target.channelId) ?? (await create());
			try {
				await post(hook);
			} catch (err) {
				if (!(
					err instanceof DiscordApiError &&
					err.status === 404 &&
					err.code === DISCORD_ERR.UNKNOWN_WEBHOOK
				))
					throw err;
				deps.log({
					event: 'notify.webhook_gone',
					level: 'warn',
					tenant: rt.tenant.id,
					channel: target.channelId,
				});
				await post(await create());
			}
		};
		return {
			label: `${event.eventKey}→thread:${target.threadId}`,
			run: async () => {
				if (doubt !== null && (await alreadyPosted(doubt.since, doubt.hooks))) {
					deps.log({
						event: 'notify.thread_dup_skipped',
						level: 'warn',
						tenant: rt.tenant.id,
						thread: target.threadId,
					});
					return;
				}
				try {
					await attempt();
				} catch (err) {
					if (!threadGone) throw err;
					// The thread was deleted in Discord: the binding goes (as with a deleted forum post in `toForum`), and
					// the next event for the item opens a new post or reaches the channel again. Retrying cannot help.
					deps.log({
						event: 'notify.thread_gone',
						level: 'warn',
						tenant: rt.tenant.id,
						channel: target.channelId,
						thread: target.threadId,
					});
					deps.store.deleteThread(target.threadId);
					doubt = null;
					return;
				}
				doubt = null;
			},
		};
	}

	/** Comment → every bound thread of the item; empty text after the translation means no message. */
	async function threadDeliveries(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'comment.created' }>,
		html: string,
	): Promise<Delivery[]> {
		const threads = deps.store.threadsOfItem(rt.tenant.id, event.workItemId);
		if (threads.length === 0) return [];
		const m = messages(rt.tenant.locale);
		const members = await rt.members();
		const content = planeHtmlToDiscord(html, (id) => {
			const discordId = rt.users.toDiscord(id);
			if (discordId !== null) return `<@${discordId}>`;
			return `@${members.find((u) => u.id === id)?.displayName || m.someone}`;
		}).trim();
		if (content === '') return [];
		const author = members.find((u) => u.id === event.actorId);
		const avatarUrl = webhookAvatar(author?.avatarUrl, deps.planeUrl);
		const message = {
			content,
			username: webhookUsername(author?.displayName),
			...(avatarUrl === undefined ? {} : { avatarUrl }),
		};
		return threads.map((t) => threadDelivery(rt, event, t, message));
	}

	async function onComment(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'comment.created' }>,
	): Promise<Delivery[]> {
		const bot = await rt.plane.botUserId();
		if (event.actorId === bot) return (skip(event, 'own'), []);
		const html =
			event.commentHtml ??
			(await rt.plane.getComment(event.projectId, event.workItemId, event.commentId)).html;
		const recipients = new Map<string, string>();
		addRecipients(
			rt,
			recipients,
			new Set([bot, event.actorId]),
			planeMentions(html),
			messages(rt.tenant.locale).mentionedInComment,
		);
		// Comments never go to channels: a mention of the bot arrives as agent.mention. Bound threads get them.
		const inThreads = await threadDeliveries(rt, event, html);
		if (recipients.size === 0) {
			if (inThreads.length === 0) skip(event, 'no_effect');
			return inThreads;
		}
		const item = await rt.plane.getWorkItem(event.projectId, event.workItemId);
		// The label may have come since the check of the event: this answer of Plane decides, threads included.
		if (isItemHidden(rt.tenant, item)) return (skip(event, 'hidden_label'), []);
		return [
			...(await assemble(rt, event, item, event.actorId, null, [], recipients)),
			...inThreads,
		];
	}

	async function onMention(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'agent.mention' }>,
	): Promise<Delivery[]> {
		const m = messages(rt.tenant.locale);
		// The run is answered whatever happens to the channels, or Plane marks it stale after 5 minutes.
		const answer = (body: string): Delivery => ({
			label: `${event.eventKey}→run:${event.runId}`,
			run: () => rt.plane.createRunActivity(event.runId, body),
		});
		// Every tenant of the workspace gets the mention; the run takes one answer.
		const owner = mentionOwner(
			Array.from(deps.runtimes.values(), (r) => r.tenant),
			rt.tenant.workspaceId,
			event.projectId,
		);
		if (owner !== rt.tenant.id) return (skip(event, 'not_owner'), []);
		// A hidden project or item is hidden entirely: nothing goes to Discord, the run still gets a short neutral answer.
		if (isHidden(rt.tenant, event.projectId))
			return (skip(event, 'hidden_project'), [answer(m.runHidden)]);
		let labelled: boolean;
		try {
			labelled = await isItemHiddenById(rt, event.projectId, event.workItemId);
		} catch (error) {
			// The queue drops a job refused like this at once, and no other tenant answers the run.
			if (!(error instanceof PlaneApiError) || isRetryable(error)) throw error;
			// The status tells a removed item (404) from a lost permission (403).
			const { status } = planeFailure(error);
			return (skip(event, 'label_unread', 'error', status), [answer(m.runHidden)]);
		}
		if (labelled) return (skip(event, 'hidden_label'), [answer(m.runHidden)]);
		// A channel where the item has a bound thread is covered by the thread sync: sending here would duplicate.
		const threaded = new Set(
			deps.store.threadsOfItem(rt.tenant.id, event.workItemId).map((t) => t.channelId),
		);
		const routed = await channelsFor(rt, event.projectId, event.workItemId, 'mention');
		if (routed.length === 0) return [answer(m.runNoChannel)];
		const channels = routed.filter((r) => !threaded.has(r.channelId));
		if (channels.length === 0) return [answer(m.runInThread)];
		const project = await findProject(rt, event.projectId);
		if (!project) return (skip(event, 'unknown_project', 'error'), [answer(m.runNoProject)]);
		const item = await rt.plane.getWorkItem(event.projectId, event.workItemId);
		// As above: a label put on since the check hides the item here too.
		if (isItemHidden(rt.tenant, item)) return (skip(event, 'hidden_label'), [answer(m.runHidden)]);
		const key = workItemKey(project.identifier, item.sequenceId);
		const url = workItemUrl(deps.planeWebUrl, rt.tenant.workspace, key);
		const people = actors(rt, m);
		let who = m.someone;
		let quote: string | null = null;
		if (event.commentId !== null) {
			const found = await rt.plane.getComment(event.projectId, event.workItemId, event.commentId);
			who = await people.who(found.actorId);
			const members = await people.list();
			const markdown = planeHtmlToDiscord(found.html, (id) => {
				const discordId = rt.users.toDiscord(id);
				if (discordId !== null) return `<@${discordId}>`;
				return `@${members.find((u) => u.id === id)?.displayName || m.someone}`;
			}).trim();
			if (markdown !== '')
				quote = truncate(markdown, QUOTE_MAX)
					.split('\n')
					.map((line) => `> ${line}`)
					.join('\n');
		}
		// The quote goes last: Discord's length cut then eats the quote, never the link.
		const message: OutMessage = {
			content: [
				`**${key}** ${item.name}`,
				`${m.botMentioned} · ${who}`,
				`[${m.openInPlane}](<${url}>)`,
				...(quote === null ? [] : [quote]),
			].join('\n'),
		};
		return [
			...channels.map((r) => channelDelivery(rt, event, item, key, r.channelId, message)),
			answer(`→ Discord: ${channels.map((r) => r.channelId).join(', ')}`),
		];
	}

	return async (event) => {
		const rt = deps.runtimes.get(event.tenant);
		if (!rt) return (skip(event, 'unknown_tenant', 'error'), []);
		// Hidden projects (the owner's decision 2026-10-23), projects outside `projects` and items with a hidden label:
		// no topics, no DMs, no comments. A mention is answered in `onMention`.
		if (event.kind !== 'agent.mention') {
			const projectId = 'item' in event ? event.item.projectId : event.projectId;
			if (isHidden(rt.tenant, projectId)) return (skip(event, 'hidden_project'), []);
			const workItemId = 'item' in event ? event.item.id : event.workItemId;
			if (await isItemHiddenById(rt, projectId, workItemId))
				return (skip(event, 'hidden_label'), []);
		}
		switch (event.kind) {
			case 'workitem.created':
				return onCreated(rt, event);
			case 'workitem.updated':
				return onUpdated(rt, event);
			case 'comment.created':
				return onComment(rt, event);
			case 'agent.mention':
				return onMention(rt, event);
		}
	};
}
