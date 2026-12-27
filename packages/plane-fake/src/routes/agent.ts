// Not recorded: the answer of an agent run needs a bot token; from apps/plane-discord/src/plane/client.ts.

import { isRecord } from '@alxwlw/plane-kit/record';

import { created, type Route, text } from './route.ts';

export const agentRoutes: Route[] = [
	{
		method: 'POST',
		path: '/runs/:run/activities/',
		fields: ['type', 'content'],
		handle: ({ server, params, body }) => {
			const content = isRecord(body.content) ? body.content : {};
			server.activities.push({ run: params.run, body: text(content.body) ?? '' });
			return created({});
		},
	},
];
