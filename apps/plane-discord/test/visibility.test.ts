import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { mentionOwner } from '../src/visibility.ts';
import { ID, tenantOf } from './notify-world.ts';

const [A, B, C] = [ID(1), ID(2), ID(3)];

describe('mentionOwner', () => {
	const WS = ID(900);
	const of = (id: string, projects: string[], workspaceId = WS): Tenant => ({
		...tenantOf([], id),
		workspaceId,
		projects,
	});
	const tenants = [of('elsewhere', [C], ID(902)), of('initech', [A]), of('umbrella', [B])];

	test('проект в списке второго тенанта → он', () => {
		expect(mentionOwner(tenants, WS, B)).toBe('umbrella');
	});

	test('проекта нет ни у кого → первый тенант воркспейса', () => {
		expect(mentionOwner(tenants, WS, ID(9))).toBe('initech');
	});

	test('тенант другого воркспейса не выбирается', () => {
		expect(mentionOwner(tenants, WS, C)).toBe('initech');
		expect(mentionOwner(tenants, ID(903), C)).toBeNull();
	});
});
