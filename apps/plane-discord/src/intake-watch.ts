// What became of the requests filed into Intake: each round asks Plane, and a decision is told in the thread of the
// request, or as a reply to the message the command was called on. Logs carry ids and reasons, never text.
import { PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError, planeFailure } from '@alxwlw/plane-app/http';
import { workItemUrl } from '@alxwlw/plane-kit/links';
import { failure, type Log } from '@alxwlw/plane-kit/log';
import { isRetryable } from '@alxwlw/plane-kit/queue';

import { usesIntake } from './config.ts';
import { mdLabel } from './discord/ix-common.ts';
import { deliveryNonce, DISCORD_ERR, type DiscordApi, DiscordApiError } from './discord/rest.ts';
import { messages } from './i18n.ts';
import type { FiledRequest, IntakeRequests } from './intake-requests.ts';
import type { SeenWorkItem, TenantRuntime } from './runtime.ts';
import type { ThreadLinks } from './thread-links.ts';
import type { VisibleProject } from './visibility.ts';

/** How many requests of a tenant one round asks about. */
const PER_ROUND = 20;

const LOCKED_CODES: ReadonlySet<number | null> = new Set<number>([
	DISCORD_ERR.THREAD_LOCKED,
	DISCORD_ERR.THREAD_ARCHIVED,
]);

/** Why the place itself takes no message; null: any other failure. */
function placeRefusal(error: unknown): 'locked' | 'no_channel' | 'no_access' | null {
	if (!(error instanceof DiscordApiError)) return null;
	// Discord does not document the HTTP status of these two codes: they are read whatever the status is.
	if (LOCKED_CODES.has(error.code)) return 'locked';
	return error.reason === 'no_channel' || error.reason === 'no_access' ? error.reason : null;
}

/** One round over the requests that wait for a decision. A round that starts while another runs does nothing. */
export function createIntakeWatch(deps: {
	runtimes: ReadonlyMap<string, TenantRuntime>;
	requests: IntakeRequests;
	links: Pick<ThreadLinks, 'ofItem' | 'dropIfGone'>;
	discord: Pick<DiscordApi, 'sendMessage'>;
	/** The delivery queue: it repeats a job Discord did not answer. */
	push: (label: string, run: () => Promise<void>) => void;
	planeWebUrl: string;
	log: Log;
	now: () => number;
}): () => Promise<void> {
	const { requests, links, discord, log } = deps;

	/** ``[`KEY` “name”](<url>)``; null: Plane does not list the project. */
	async function target(rt: TenantRuntime, item: SeenWorkItem): Promise<string | null> {
		const key = await rt.keyOf(item, item.sequenceId);
		if (key === null) return null;
		const url = workItemUrl(deps.planeWebUrl, rt.tenant.workspace, key);
		return `[\`${key}\` ${messages(rt.tenant.locale).quoted(mdLabel(item.name))}](<${url}>)`;
	}

	/** The link to what a duplicate repeats; null when the server may not show it or Plane refuses to. */
	async function original(
		rt: TenantRuntime,
		project: VisibleProject,
		workItemId: string,
	): Promise<string | null> {
		let item: SeenWorkItem | null;
		try {
			item = await rt.read(project, workItemId);
		} catch (error) {
			// Any other failure is one of Plane: the decision is not told by half.
			if (error instanceof PlaneApiError && (error.status === 403 || error.status === 404))
				return null;
			throw error;
		}
		return item === null ? null : target(rt, item);
	}

	async function deliver(request: FiledRequest, content: string, label: string): Promise<void> {
		// A repeat of the job by the queue carries the same nonce.
		const message = { content, nonce: deliveryNonce(label) };
		// Read when the job runs: `/plane-link` may have moved the thread while the job was queued.
		const link = links
			.ofItem(request.tenant, request.workItemId)
			.find((l) => l.channelId === request.channelId);
		if (link !== undefined) {
			try {
				await discord.sendMessage(link.threadId, message);
				return;
			} catch (error) {
				// A thread that is gone loses its binding, one that only refuses keeps it; the message is answered in both cases.
				links.dropIfGone(link, error);
				if (placeRefusal(error) === null) throw error;
			}
		}
		try {
			await discord.sendMessage(request.channelId, { ...message, replyTo: request.messageId });
		} catch (error) {
			const reason = placeRefusal(error);
			if (reason === null) throw error;
			log({
				event: 'intake.undelivered',
				level: 'warn',
				tenant: request.tenant,
				item: request.workItemId,
				channel: request.channelId,
				message: request.messageId,
				reason,
			});
		}
	}

	/** Asks Plane about one request and queues its decision, if it has one. */
	async function check(rt: TenantRuntime, request: FiledRequest): Promise<void> {
		const project = rt.project(request.projectId);
		if (project === null) return;
		const found = await rt.request(project, request.workItemId);
		if (found === null || found.status === 'pending' || found.status === 'snoozed') return;
		const { status, duplicateOf, item } = found;
		const targetMd = await target(rt, item);
		if (targetMd === null) {
			log({
				event: 'intake.check_failed',
				level: 'warn',
				tenant: request.tenant,
				item: request.workItemId,
				reason: 'unknown_project',
			});
			return;
		}
		const m = messages(rt.tenant.locale);
		let content: string;
		if (status === 'duplicate') {
			const of = duplicateOf === null ? null : await original(rt, project, duplicateOf);
			content = m.requestDuplicate(targetMd, of);
		} else
			content = status === 'accepted' ? m.requestAccepted(targetMd) : m.requestDeclined(targetMd);
		const label = `intake:${request.workItemId}:${status}`;
		deps.push(label, async () => {
			// While this one waited in the queue, an earlier job of the decision may have told it, or the item may have moved
			// to another project: the next round asks there, if the server sees that one, and tells the new key.
			if (!requests.waits(request)) return;
			await deliver(request, content, label);
			requests.close(request);
		});
	}

	async function roundOf(tenant: string, rt: TenantRuntime): Promise<void> {
		for (const request of requests.due(tenant, PER_ROUND)) {
			try {
				await check(rt, request);
			} catch (error) {
				log({
					event: 'intake.check_failed',
					level: 'warn',
					tenant,
					item: request.workItemId,
					...failure(error),
					...planeFailure(error),
				});
				// Plane or its token endpoint is failing: the rest of the tenant waits for the next round.
				if (error instanceof PlaneAuthError || isRetryable(error)) return;
			} finally {
				// Also one with nothing to tell or one that failed: it goes to the back, so it neither holds a place in
				// every round nor, failing every time, ends each one before the requests behind it.
				requests.asked(request, deps.now());
			}
		}
	}

	let running = false;
	return async () => {
		if (running) return;
		running = true;
		try {
			for (const [tenant, rt] of deps.runtimes)
				if (usesIntake(rt.tenant)) await roundOf(tenant, rt);
		} finally {
			running = false;
		}
	};
}
