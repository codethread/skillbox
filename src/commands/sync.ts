import {
	cp,
	mkdir,
	mkdtemp,
	readlink,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { responseError } from "../response.ts";
import { expandLinks } from "../workspace/links.ts";
import { hashTree } from "../workspace/patches.ts";
import { exportIds, isLocalSource, type Bundles } from "../workspace/bundles.ts";
import { contributionIdentity, type Config } from "../workspace/config.ts";
import { emptyLock, jsonText, lockSchema, readLock, type Lock } from "../workspace/lock.ts";
import { z } from "zod";
import { selectWorkspace, workspacePaths, type WorkspaceContext } from "../workspace/context.ts";
import { applyInvocationPolicy } from "../workspace/invocation.ts";
import { readOptional, regularPath, statOptional } from "../workspace/paths.ts";
import { publish } from "../workspace/publish.ts";

const receiptSchema = z.strictObject({
	version: z.literal(1),
	owner: z.enum(["shared", "local"]),
	personalInitialized: z.boolean(),
	installed: lockSchema.shape.installed,
});
export type InstallationReceipt = z.infer<typeof receiptSchema>;
/** `fromLock` marks a receipt rebuilt from the shared lock, whose hashes are portable rather than installed bytes. */
export type InstallationState = InstallationReceipt & { fromLock: boolean };

export interface SyncResult {
	status: "synced" | "unchanged";
	config: string;
	installed: number;
	unchanged: number;
	removed: number;
}
export async function sync(input: {
	bundles: Bundles;
	cwd: string;
	workspace?: string;
	frozen?: boolean;
}): Promise<SyncResult> {
	const context = await selectWorkspace(
		await realpath(resolve(input.cwd, input.workspace ?? ".")),
	);
	const { config, paths } = context;
	if (!config)
		throw responseError("CONFIG_NOT_FOUND", `Missing ${paths.config}.`, {
			input: paths.config,
		});
	if (input.frozen && !context.lock)
		throw responseError("LOCK_MISSING", `Missing ${paths.lock}.`, { input: paths.lock });
	const receipt = await installationState(context);
	let lock = context.lock;
	if (!lock && paths.kind === "local")
		lock = await input.bundles.resolvePins({ ...context, config, lock: emptyLock() });
	if (!lock && config.sources.length)
		throw responseError("LOCK_MISSING", `Missing ${paths.lock}. Register sources with add.`, {
			input: paths.lock,
		});
	return reconcile(input.bundles, {
		context,
		config,
		candidate: lock ?? emptyLock(),
		receipt,
		frozen: input.frozen,
	});
}

/** Stage exports, selected installation and metadata together; publish only after all checks pass. */
export async function reconcile(
	bundles: Bundles,
	input: {
		context: WorkspaceContext;
		config: Config;
		candidate: Lock;
		receipt: InstallationState;
		writeConfig?: boolean;
		frozen?: boolean;
	},
): Promise<SyncResult> {
	const { context, config, receipt, writeConfig = false, frozen = false } = input;
	const { root, paths, lock: current } = context;
	let candidate = input.candidate;
	const outOfDate = () =>
		responseError(
			"LOCK_OUT_OF_DATE",
			`Lock ${paths.lock} is out of date. Run sync without --frozen.`,
			{ input: paths.lock },
		);
	const sources: Lock["sources"] = {};
	for (const contribution of config.sources) {
		const key = contributionIdentity(contribution);
		const entry = candidate.sources[key];
		if (!entry)
			throw responseError(
				"PIN_MISSING",
				`Missing source pin for ${contribution.source}. Register it with add.`,
				{ source: contribution.source },
			);
		if (isLocalSource(contribution.source) && contribution.ref)
			throw responseError("REF_UNSUPPORTED", "Local authored sources do not accept ref.", {
				source: contribution.source,
			});
		sources[key] = { contribution, pin: entry.pin };
	}
	if (frozen && !isDeepStrictEqual(candidate.sources, sources)) throw outOfDate();
	if (frozen) {
		const selected: Record<string, { bundle: string; directory: string }> = {};
		for (const id of config.install) {
			const bundle = Object.hasOwn(candidate.bundles, id) ? candidate.bundles[id] : undefined;
			if (!bundle) throw outOfDate();
			for (const member of bundle.members) {
				if (Object.hasOwn(selected, member.name)) throw outOfDate();
				selected[member.name] = { bundle: id, directory: member.directory };
			}
		}
		const installed = Object.fromEntries(
			Object.entries(candidate.installed).map(([name, entry]) => [
				name,
				{ bundle: entry.bundle, directory: entry.directory },
			]),
		);
		if (!isDeepStrictEqual(selected, installed)) throw outOfDate();
	}
	candidate = { ...candidate, sources };
	const unverified = await preflight(root, receipt);
	const staging = await mkdtemp(join(root, ".skillbox-sync-"));
	let retain = false;
	try {
		const ids = new Set([...(await exportIds({ ...context, config })), ...config.install]);
		const next: Lock = { ...candidate, bundles: {}, installed: {} };
		const receiptInstalled: Lock["installed"] = {};
		await mkdir(join(staging, ".agents/skills"), { recursive: true });
		for (const id of [...ids].sort()) {
			const directory = join(staging, "exports", id);
			await mkdir(dirname(directory), { recursive: true });
			const composed = await bundles.compose(
				{ ...context, config, lock: candidate },
				id,
				directory,
			);
			const { nativeDirectories, ...locked } = composed;
			next.bundles[id] = locked;
			if (!config.install.includes(id)) continue;
			for (const member of composed.members) {
				if (Object.hasOwn(next.installed, member.name))
					throw responseError(
						"SKILL_NAME_COLLISION",
						`Installed skill collision: ${member.name}.`,
						{ skill: member.name },
					);
				const installed = join(staging, ".agents/skills", member.name);
				await cp(join(directory, member.directory), installed, {
					recursive: true,
					preserveTimestamps: true,
				});
				await applyInvocationPolicy(installed);
				const entry = {
					bundle: id,
					directory: member.directory,
					hash: await hashTree(installed),
				};
				next.installed[member.name] = entry;
				// The lock keeps the portable hash; the receipt records the bytes this destination holds.
				const expanded =
					nativeDirectories.has(member.directory) &&
					(await expandLinks({
						skill: member.name,
						staged: installed,
						final: join(root, ".agents/skills", member.name),
						mode: config.linkMode ?? "relative",
					}));
				receiptInstalled[member.name] = expanded
					? { ...entry, hash: await hashTree(installed) }
					: entry;
			}
		}
		const parsedNext = lockSchema.parse(next);
		if (frozen && !isDeepStrictEqual(current, parsedNext)) throw outOfDate();
		let unchanged = 0;
		for (const [name, entry] of Object.entries(receiptInstalled)) {
			const path = join(root, ".agents/skills", name);
			if ((await statOptional(path))?.isDirectory() && (await hashTree(path)) === entry.hash)
				unchanged++;
		}
		// A receipt rebuilt from the lock cannot vouch for installed bytes: only exactly what was staged is unedited.
		for (const name of unverified) {
			const path = join(root, ".agents/skills", name);
			if ((await hashTree(path)) !== receiptInstalled[name]?.hash) throw modified(name, path);
		}
		const removed = Object.keys(receipt.installed).filter(
			(name) => !Object.hasOwn(next.installed, name),
		).length;
		const nextReceipt: InstallationReceipt = {
			version: 1,
			owner: paths.kind,
			personalInitialized: receipt.personalInitialized || paths.kind === "local",
			installed: receiptInstalled,
		};
		const receiptText = jsonText(nextReceipt);
		const configText = jsonText(config);
		const nextText = jsonText(parsedNext);
		const sameConfig =
			!writeConfig || (await readOptional(join(root, paths.config))) === configText;
		if (
			(await readOptional(join(root, paths.receipt))) === receiptText &&
			(frozen || jsonText(current) === nextText) &&
			sameConfig &&
			unchanged === Object.keys(next.installed).length &&
			(await statOptional(join(root, ".agents/skills")))?.isDirectory() &&
			(await hasClaudeLink(root))
		)
			return {
				status: "unchanged",
				config: paths.config,
				installed: 0,
				unchanged,
				removed: 0,
			};
		await mkdir(dirname(join(staging, paths.receipt)), { recursive: true });
		const targets = [".agents/skills", ".claude/skills"];
		if (!frozen) {
			await writeFile(join(staging, paths.lock), nextText);
			targets.push(paths.lock);
		}
		await writeFile(join(staging, paths.receipt), receiptText);
		await mkdir(join(staging, ".claude"));
		await symlink("../.agents/skills", join(staging, ".claude/skills"));
		targets.push(paths.receipt);
		if (writeConfig) {
			await writeFile(join(staging, paths.config), configText);
			targets.push(paths.config);
		}
		try {
			await publish(
				staging,
				targets.map((path) => ({ staged: join(staging, path), target: join(root, path) })),
			);
		} catch (cause) {
			retain = true;
			throw responseError(
				"PUBLISH_FAILED",
				`Publication failed; recovery retained at ${staging}.`,
				{ input: staging },
				cause,
			);
		}
		return {
			status: "synced",
			config: paths.config,
			installed: Object.keys(next.installed).length - unchanged,
			unchanged,
			removed,
		};
	} finally {
		if (!retain) await rm(staging, { recursive: true, force: true });
	}
}

/** Names of installed skills a lock-derived receipt cannot vouch for; they must match the staged bytes. */
async function preflight(root: string, receipt: InstallationState): Promise<string[]> {
	const skills = join(root, ".agents/skills");
	const entry = await statOptional(skills);
	if (entry) {
		if (!entry.isDirectory())
			throw responseError(
				"MANAGED_SKILLS_INVALID",
				"Managed skills must be a real directory.",
				{ input: ".agents/skills" },
			);
		for (const name of await readdir(skills))
			if (!Object.hasOwn(receipt.installed, name))
				throw responseError(
					"UNMANAGED_SKILL",
					`Unmanaged skill would be replaced: ${name}.`,
					{ skill: name },
				);
	}
	const unverified: string[] = [];
	for (const [name, managed] of Object.entries(receipt.installed)) {
		const path = join(skills, name);
		const entry = await statOptional(path);
		if (!entry) continue;
		if (!entry.isDirectory()) throw modified(name, path);
		if ((await hashTree(path)) === managed.hash) continue;
		if (receipt.fromLock) unverified.push(name);
		else throw modified(name, path);
	}

	if ((await statOptional(join(root, ".claude/skills"))) && !(await hasClaudeLink(root)))
		throw responseError(
			"CLAUDE_SKILLS_LINK_INVALID",
			"Existing .claude/skills does not link to .agents/skills.",
			{ input: ".claude/skills" },
		);
	return unverified;
}
function modified(name: string, path: string) {
	return responseError(
		"MANAGED_SKILL_MODIFIED",
		`Managed skill was edited: ${path}. Back up or capture your edits before syncing.`,
		{ skill: name, input: path },
	);
}
async function hasClaudeLink(root: string): Promise<boolean> {
	const path = join(root, ".claude/skills");
	return (
		(await statOptional(path))?.isSymbolicLink() === true &&
		resolve(dirname(path), await readlink(path)) === join(root, ".agents/skills")
	);
}

export async function installationState(context: WorkspaceContext): Promise<InstallationState> {
	const { root, paths, lock } = context;
	const text = await readOptional(await regularPath(root, paths.receipt));
	let receipt: InstallationReceipt;
	if (text !== undefined) {
		try {
			receipt = receiptSchema.parse(JSON.parse(text));
		} catch (cause) {
			throw responseError(
				"INSTALL_STATE_INVALID",
				`Invalid ${paths.receipt}.`,
				{ input: paths.receipt },
				cause,
			);
		}
	} else {
		const privateLock = await statOptional(
			join(root, workspacePaths(paths.directory, "local").lock),
		);
		const output = join(root, ".agents/skills");
		const outputEntry = await statOptional(output);
		if (outputEntry && !outputEntry.isDirectory())
			throw responseError(
				"MANAGED_SKILLS_INVALID",
				"Managed skills must be a real directory.",
				{ input: ".agents/skills" },
			);
		if (privateLock && outputEntry && (await readdir(output)).length)
			throw responseError(
				"INSTALL_STATE_MISSING",
				`Missing ${paths.receipt} for an existing personal installation.`,
				{ input: paths.receipt },
			);
		const shared = privateLock
			? undefined
			: paths.kind === "shared"
				? lock
				: await readLock(root, workspacePaths(paths.directory, "shared").lock);
		receipt = {
			version: 1,
			owner: "shared",
			personalInitialized: privateLock !== undefined,
			installed: privateLock ? {} : (shared?.installed ?? {}),
		};
	}
	if (paths.kind === "local" && !lock && receipt.personalInitialized)
		throw responseError(
			"LOCK_MISSING",
			`Restore ${paths.lock} before using this initialized personal workspace.`,
			{ input: paths.lock },
		);
	return { ...receipt, fromLock: text === undefined };
}
