import { PlaneServer, type Spied, spy } from '@alxwlw/plane-fake';

import { PlaneClient } from '../src/plane/client.ts';

/** The app's own client over a Plane in memory. Seed and read `server`; `calls` and `failNext` go by the client's method names. */
export class FakePlane extends PlaneClient {
	readonly calls: string[];
	readonly failNext: Spied<PlaneClient>['failNext'];

	constructor(readonly server: PlaneServer = new PlaneServer()) {
		super(server.http(), 'inst-1');
		const spied = spy<PlaneClient>(this);
		this.calls = spied.calls;
		this.failNext = spied.failNext;
	}
}
