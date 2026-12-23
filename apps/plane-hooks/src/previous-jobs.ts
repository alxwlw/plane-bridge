// The inbox kinds of the previous version, read for one release: a job it left pending or failed still runs.
import type { DeployFact } from './delivery/deploy.ts';
import type { DokployBuild } from './dokploy.ts';
import type { IncidentReport, IncidentSignal } from './incident.ts';
import type { Rollout } from './rollout.ts';
import type { VercelPreview } from './vercel.ts';

/** What the job of a previous kind is now; null — not one of them. */
export function previousJob(
	kind: string,
	payload: unknown,
): { kind: 'rollout'; rollout: Rollout } | { kind: 'incident'; report: IncidentReport } | null {
	const unreported = { creator: null, incident: null } as const;
	switch (kind) {
		case 'vercel.preview': {
			const preview = payload as VercelPreview;
			return {
				kind: 'rollout',
				rollout: {
					...unreported,
					source: 'vercel',
					state: 'live',
					environment: null,
					sha: preview.sha,
					title: `${preview.project} → preview`,
					work: { kind: 'preview', preview },
				},
			};
		}
		case 'vercel.deploy': {
			const fact = payload as DeployFact;
			return {
				kind: 'rollout',
				rollout: {
					...unreported,
					source: 'vercel',
					state: 'live',
					environment: fact.environment,
					sha: fact.sha,
					title: `${fact.repo} → ${fact.environment} · ${fact.sha.slice(0, 7)}`,
					work: { kind: 'deploy', fact },
				},
			};
		}
		case 'dokploy.deployed': {
			// The stored event also carries its "Resolved" signal: that one was reported when the event arrived.
			const { app, at, url } = payload as DokployBuild;
			return {
				kind: 'rollout',
				rollout: {
					...unreported,
					source: 'dokploy',
					state: 'built',
					environment: null,
					sha: null,
					title: app,
					work: { kind: 'record', build: { app, at, url } },
				},
			};
		}
		case 'incident.resolve':
			return {
				kind: 'incident',
				report: { event: 'incident.resolve', signal: payload as IncidentSignal },
			};
		default:
			return null;
	}
}
