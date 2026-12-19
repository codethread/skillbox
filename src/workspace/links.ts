import { readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { ResponseError, type ResponseErrorItem } from "../response.ts";
import { markdown, nextFence, splitFrontmatter } from "./authoring.ts";
import { regularTree } from "./patches.ts";

export type LinkMode = "relative" | "absolute";

interface Directive {
	/** Offset of `{{link` in the Markdown text. */
	start: number;
	end: number;
	/** The authored path, or undefined when the directive is malformed. */
	name: string | undefined;
}

/**
 * Replace `{{link ./path}}` with a filesystem path in every Markdown file of one installed native skill.
 * `staged` is where the files are now and `final` where they will be published, so absolute paths
 * name the real destination. Returns whether any file changed. Writes nothing if any target is invalid.
 */
export async function expandLinks(input: {
	skill: string;
	staged: string;
	final: string;
	mode: LinkMode;
}): Promise<boolean> {
	const { skill, staged, final, mode } = input;
	const files = await regularTree(staged);
	const known = new Set(files);
	const directories = new Set(files.flatMap((path) => ancestors(path)));
	const errors: ResponseErrorItem[] = [];
	const rewrites: { path: string; text: string }[] = [];

	for (const path of files.filter((file) => markdown.test(file))) {
		const text = await readFile(join(staged, path), "utf8");
		if (!text.includes("{{link")) continue;
		const directives = findDirectives(text);
		if (!directives.length) continue;
		let output = "";
		let cursor = 0;
		for (const directive of directives) {
			const location = `${path}:${text.slice(0, directive.start).split("\n").length}`;
			const problem = (code: string, message: string) => {
				const target = directive.name ?? "";
				errors.push({
					code,
					message: `${location}: ${message}`,
					skill,
					input: location,
					target,
				});
			};
			const name = directive.name;
			if (!name) {
				problem("LINK_DIRECTIVE_MALFORMED", "expected {{link ./path}}.");
				continue;
			}
			if (posix.isAbsolute(name) || /[\\\0]|^[A-Za-z]:/.test(name)) {
				problem(
					"LINK_PATH_UNSAFE",
					`expected a relative path inside this skill, got ${name}.`,
				);
				continue;
			}
			const target = posix.join(posix.dirname(path), name);
			if (target === ".." || target.startsWith("../")) {
				problem("LINK_PATH_UNSAFE", `${name} leaves the skill directory.`);
			} else if (known.has(target)) {
				const rendered =
					mode === "absolute"
						? join(final, ...target.split("/"))
						: relativePath(path, target, name);
				output +=
					text.slice(cursor, directive.start) + destination(text, directive, rendered);
				cursor = directive.end;
			} else if (target === "." || directories.has(target.replace(/\/$/, ""))) {
				problem("LINK_TARGET_NOT_FILE", `${name} is a directory, not a file.`);
			} else
				problem("LINK_TARGET_NOT_FOUND", `${name} does not exist in the installed skill.`);
		}
		output += text.slice(cursor);
		rewrites.push({ path, text: output });
	}
	if (errors.length) throw new ResponseError(errors);
	for (const { path, text } of rewrites) await writeFile(join(staged, path), text);
	return rewrites.length > 0;
}

// -----------------------------------------------------------------------------

function ancestors(path: string): string[] {
	const parts = path.split("/").slice(0, -1);
	return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** A path from the containing file, keeping an authored leading `./`. */
function relativePath(file: string, target: string, authored: string): string {
	const path = posix.relative(posix.dirname(file), target);
	return authored.startsWith("./") && !path.startsWith("../") ? `./${path}` : path;
}

/** Link destinations containing spaces or brackets need angle brackets; bare paths never do. */
function destination(text: string, { start, end }: Directive, path: string): string {
	const before = text.slice(0, start);
	const after = text.slice(end);
	const bracketed = before.endsWith("<") && after.startsWith(">");
	const link = before.endsWith("](") && /^(?:\)|[ \t]+["'(])/.test(after);
	if (bracketed || (link && /[\s()<>]/.test(path))) return bracketed ? path : `<${path}>`;
	return path;
}

function findDirectives(text: string): Directive[] {
	const literal = maskLiteral(text);
	const found: Directive[] = [];
	for (const match of literal.matchAll(/\{\{link(?![\w-])([^{}\r\n]*)(\}\})?/g)) {
		const name = match[1].trim();
		found.push({
			start: match.index,
			end: match.index + match[0].length,
			name: match[2] && /^[ \t]/.test(match[1]) ? name : undefined,
		});
	}
	return found;
}

/** Blank the frontmatter, fenced blocks and inline code, keeping offsets and line breaks. */
function maskLiteral(text: string): string {
	const blank = (value: string) => value.replace(/[^\r\n]/g, " ");
	const header = splitFrontmatter(text).header.length;
	let fence: string | undefined;
	const lines = text
		.slice(header)
		.split(/(?<=\n)/)
		.map((line) => {
			const open = fence;
			fence = nextFence(fence, line);
			return open || fence ? blank(line) : line;
		});
	// Code spans cannot cross a blank line.
	const body = lines
		.join("")
		.split(/(\r?\n[ \t]*\r?\n)/)
		.map((part) => part.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, blank))
		.join("");
	return blank(text.slice(0, header)) + body;
}
