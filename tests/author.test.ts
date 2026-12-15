import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { failure, fixture, put, run, skill, snapshot, success } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/**
 * Producer bundle "team", with no config or lock anywhere:
 *   alpha/SKILL.md  -> alpha/intro.md, shared/tone.md
 *   alpha/intro.md  -> shared/base.md
 *   shared/tone.md  -> shared/base.md   (base is reached twice from alpha)
 *   beta/SKILL.md   -> shared/tone.md
 *   shared/draft.md    omitted, unused
 */
async function author() {
	const f = await fixture();
	roots.push(f.root);
	const writeSource = (path: string, content: string) =>
		put(f.client, `skillbox/team/${path}`, content);
	await writeSource(
		"alpha/SKILL.md",
		skill(
			"alpha",
			"Alpha start.\n\n{{include ./intro.md}}\n\n{{include ../shared/tone.md}}\n\nAlpha end.",
		),
	);
	await writeSource(
		"alpha/intro.md",
		"---\ntitle: stripped\n---\nIntro text.\n\n{{include ../shared/base.md}}\n",
	);
	await writeSource("shared/tone.md", "Tone text.\n\n{{include ./base.md}}\n");
	await writeSource("shared/base.md", "Base text.\n");
	await writeSource(
		"beta/SKILL.md",
		skill("beta", "Beta only.\n\n{{include ../shared/tone.md}}"),
	);
	await writeSource("shared/draft.md", "---\nskillbox:\n  omit: true\n---\nDraft notes.\n");
	return f;
}
const paths = (data: Record<string, any>) => data.files.map((file: { path: string }) => file.path);

test("files lists the whole authored graph deterministically with no config or lock", async () => {
	const f = await author();
	const data = success(await run(f.client, f.cache, "files", "team"));
	expect(data.total).toBe(6);
	expect(data.nextOffset).toBeNull();
	expect(data.files).toEqual([
		{
			path: "alpha/SKILL.md",
			skill: "alpha",
			omit: false,
			includes: ["alpha/intro.md", "shared/tone.md"],
			includedBy: [],
		},
		{
			path: "alpha/intro.md",
			skill: "alpha",
			omit: false,
			includes: ["shared/base.md"],
			includedBy: ["alpha/SKILL.md"],
		},
		{
			path: "beta/SKILL.md",
			skill: "beta",
			omit: false,
			includes: ["shared/tone.md"],
			includedBy: [],
		},
		{
			path: "shared/base.md",
			skill: null,
			omit: false,
			includes: [],
			includedBy: ["alpha/intro.md", "shared/tone.md"],
		},
		{ path: "shared/draft.md", skill: null, omit: true, includes: [], includedBy: [] },
		{
			path: "shared/tone.md",
			skill: null,
			omit: false,
			includes: ["shared/base.md"],
			includedBy: ["alpha/SKILL.md", "beta/SKILL.md"],
		},
	]);
});

test("files pages with limit and offset, and filters to omitted files", async () => {
	const f = await author();
	const first = success(await run(f.client, f.cache, "files", "team", "--limit", "2"));
	expect(paths(first)).toEqual(["alpha/SKILL.md", "alpha/intro.md"]);
	expect(first.nextOffset).toBe(2);
	const rest = success(
		await run(
			f.client,
			f.cache,
			"files",
			"team",
			"--limit",
			"10",
			"--offset",
			String(first.nextOffset),
		),
	);
	expect(paths(rest)).toEqual([
		"beta/SKILL.md",
		"shared/base.md",
		"shared/draft.md",
		"shared/tone.md",
	]);
	expect(rest.nextOffset).toBeNull();

	const omitted = success(await run(f.client, f.cache, "files", "team", "--omitted"));
	expect(paths(omitted)).toEqual(["shared/draft.md"]);
	expect(omitted.total).toBe(1);

	failure(await run(f.client, f.cache, "files", "team", "--limit", "101"), "INVALID_INPUT");
});

test("files --skill selects a skill's own files plus dependencies, shared ones once", async () => {
	const f = await author();
	const alpha = success(await run(f.client, f.cache, "files", "team", "--skill", "alpha"));
	expect(paths(alpha)).toEqual([
		"alpha/SKILL.md",
		"alpha/intro.md",
		"shared/base.md",
		"shared/tone.md",
	]);
	const beta = success(await run(f.client, f.cache, "files", "team", "--skill", "beta"));
	expect(paths(beta)).toEqual(["beta/SKILL.md", "shared/base.md", "shared/tone.md"]);
});

