import { ttl } from '@alxwlw/plane-kit/ttl';

import { path, type PlaneHttp, str } from './http.ts';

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
