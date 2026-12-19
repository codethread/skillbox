import { readFile, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { z } from "zod";
import { responseError } from "../response.ts";
import { parseFrontmatter } from "../skills/frontmatter.ts";
import type { Member } from "./lock.ts";
import { regularTree } from "./patches.ts";

const directives = z.object({
	skillbox: z.strictObject({ omit: z.boolean().default(false) }).optional(),
});
export const markdown = /\.(md|markdown)$/i;

interface AuthoredFile {
	/** Canonical path relative to the producer bundle. */
	path: string;
	/** Frontmatter name of the owning skill, or null outside a skill directory. */
	skill: string | null;
	/** Excluded as a standalone file, still available to the renderer. */
	omit: boolean;
	/** Direct dependencies, in order of first use. */
	includes: string[];
	/** Direct users, in bundle path order. */
	includedBy: string[];
}

interface Include {
	/** Bundle-relative target. */
	target: string;
	/** One-based line in the original Markdown, including frontmatter. */
	line: number;
	/** Preserve the directive line's terminator. */
	ending: string;
}

/** Only files in the producer's verified tree can become include targets. */
export async function readAuthoredBundle(directory: string, members: Member[]) {
	const owners = new Map(members.map(({ directory, name }) => [directory, name]));
	const files = new Map<string, AuthoredFile>();
	const documents = new Map<string, ReturnType<typeof parseMarkdown>>();
	for (const path of await regularTree(directory)) {
		const skill = owners.get(path.split("/", 1)[0]) ?? null;
		const file: AuthoredFile = { path, skill, omit: false, includes: [], includedBy: [] };
		files.set(path, file);
		if (!markdown.test(path)) continue;
		const doc = parseMarkdown(path, await readFile(join(directory, path), "utf8"));
		if (doc.omit && skill && /^[^/]+\/SKILL\.md$/.test(path))
			throw responseError(
				"INVALID_SKILL_DIRECTIVE",
				`Cannot omit the skill entry point ${path}.`,
				{ input: path },
			);
		file.omit = doc.omit;
		file.includes = doc.includes;
		documents.set(path, doc);
	}

	validateIncludes(documents);
	for (const file of files.values())
		for (const target of file.includes) files.get(target)!.includedBy.push(file.path);

	const bodies = new Map<string, string>();
	function body(path: string): string {
		const cached = bodies.get(path);
		if (cached !== undefined) return cached;
		const content = documents
			.get(path)!
			.parts.map((part) =>
				typeof part === "string"
					? part
					: body(part.target).replace(/^(?:[ \t]*\r?\n)+|\r?\n$/g, "") + part.ending,
			)
			.join("");
		bodies.set(path, content);
		return content;
	}
	return { files, render: (path: string) => documents.get(path)!.header + body(path) };
}

/** Transform only the staged native copies, before any imported skills or patches arrive. */
export async function renderNativeSkills(directory: string, members: Member[], staged: string) {
	const { files, render } = await readAuthoredBundle(directory, members);
	for (const file of files.values()) {
		if (!file.skill) continue;
		const path = join(staged, file.path);
		if (file.omit) await rm(path);
		else if (file.includes.length) await writeFile(path, render(file.path));
	}
}

// -----------------------------------------------------------------------------

function validateIncludes(documents: Map<string, ReturnType<typeof parseMarkdown>>) {
	const checked = new Set<string>();
	const active = new Map<string, number>();
	const chain: string[] = [];
	function visit(path: string) {
		if (checked.has(path)) return;
		active.set(path, chain.length);
		for (const part of documents.get(path)!.parts) {
			if (typeof part === "string") continue;
			const { target, line } = part;
			const location = `${path}:${line}`;
			if (!documents.has(target))
				throw responseError(
					"INCLUDE_NOT_FOUND",
					`${location}: missing include ${target}.`,
					{ input: location, target },
				);
			chain.push(location);
			const cycle = active.get(target);
			if (cycle !== undefined)
				throw responseError(
					"INCLUDE_CYCLE",
					`Include cycle: ${[...chain.slice(cycle), target].join(" -> ")}`,
					{ input: location, target },
				);
			visit(target);
			chain.pop();
		}
		active.delete(path);
		checked.add(path);
	}
	for (const path of documents.keys()) visit(path);
}

/** The fence still open after this line, if any; fenced lines are literal text. */
export function nextFence(fence: string | undefined, line: string): string | undefined {
	const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
	if (!marker) return fence;
	if (!fence) return marker[1];
	return marker[1].startsWith(fence) && !marker[2].trim() ? undefined : fence;
}

/** Split leading YAML frontmatter from the body; `header` is empty when there is none. */
export function splitFrontmatter(text: string): { header: string; data: unknown } {
	// A horizontal rule without a closing delimiter is ordinary Markdown.
	if (!/^\uFEFF?---[ \t]*\r?\n/.test(text) || !/\n---[ \t]*(?:\r?\n|$)/.test(text))
		return { header: "", data: {} };
	const { data, content } = parseFrontmatter(text);
	return { header: text.slice(0, text.length - content.length), data };
}

function parseMarkdown(path: string, text: string) {
	let header = "";
	let omit = false;
	try {
		const split = splitFrontmatter(text);
		header = split.header;
		omit = directives.parse(split.data).skillbox?.omit ?? false;
	} catch (cause) {
		throw responseError(
			"INVALID_SKILL_DIRECTIVE",
			`Invalid frontmatter in ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ input: path },
			cause,
		);
	}
	const parts: (string | Include)[] = [];
	const includes = new Set<string>();
	let line = header.split("\n").length;
	let fence: string | undefined;
	for (const raw of text.slice(header.length).split(/(?<=\n)/)) {
		fence = nextFence(fence, raw);
		const directive =
			!fence && /^ {0,3}\{\{include[ \t]+([^{}\r\n]+)\}\}[ \t]*(\r?\n)?$/.exec(raw);
		if (directive) {
			const name = directive[1].trim();
			const target = posix.join(posix.dirname(path), name);
			if (
				!markdown.test(name) ||
				posix.isAbsolute(name) ||
				/[\\\0]|^[A-Za-z]:/.test(name) ||
				target.startsWith("../") ||
				target.split("/").includes(".git")
			)
				throw responseError(
					"INCLUDE_PATH_UNSAFE",
					`${path}:${line}: expected a relative Markdown path inside this bundle, got ${name}.`,
					{ input: `${path}:${line}`, target: name },
				);
			parts.push({ target, line, ending: directive[2] ?? "" });
			includes.add(target);
		} else parts.push(raw);
		line++;
	}
	return { header, omit, parts, includes: [...includes] };
}
