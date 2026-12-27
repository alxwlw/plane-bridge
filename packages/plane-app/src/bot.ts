import { ttl } from '@alxwlw/plane-kit/ttl';

import { botTokenAuth, type Fetch } from './auth.ts';
import type { PlaneTenant } from './config.ts';
import { path, type PlaneHttp, planeHttp, str } from './http.ts';

/** The API of a tenant's workspace under the bot token of its Plane App installation. */
export function installationHttp(opts: {
	planeUrl: string;
	tenant: Pick<PlaneTenant, 'workspace' | 'auth'>;
	/** Scopes of the app registration. */
	scopes: readonly string[];
	fetch?: Fetch;
	/** Clock of the token's renewal. */
	now?: () => number;
	/** As in `planeHttp`. */
	limiter?: { acquire: () => Promise<void> };
	maxPages?: number;
	/** Of a call of the API; the token request keeps its own. */
	timeoutMs?: number;
}): PlaneHttp {
	const { planeUrl, tenant, scopes, fetch, now, limiter, maxPages, timeoutMs } = opts;
	const auth = botTokenAuth({ planeUrl, ...tenant.auth, scopes, fetch, now });
	const { workspace } = tenant;
	return planeHttp({ planeUrl, workspace, auth, fetch, limiter, maxPages, timeoutMs });
}

/** app_bot of the installation; remembered after the first success, a failure is asked again. */
export function installationBot(http: PlaneHttp, appInstallationId: string): () => Promise<string> {
	return ttl(async () => {
		const { body } = await http.request('GET', path`/auth/o/app-installation/`, {
			query: { id: appInstallationId },
			base: 'origin',
		});
		// The endpoint answers one installation, as an object or an array of rows.
		if (!Array.isArray(body)) return str(body, 'app_bot');
		const row: unknown = body.find((r) => str(r, 'id') === appInstallationId);
		if (row === undefined) throw new Error('Plane app-installation: no row for this installation');
		return str(row, 'app_bot');
	}, Number.POSITIVE_INFINITY);
}
