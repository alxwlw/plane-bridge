// Plane events → Discord topics and DMs (design §3 1a, 1b, §5 noise): which event, to whom, what text.
// The notifier does not send anything itself: Plane lookups happen in the returned promise (the caller retries
// the event as a whole when one fails), every send is a Delivery of the poster (the queue retries only that one).
import { PlaneApiError, planeFailure } from '@alxwlw/plane-app/http';
import { truncate } from '@alxwlw/plane-kit/html';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import type { Log } from '@alxwlw/plane-kit/log';
import { isRetryable } from '@alxwlw/plane-kit/queue';

import type { ChannelRoute, EventKind, Tenant } from './config.ts';
import type { Delivery, Poster } from './discord/poster.ts';
import { type Messages, messages } from './i18n.ts';
import type { PlaneEvent } from './plane/webhook.ts';
import type { TenantRuntime } from './runtime.ts';
import type { Store } from './store.ts';
import { planeHtmlToDiscord, planeMentions } from './text.ts';
import type { ThreadLinks } from './thread-links.ts';
import { mentionOwner, type VisibleItem } from './visibility.ts';

export type NotifyDeps = {
	runtimes: ReadonlyMap<string, TenantRuntime>;
	links: ThreadLinks;
	store: Pick<Store, 'moveDiscordItems'>;
	poster: Poster;
	planeUrl: string;
	/** Plane web address, for work-item links (`planeUrl` is the API host: avatars). */
	planeWebUrl: string;
	log: Log;
};

type Item = VisibleItem & { sequenceId: number; name: string };

const QUOTE_MAX = 1000;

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