test("files --includes and --used-by walk the graph transitively, once each, excluding the query root", async () => {
	const f = await author();
	const dependencies = success(
		await run(f.client, f.cache, "files", "team", "--includes", "alpha/SKILL.md"),
	);
	expect(paths(dependencies)).toEqual(["alpha/intro.md", "shared/base.md", "shared/tone.md"]);
	expect(dependencies.total).toBe(3);

	const users = success(
		await run(f.client, f.cache, "files", "team", "--used-by", "shared/base.md"),
	);
	expect(paths(users)).toEqual([
		"alpha/SKILL.md",
		"alpha/intro.md",
		"beta/SKILL.md",
		"shared/tone.md",
	]);
	expect(users.total).toBe(4);

	const leaf = success(
		await run(f.client, f.cache, "files", "team", "--includes", "shared/base.md"),
	);
	expect(leaf.files).toEqual([]);
	expect(leaf.nextOffset).toBeNull();
});

test("files reports unknown skills, paths and bundles as structured errors", async () => {
	const f = await author();
	const skillFailure = await run(f.client, f.cache, "files", "team", "--skill", "gamma");
	failure(skillFailure, "SKILL_NOT_FOUND");
	expect(skillFailure.response.errors[0]?.message).toContain("gamma");
	failure(
		await run(f.client, f.cache, "files", "team", "--used-by", "nope.md"),
		"FILE_NOT_FOUND",
	);
	failure(
		await run(f.client, f.cache, "files", "team", "--includes", "nope.md"),
		"FILE_NOT_FOUND",
	);
	failure(await run(f.client, f.cache, "files", "missing"), "BUNDLE_NOT_FOUND");
});

test("render returns the full assembled SKILL.md without writing anything", async () => {
	const f = await author();
	const before = await snapshot(f.client);
	const data = success(await run(f.client, f.cache, "render", "team", "alpha"));
	expect(data.bundle).toBe("team");
	expect(data.skill).toBe("alpha");
	expect(data.content).toBe(
		skill(
			"alpha",
			"Alpha start.\n\nIntro text.\n\nBase text.\n\nTone text.\n\nBase text.\n\nAlpha end.",
		),
	);
	expect(await snapshot(f.client)).toEqual(before);
});

test("preview selects by name, preserves the entry header and matches sync byte for byte", async () => {
	const f = await author();
	const entry =
		"\uFEFF---\r\nname: renamed\r\ndescription: Alias.\r\n---\r\n{{include ./note.md}}\r\n";
	await put(f.client, "skillbox/team/alias/SKILL.md", entry);
	await put(
		f.client,
		"skillbox/team/alias/note.md",
		"---\r\nskillbox: { omit: true }\r\n---\r\nInserted.\r\n",
	);
	const preview = success(await run(f.client, f.cache, "render", "team", "renamed"));
	expect(preview.content).toBe(entry.replace("{{include ./note.md}}", "Inserted."));
	const selection = success(
		await run(f.client, f.cache, "files", "team", "--skill", "renamed", "--omitted"),
	);
	expect(paths(selection)).toEqual(["alias/note.md"]);
	await put(f.client, "skillbox/config.json", JSON.stringify({ sources: [], install: ["team"] }));
	success(await run(f.client, f.cache, "sync"));
	expect(await Bun.file(f.client + "/.agents/skills/renamed/SKILL.md").bytes()).toEqual(
		new TextEncoder().encode(preview.content),
	);
});

test("files and render diagnose an include cycle with both source locations", async () => {
	const f = await author();
	await put(f.client, "skillbox/team/shared/base.md", "First line\n{{include tone.md}}");
	for (const args of [
		["files", "team"],
		["render", "team", "alpha"],
	]) {
		const result = await run(f.client, f.cache, ...args);
		failure(result, "INCLUDE_CYCLE");
		expect(result.response.errors[0].message).toContain("shared/tone.md:3");
		expect(result.response.errors[0].message).toContain("shared/base.md:2");
	}
});

test("render reports unknown skills and bundles", async () => {
	const f = await author();
	const unknown = await run(f.client, f.cache, "render", "team", "gamma");
	failure(unknown, "SKILL_NOT_FOUND");
	expect(unknown.response.errors[0]?.message).toContain("gamma");
	failure(await run(f.client, f.cache, "render", "missing", "alpha"), "BUNDLE_NOT_FOUND");
});
