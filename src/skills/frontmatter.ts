import matter from "gray-matter";
import { parse } from "yaml";

export function parseFrontmatter(text: string) {
	// gray-matter splits at "\n---", leaving the last CR of a CRLF header in the YAML.
	return matter(text, {
		engines: { yaml: (source) => parse(source.replace(/\r$/, "")), javascript: parse },
	});
}
