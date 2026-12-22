import type { Log } from '@alxwlw/plane-kit/log';

import type { Tenant } from './config.ts';
import type { DiscordApi } from './discord/rest.ts';
import { messages } from './i18n.ts';
import type { Store } from './store.ts';

/**
 * Alerts when a tenant's Plane stays silent longer than `silenceHours`, and again when it comes back.
 * Plane's own webhook status is not readable with a bot token (403, design §10), so silence is all there is.
 * One tenant's failure never stops the others; a failed send is retried on the next tick.
 */
export async function checkSilence(deps: {
	tenants: readonly Tenant[];
	store: Store;
	discord: DiscordApi;
	log: Log;
	now: number;
	startedAt: number;
}): Promise<void> {
	const { store, discord, log, now, startedAt } = deps;
	for (const tenant of deps.tenants) {
		try {
			const m = messages(tenant.locale);
			await store.deliveries.checkSilence({
				tenant: tenant.id,
				silenceHours: tenant.silenceHours,
				now,
				startedAt,
				log,
				tell: async (news) => {
					if (tenant.serviceChannelId === null) return;
					const content =
						news.kind === 'silent' ? m.planeSilent(news.hours, tenant.workspace) : m.planeBack;
					await discord.sendMessage(tenant.serviceChannelId, { content });
				},
			});
		} catch (error) {
			// Error text stays out: a Discord failure carries status and code only, but the sink is a log.
			log({
				event: 'watchdog.failed',
				level: 'error',
				tenant: tenant.id,
				error: error instanceof Error ? error.name : 'unknown',
			});
		}
	}
}
