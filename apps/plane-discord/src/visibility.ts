// What a server may see. Every other module asks here instead of reading the lists of the tenant.
import type { Tenant } from './config.ts';

/** True for a project the tenant hides, or one outside its `projects` when it lists them. */
export const isHidden = (tenant: Tenant, projectId: string): boolean =>
	tenant.hiddenProjects.includes(projectId) ||
	(tenant.projects !== null && !tenant.projects.includes(projectId));
