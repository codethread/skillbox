import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isMatching } from "ts-pattern";
import { z } from "zod";
import { responseError } from "../response.ts";
import { readAuthoredBundle, renderNativeSkills } from "../workspace/authoring.ts";
import { nativeBundle } from "../workspace/bundles.ts";
import { trackingDirectories, type WorkspaceContext } from "../workspace/context.ts";
import { applyInvocationPolicy } from "../workspace/invocation.ts";
import { expandLinks } from "../workspace/links.ts";
import type { Member } from "../workspace/lock.ts";
import { regularTree } from "../workspace/patches.ts";
import { regularPath, statOptional } from "../workspace/paths.ts";

const pageSchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(20),
	offset: z.coerce.number().int().min(0).default(0),
});

interface FilesInput {
	workspace: string;
	bundle: string;
	skill?: string;
	includes?: string;
	usedBy?: string;
	omitted?: boolean;
	limit?: string;
	offset?: string;
}

/** Page the authored graph of a producer bundle, before patches and without any installation. */
export async function files(input: FilesInput) {
	const { limit, offset } = pageSchema.parse(input);
	const { directory, members } = await nativeBundle(input.workspace, input.bundle);
	const { files } = await readAuthoredBundle(directory, members);
	const all = [...files.values()];
	const selections: ReadonlySet<string>[] = [];
	if (input.skill !== undefined) {
		const member = findSkill(input.bundle, input.skill, members);
		const own = all.filter((file) => file.skill === member.name).map((file) => file.path);
		selections.push(reach(own, "includes"));
	}
	if (input.includes !== undefined) selections.push(fromFile(input.includes, "includes"));
	if (input.usedBy !== undefined) selections.push(fromFile(input.usedBy, "includedBy"));

	const matches = all.filter(
		(file) =>
			(!input.omitted || file.omit) &&
			selections.every((selection) => selection.has(file.path)),
	);
	const page = matches.slice(offset, offset + limit);
	const next = offset + page.length;
	return { files: page, total: matches.length, nextOffset: next < matches.length ? next : null };

	function fromFile(path: string, edge: "includes" | "includedBy") {
		const file = files.get(path);
		if (!file)
			throw responseError(
				"FILE_NOT_FOUND",
				`No authored file '${path}' in ${input.bundle}. Use the exact bundle-relative path from files.`,
				{ input: path },
			);
		return reach(file[edge], edge);
	}

	function reach(roots: string[], edge: "includes" | "includedBy") {
		const seen = new Set(roots);
		for (const path of seen) for (const next of files.get(path)![edge]) seen.add(next);
		return seen;
	}
}

/** Write native skills in installed layout, without composing imports or replaying patches. */
export async function render(input: {
	workspace: string;
	bundle: string;
	skills: string[];
	output?: string;
}) {
	const native = await nativeBundle(input.workspace, input.bundle);
	const selected = input.skills.length
		? [...new Set(input.skills)].map((name) => findSkill(input.bundle, name, native.members))
		: native.members;
	const directory = await renderDestination(
		native,
		input.output ?? join(native.paths.render, input.bundle),
	);
	const entry = await statOptional(directory);
	if (entry && !entry.isDirectory())
		throw responseError("DESTINATION_INVALID", `Expected an output directory: ${directory}.`, {
			input: directory,
		});
	if (input.output !== undefined && entry && (await readdir(directory)).length)
		throw responseError("DESTINATION_EXISTS", `Output directory is not empty: ${directory}.`, {
			input: directory,
		});

	const staging = await mkdtemp(join(tmpdir(), "skillbox-render-"));
	try {
		const authored = join(staging, "authored");
		const preview = join(staging, "preview");
		await mkdir(authored);
		await mkdir(preview);
		for (const member of native.members)
			await cp(join(native.directory, member.directory), join(authored, member.directory), {
				recursive: true,
				preserveTimestamps: true,
			});
		await renderNativeSkills(native.directory, native.members, authored);

		const skills = [];
		for (const { name, directory: sourceDirectory } of selected) {
			const installed = join(preview, name);
			await rename(join(authored, sourceDirectory), installed);
			await applyInvocationPolicy(installed);
			await expandLinks({
				skill: name,
				staged: installed,
				final: join(directory, name),
				mode: native.config?.linkMode ?? "relative",
			});
			skills.push({
				name,
				directory: join(directory, name),
				files: await regularTree(installed),
			});
		}
		if (input.output === undefined) await rm(directory, { recursive: true, force: true });
		await mkdir(directory, { recursive: true });
		for (const { name, directory: destination } of skills)
			await cp(join(preview, name), destination, {
				recursive: true,
				preserveTimestamps: true,
				force: false,
				errorOnExist: true,
			});
		return { bundle: input.bundle, directory, skills };
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function renderDestination(
	{ root, paths }: Pick<WorkspaceContext, "root" | "paths">,
	output: string,
) {
	const directory = resolve(root, output);
	const tracking = trackingDirectories.map((name) => join(root, name));
	const installations = [join(root, ".agents/skills"), join(root, ".claude/skills")];
	const renderRoot = join(root, paths.render);
	const within = (path: string, parent: string) =>
		path === parent || path.startsWith(parent + sep);
	const check = async (path: string) => {
		if (
			(tracking.some((base) => within(path, base)) && !path.startsWith(renderRoot + sep)) ||
			installations.some((base) => within(path, base))
		)
			throw responseError(
				"DESTINATION_INVALID",
				`Use ${paths.render}/<directory>/ or a location outside the tracking and installed skill directories.`,
				{ input: output },
			);
		if (path.startsWith(renderRoot + sep))
			await regularPath(root, relative(root, path).split(sep).join("/"));
	};
	try {
		await check(directory);
		let ancestor = directory;
		const missing: string[] = [];
		while (!(await statOptional(ancestor))) {
			missing.unshift(basename(ancestor));
			ancestor = dirname(ancestor);
		}
		const destination = join(await realpath(ancestor), ...missing);
		if (destination !== directory) await check(destination);
		return destination;
	} catch (cause) {
		if (isMatching({ code: "ENOTDIR" }, cause))
			throw responseError(
				"DESTINATION_INVALID",
				`Expected an output directory: ${directory}.`,
				{
					input: output,
				},
				cause,
			);
		throw cause;
	}
}

function findSkill(bundle: string, skill: string, members: Member[]) {
	const member = members.find((candidate) => candidate.name === skill);
	if (!member)
		throw responseError(
			"SKILL_NOT_FOUND",
			`Unknown native skill '${skill}' in '${bundle}'. Run skillbox files ${bundle} to see the authored skills.`,
			{ skill, input: bundle },
		);
	return member;
}
