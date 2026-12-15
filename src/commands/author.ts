import { z } from "zod";
import { responseError } from "../response.ts";
import { nativeBundle } from "../workspace/bundles.ts";
import type { Member } from "../workspace/lock.ts";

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
	const { members, files } = await nativeBundle(input.workspace, input.bundle);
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

/** Preview one skill's assembled SKILL.md without touching the workspace. */
export async function render(input: { workspace: string; bundle: string; skill: string }) {
	const { members, render } = await nativeBundle(input.workspace, input.bundle);
	const member = findSkill(input.bundle, input.skill, members);
	return {
		bundle: input.bundle,
		skill: input.skill,
		content: render(`${member.directory}/SKILL.md`),
	};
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