/** Plane lookups happen here (retried as a whole); every send is its own Delivery, made by the poster. */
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
		item: VisibleItem,
		kind: EventKind,
	): Promise<ChannelRoute[]> {
		const moduleIds = [
			...new Set(
				rt.tenant.channels.flatMap((r) =>
					r.projectId === item.projectId && r.moduleId !== null ? [r.moduleId] : [],
				),
			),
		];
		const inModules =
			moduleIds.length > 0 ? await rt.plane.getWorkItemModules(item, moduleIds) : [];
		return routesFor(rt.tenant, item.projectId, inModules).filter((r) => r.events.includes(kind));
	}

	/**
	 * Names the people of one message. Plane is asked once, and only for those who are not in the user table;
	 * `also` are ids it is asked for in any case.
	 */
	async function people(
		rt: TenantRuntime,
		m: Messages,
		planeUserIds: readonly string[],
		also: readonly string[] = [],
	) {
		const unmapped = planeUserIds.filter((id) => rt.users.toDiscord(id) === null);
		const members = await rt.members([...also, ...unmapped]);
		const ping = (id: string): string | null => {
			const discordId = rt.users.toDiscord(id);
			return discordId === null ? null : `<@${discordId}>`;
		};
		return {
			members,
			who: (id: string): string => ping(id) ?? (members.get(id)?.displayName || m.someone),
			mention: (id: string): string => ping(id) ?? `@${members.get(id)?.displayName || m.someone}`,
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

	function toChannel(
		rt: TenantRuntime,
		event: PlaneEvent,
		item: Item,
		key: string,
		channelId: string,
		message: { content: string },
	): Delivery {
		const target = {
			tenant: rt.tenant,
			channelId,
			item: { id: item.id, projectId: item.projectId, key, name: item.name },
		};
		return deps.poster.toChannel(event.eventKey, target, message);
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
		const key = await rt.keyOf(item, item.sequenceId);
		if (key === null) {
			skip(event, 'unknown_project', 'error');
			return [];
		}
		const url = workItemUrl(deps.planeWebUrl, rt.tenant.workspace, key);
		const m = messages(rt.tenant.locale);
		const who = (await people(rt, m, [actorId])).who(actorId);
		const text = (action: string) => ({
			content: [
				`**${key}** ${item.name}`,
				`${action} · ${who}`,
				`[${m.openInPlane}](<${url}>)`,
			].join('\n'),
		});
		const deliveries: Delivery[] = [];
		if (what !== null)
			for (const route of channels)
				deliveries.push(toChannel(rt, event, item, key, route.channelId, text(what)));
		for (const [userId, reason] of recipients)
			deliveries.push(
				deps.poster.toPerson(event.eventKey, { tenant: rt.tenant.id, userId }, text(reason)),
			);
		return deliveries;
	}

	async function onCreated(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'workitem.created' }>,
		pass: VisibleItem,
	): Promise<Delivery[]> {
		const bot = await rt.plane.botUserId();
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
		const channels = await channelsFor(rt, pass, 'created');
		const seen = { ...pass, sequenceId: item.sequenceId, name: item.name };
		return assemble(rt, event, seen, event.actorId, m.itemCreated, channels, recipients);
	}

	async function onUpdated(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'workitem.updated' }>,
		pass: VisibleItem,
	): Promise<Delivery[]> {
		const bot = await rt.plane.botUserId();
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
			const now = await rt.state(pass, item.stateId);
			if (!now) return (skip(event, 'unknown_state', 'error'), []);
			if (now.group === 'completed' || now.group === 'cancelled') {
				const before =
					previous.stateId === undefined ? null : await rt.state(pass, previous.stateId);
				if (before?.group !== now.group)
					what = now.group === 'completed' ? m.itemClosed : m.itemCancelled;
			}
		}
		const channels = what === null ? [] : await channelsFor(rt, pass, 'closed');
		const seen = { ...pass, sequenceId: item.sequenceId, name: item.name };
		return assemble(rt, event, seen, event.actorId, what, channels, recipients);
	}

	/** Comment → every bound thread of the item; empty text after the translation means no message. */
	async function threadDeliveries(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'comment.created' }>,
		html: string,
	): Promise<Delivery[]> {
		const threads = deps.links.ofItem(rt.tenant.id, event.workItemId);
		if (threads.length === 0) return [];
		const m = messages(rt.tenant.locale);
		// The author is asked for even when mapped: the webhook posts under the Plane name and avatar.
		const { members, mention } = await people(rt, m, planeMentions(html), [event.actorId]);
		const content = planeHtmlToDiscord(html, mention).trim();
		if (content === '') return [];
		const author = members.get(event.actorId);
		const avatarUrl = webhookAvatar(author?.avatarUrl, deps.planeUrl);
		const message = {
			content,
			username: author?.displayName,
			...(avatarUrl === undefined ? {} : { avatarUrl }),
		};
		return threads.map((t) => deps.poster.toThread(event.eventKey, t, message));
	}

	async function onComment(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'comment.created' }>,
		pass: VisibleItem,
	): Promise<Delivery[]> {
		const bot = await rt.plane.botUserId();
		const html = event.commentHtml ?? (await rt.plane.getComment(pass, event.commentId)).html;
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
		// The label may have come since the check of the event: this answer of Plane decides, threads included.
		const item = await rt.read(pass, event.workItemId);
		if (item === null) return (skip(event, 'hidden_label'), []);
		return [
			...(await assemble(rt, event, item, event.actorId, null, [], recipients)),
			...inThreads,
		];
	}

	/** Only records: nothing is published, and Plane is asked nothing. */
	function onTransferred(
		rt: TenantRuntime,
		event: Extract<PlaneEvent, { kind: 'workitem.transferred' }>,
	): Delivery[] {
		const tenant = rt.tenant.id;
		deps.store.moveDiscordItems(tenant, event.workItemId, event.projectId);
		const threads = deps.links.moved(tenant, event.workItemId, event.projectId);
		if (threads > 0) deps.log({ event: 'thread.moved', tenant, item: event.workItemId, threads });
		return [];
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
		const project = rt.project(event.projectId);
		if (project === null) return (skip(event, 'hidden_project'), [answer(m.runHidden)]);
		let pass: VisibleItem | null;
		try {
			pass = await rt.item(project, event.workItemId);
		} catch (error) {
			// The queue drops a job refused like this at once, and no other tenant answers the run.
			if (!(error instanceof PlaneApiError) || isRetryable(error)) throw error;
			// The status tells a removed item (404) from a lost permission (403).
			const { status } = planeFailure(error);
			return (skip(event, 'label_unread', 'error', status), [answer(m.runHidden)]);
		}
		if (pass === null) return (skip(event, 'hidden_label'), [answer(m.runHidden)]);
		// A bound thread repeats the comment through the thread sync, so sending a mention made in a comment to its
		// channel would duplicate it. A mention made elsewhere is repeated by nobody.
		const inThreads =
			event.commentId === null ? [] : deps.links.ofItem(rt.tenant.id, event.workItemId);
		const threaded = new Set(inThreads.map((t) => t.channelId));
		const routed = await channelsFor(rt, pass, 'mention');
		if (routed.length === 0) return [answer(m.runNoChannel)];
		const channels = routed.filter((r) => !threaded.has(r.channelId));
		if (channels.length === 0) return [answer(m.runInThread)];
		const noProject = (): Delivery[] => (
			skip(event, 'unknown_project', 'error'),
			[answer(m.runNoProject)]
		);
		// Before the item is read: Plane may refuse that read for a project it no longer lists, and the run still
		// needs its answer.
		if (!(await rt.lists(project))) return noProject();
		// As above: a label put on since the check hides the item here too.
		const item = await rt.read(project, event.workItemId);
		if (item === null) return (skip(event, 'hidden_label'), [answer(m.runHidden)]);
		const key = await rt.keyOf(item, item.sequenceId);
		if (key === null) return noProject();
		const url = workItemUrl(deps.planeWebUrl, rt.tenant.workspace, key);
		let who = m.someone;
		let quote: string | null = null;
		if (event.commentId !== null) {
			const found = await rt.plane.getComment(item, event.commentId);
			const named = await people(rt, m, [found.actorId, ...planeMentions(found.html)]);
			who = named.who(found.actorId);
			const markdown = planeHtmlToDiscord(found.html, named.mention).trim();
			if (markdown !== '')
				quote = truncate(markdown, QUOTE_MAX)
					.split('\n')
					.map((line) => `> ${line}`)
					.join('\n');
		}
		// The quote goes last: Discord's length cut then eats the quote, never the link.
		const message = {
			content: [
				`**${key}** ${item.name}`,
				`${m.botMentioned} · ${who}`,
				`[${m.openInPlane}](<${url}>)`,
				...(quote === null ? [] : [quote]),
			].join('\n'),
		};
		return [
			...channels.map((r) => toChannel(rt, event, item, key, r.channelId, message)),
			answer(`→ Discord: ${channels.map((r) => r.channelId).join(', ')}`),
		];
	}

	return async (event) => {
		const rt = deps.runtimes.get(event.tenant);
		if (!rt) return (skip(event, 'unknown_tenant', 'error'), []);
		if (event.kind === 'agent.mention') return onMention(rt, event);
		// Before the check of hidden projects: a transfer into one must be recorded, or the thread stays visible.
		if (event.kind === 'workitem.transferred') return onTransferred(rt, event);
		// Hidden projects (the owner's decision 2026-10-23), projects outside `projects` and items with a hidden label:
		// no topics, no DMs, no comments. A mention is answered in `onMention`.
		const project = rt.project('item' in event ? event.item.projectId : event.projectId);
		if (project === null) return (skip(event, 'hidden_project'), []);
		// Before the labels are read: our own change needs nothing from Plane about the item.
		if (await deps.links.isOwnActor(rt, event.actorId)) return (skip(event, 'own'), []);
		const pass = await rt.item(project, 'item' in event ? event.item.id : event.workItemId);
		if (pass === null) return (skip(event, 'hidden_label'), []);
		switch (event.kind) {
			case 'workitem.created':
				return onCreated(rt, event, pass);
			case 'workitem.updated':
				return onUpdated(rt, event, pass);
			case 'comment.created':
				return onComment(rt, event, pass);
		}
	};
}
