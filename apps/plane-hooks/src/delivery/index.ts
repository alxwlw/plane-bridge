import type { VercelPreview, VercelSwitch } from '../vercel.ts';
import { type DeployFact, type DeployResult, handleDeploy } from './deploy.ts';
import { type DeliveryPorts, eventsOf } from './deps.ts';
import { handlePullRequest, type PullEvent } from './pr.ts';
import { handlePreview, type PreviewResult } from './preview.ts';
import { switchFact } from './switch.ts';
import type { SyncResult } from './sync.ts';

export type { DeployFact, DeployResult } from './deploy.ts';
export type { DeliveryPorts } from './deps.ts';
export type { PullEvent } from './pr.ts';
export type { PreviewResult } from './preview.ts';
export type { SyncResult } from './sync.ts';

export type Delivery = {
	/** Links the PR into the work items it names and moves the ones it owns. */
	pullRequest(event: PullEvent): Promise<{ linked: number; synced: SyncResult[] }>;
	/** One deploy of an environment: notes, moves, the release, then the cursor. */
	deploy(fact: DeployFact): Promise<DeployResult>;
	/** The deploy a Vercel promote or rollback stands for; null — GitHub has no record of one. */
	switched(event: VercelSwitch): Promise<DeployResult | null>;
	/** One comment per work item and Vercel project, kept up to date. */
	preview(preview: VercelPreview): Promise<PreviewResult[]>;
};

/** One per tenant: caches projects and states, and asks what an environment runs afresh on every event. */
export function createDelivery(ports: DeliveryPorts): Delivery {
	const event = eventsOf(ports);
	return {
		pullRequest: (pull) => handlePullRequest(event(), pull),
		deploy: (fact) => handleDeploy(event(), fact),
		async switched(switched) {
			const deps = event();
			const fact = await switchFact(deps, switched);
			return fact === null ? null : handleDeploy(deps, fact);
		},
		preview: (preview) => handlePreview(event(), preview),
	};
}
