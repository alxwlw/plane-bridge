/**
 * Link to a work item in the Plane web app: `<web>/<workspace>/browse/<KEY>/`.
 * `webUrl` is the Plane web address (a trailing slash is dropped, a path prefix is kept), on Plane Cloud
 * `https://app.plane.so`, not the API host `https://api.plane.so`. Workspace and key are URL-encoded.
 */
export function workItemUrl(webUrl: string, workspace: string, key: string): string {
	return `${webUrl.replace(/\/+$/, '')}/${encodeURIComponent(workspace)}/browse/${encodeURIComponent(key)}/`;
}

/** Link to a module in the Plane web app: `<web>/<workspace>/projects/<id>/modules/<id>/`; `webUrl` as of `workItemUrl`. */
export function moduleUrl(
	webUrl: string,
	workspace: string,
	projectId: string,
	moduleId: string,
): string {
	const [ws, project, module] = [workspace, projectId, moduleId].map(encodeURIComponent);
	return `${webUrl.replace(/\/+$/, '')}/${ws}/projects/${project}/modules/${module}/`;
}
