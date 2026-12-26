// Not recorded: the answer of an agent run needs a bot token; from apps/plane-discord/src/plane/client.ts.
import { isRow } from '@alxwlw/plane-app/http';

import { created, type Route, text } from './route.ts';

export const agentRoutes: Route[] = [
	{
		method: 'POST',
		path: '/runs/:run/activities/',
		fields: ['type', 'content'],
		handle: ({ server, params, body }) => {
			const content = isRow(body.content) ? body.content : {};
			server.activities.push({ run: params.run ?? '', body: text(content.body) ?? '' });
			return created({});
		},
	},
];
