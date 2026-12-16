import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { responseError } from "../response.ts";
import { readConfig, type Config } from "./config.ts";
import { readLock, type Lock } from "./lock.ts";
import { regularPath, statOptional } from "./paths.ts";

export const trackingDirectories = [".skillbox", "skillbox"] as const;
type TrackingDirectory = (typeof trackingDirectories)[number];

export interface WorkspaceContext {
	/** Canonical workspace identity, also used by prepared manifests and import cycles. */
	root: string;
	/** One fixed tracking directory and ownership family for all consumer state. */
	paths: ReturnType<typeof workspacePaths>;
	config: Config | undefined;
	/** Resolution state, not authority for the physical installation. */
	lock: Lock | undefined;
}
export type WorkspaceSnapshot = WorkspaceContext & { config: Config; lock: Lock };

export async function selectWorkspace(
	root: string,
	selection: "active" | "shared" = "active",
): Promise<WorkspaceContext> {
	root = await realpath(root);
	const [hidden, visible] = trackingDirectories;
	const directory = (await statOptional(join(root, visible))) ? visible : hidden;
	if (directory === visible && (await statOptional(join(root, hidden))))
		throw responseError(
			"WORKSPACE_DIRECTORY_CONFLICT",
			`Both ${hidden}/ and ${visible}/ exist in ${root}. Keep only one tracking directory.`,
			{ input: root },
		);
	const local = workspacePaths(directory, "local");
	const paths =
		selection === "active" && (await statOptional(join(root, local.config)))
			? local
			: workspacePaths(directory, "shared");
	for (const path of [paths.config, paths.lock, paths.patches]) await regularPath(root, path);
	const config = await readConfig(root, paths.config);
	if (paths.kind === "local" && !config)
		throw responseError("CONFIG_NOT_FOUND", `Missing selected ${paths.config}.`, {
			input: paths.config,
		});
	return { root, paths, config, lock: await readLock(root, paths.lock) };
}

export function workspacePaths(directory: TrackingDirectory, kind: "shared" | "local") {
	const owner = kind === "shared" ? directory : `${directory}/.local`;
	return {
		directory,
		kind,
		config: `${owner}/config.json`,
		lock: `${owner}/lock.json`,
		patches: `${owner}/patches`,
		prepare: `${directory}/.prepare`,
		render: `${directory}/.render`,
		receipt: `${directory}/.local/install-state.json`,
	};
}
