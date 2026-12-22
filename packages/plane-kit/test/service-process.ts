// The process under test in service.test.ts: `runProcess` around a `serve`, shaped by MODE.
import process from 'node:process';

import { jsonLog } from '@alxwlw/plane-kit/log';
import { runProcess, serve, type Service } from '@alxwlw/plane-kit/service';

const mode = process.env['MODE'];

const up = (): Service =>
	serve(
		{
			fetch: () => new Response('app'),
			// The mark tells the test the stop is draining: only then does it send a second signal.
			sources: [{ start: () => {}, stop: () => void process.stderr.write('stopping\n') }],
			idle: () => (mode === 'slow' ? Bun.sleep(300) : Promise.resolve()),
			close: () => {
				if (mode === 'close-throws') throw new TypeError('secret-from-a-request');
			},
			log: jsonLog(),
			port: 0,
			tenants: [],
		},
		{ listenPort: 0 },
	);

await runProcess(() => {
	if (mode === 'start-throws') throw new Error('PORT is missing');
	if (mode === 'start-rejects') return Promise.reject(new Error('PORT is missing'));
	if (mode === 'start-throws-a-string') return Promise.reject('PORT=secret');
	if (mode === 'hang') {
		// A pending promise alone does not keep a process alive.
		setInterval(() => {}, 1_000);
		process.stderr.write('starting\n');
		return new Promise<Service>(() => {});
	}
	const service = up();
	if (mode === 'reject')
		setTimeout(() => void Promise.reject(new TypeError('secret-from-a-request')), 0);
	return service;
});
