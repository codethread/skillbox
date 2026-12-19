import { readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { parser } from "@lezer/markdown";
import { ResponseError, type ResponseErrorItem } from "../response.ts";
import { markdown, splitFrontmatter } from "./authoring.ts";
import type { Config } from "./config.ts";
import { regularTree } from "./patches.ts";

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
	mode: Config["linkMode"];
}): Promise<boolean> {
	const { skill, staged, final, mode = "relative" } = input;
	const files = await regularTree(staged);
	const known = new Set(files);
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
					mode === "absolute" ? join(final, target) : relativePath(path, target, name);
				output +=
					text.slice(cursor, directive.start) + destination(text, directive, rendered);
				cursor = directive.end;
			} else if (
				target === "." ||
				files.some((file) => file.startsWith(posix.join(target, "/")))
			) {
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

/** A path from the containing file, keeping an authored leading `./`. */
function relativePath(file: string, target: string, authored: string): string {
	const path = posix.relative(posix.dirname(file), target);
	return authored.startsWith("./") && !path.startsWith("../") ? `./${path}` : path;
}

/** Keep spaces and parentheses in Markdown destinations without quoting plain paths. */
function destination(text: string, { start, end }: Directive, path: string): string {
	if (!/[\s()<>]/.test(path)) return path;
	const link =
		/\]\([ \t]*$/.test(text.slice(0, start)) && /^[ \t]*(?:\)|["'(])/.test(text.slice(end));
	return link ? `<${path}>` : path;
}

function findDirectives(text: string): Directive[] {
	const { header } = splitFrontmatter(text);
	const body = text.slice(header.length);
	const tree = parser.parse(body);
	// Inspect the surrounding Markdown without reformatting any authored bytes.
	function insideCode(offset: number) {
		const node = tree.cursorAt(offset, 1);
		do {
			if (
				node.name === "InlineCode" ||
				node.name === "FencedCode" ||
				node.name === "CodeBlock"
			)
				return true;
		} while (node.parent());
		return false;
	}

	const found: Directive[] = [];
	for (const match of body.matchAll(/\{\{link(?![\w-])([^{}\r\n]*)(\}\})?/g)) {
		if (insideCode(match.index)) continue;
		const start = header.length + match.index;
		found.push({
			start,
			end: start + match[0].length,
			name: match[2] && /^[ \t]/.test(match[1]) ? match[1].trim() : undefined,
		});
	}
	return found;
}
