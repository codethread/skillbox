import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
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
async function author(tracking = "skillbox") {
	const f = await fixture();
	roots.push(f.root);
	const writeSource = (path: string, content: string) =>
		put(f.client, `${tracking}/team/${path}`, content);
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

test("render previews a native bundle as sync installs it and replaces its default output", async () => {
	const f = await author(".skillbox");
	const tracking = join(f.client, ".skillbox");
	const entry =
		"\uFEFF---\r\nname: renamed\r\ndescription: Alias.\r\ndisable-model-invocation: true\r\n---\r\n{{include ./note.md}}\r\n";
	await put(tracking, "team/alias/SKILL.md", entry);
	await put(
		tracking,
		"team/alias/note.md",
		"---\r\nskillbox: { omit: true }\r\n---\r\nInserted.\r\n",
	);
	await put(tracking, "team/alias/references/stub.md", "{{include ../note.md}}\n");
	await put(
		tracking,
		"team/alias/agents/openai.yaml",
		"policy: { allow_implicit_invocation: true }\n",
	);
	const executable = "team/alias/bin/tool";
	await put(tracking, executable, new Uint8Array([0, 255, 32, 128]));
	await chmod(join(tracking, executable), 0o751);
	await put(tracking, "config.json", JSON.stringify({ sources: [], install: ["team"] }));
	// A scratch skill-shaped directory is not a published bundle.
	await put(tracking, ".render/scratch/SKILL.md", skill("scratch"));
	const withoutPreview = async () => {
		const workspace = await snapshot(f.client);
		const { ".render": previews, ...rest } = workspace[".skillbox"] as Record<string, unknown>;
		const { team: _preview, ...otherPreviews } = previews as Record<string, unknown>;
		return { ...workspace, ".skillbox": { ...rest, ".render": otherPreviews } };
	};
	const before = await withoutPreview();
	const directory = join(tracking, ".render/team");
	const renamed = {
		name: "renamed",
		directory: join(directory, "renamed"),
		files: ["SKILL.md", "agents/openai.yaml", "bin/tool", "references/stub.md"],
	};
	const alpha = {
		name: "alpha",
		directory: join(directory, "alpha"),
		files: ["SKILL.md", "intro.md"],
	};
	const beta = { name: "beta", directory: join(directory, "beta"), files: ["SKILL.md"] };
	const preview = success(await run(f.client, f.cache, "render", "team"));
	expect(preview).toEqual({ bundle: "team", directory, skills: [renamed, alpha, beta] });
	expect(await withoutPreview()).toEqual(before);
	const rendered = await snapshot(directory);
	expect(await Bun.file(join(directory, "renamed/SKILL.md")).bytes()).toEqual(
		new TextEncoder().encode(entry.replace("{{include ./note.md}}", "Inserted.")),
	);
	expect(await Bun.file(join(directory, "renamed/references/stub.md")).text()).toBe(
		"Inserted.\n",
	);
	expect(await Bun.file(join(directory, "renamed/agents/openai.yaml")).text()).toContain(
		"allow_implicit_invocation: false",
	);
	expect(rendered.renamed).toMatchObject({ bin: { tool: { bytes: "00ff2080", mode: 0o751 } } });

	success(await run(f.client, f.cache, "sync"));
	expect(await snapshot(join(f.client, ".agents/skills"))).toEqual(rendered);
	await rm(join(tracking, executable));
	const updated = await withoutPreview();
	const narrowed = success(await run(f.client, f.cache, "render", "team", "renamed", "beta"));
	expect(narrowed).toEqual({
		bundle: "team",
		directory,
		skills: [
			{ ...renamed, files: ["SKILL.md", "agents/openai.yaml", "references/stub.md"] },
			beta,
		],
	});
	const { bin: _staleBin, ...freshRenamed } = rendered.renamed as Record<string, unknown>;
	expect(await snapshot(directory)).toEqual({
		renamed: { ...freshRenamed, bin: {} },
		beta: rendered.beta,
	});
	expect(await withoutPreview()).toEqual(updated);
});

test("render accepts a missing or empty --output and rejects unsafe or occupied destinations", async () => {
	const f = await fixture();
	roots.push(f.root);
	await put(f.client, ".skillbox/team/alpha/SKILL.md", skill("alpha"));
	const missing = join(f.client, "preview/missing");
	const empty = join(f.client, ".skillbox/.render/custom");
	await mkdir(empty, { recursive: true });
	for (const directory of [missing, empty]) {
		const preview = success(
			await run(f.client, f.cache, "render", "team", "--output", directory),
		);
		expect(preview).toEqual({
			bundle: "team",
			directory,
			skills: [{ name: "alpha", directory: join(directory, "alpha"), files: ["SKILL.md"] }],
		});
		expect(await Bun.file(join(directory, "alpha/SKILL.md")).text()).toBe(skill("alpha"));
	}
	await symlink(join(f.client, ".skillbox/team"), join(f.client, "linked-source"));
	await put(f.client, "ordinary-file", "keep me");
	const before = await snapshot(f.client);
	for (const [output, code] of [
		[missing, "DESTINATION_EXISTS"],
		["ordinary-file", "DESTINATION_INVALID"],
		["ordinary-file/child", "DESTINATION_INVALID"],
		[".skillbox/team/new", "DESTINATION_INVALID"],
		["linked-source/new", "DESTINATION_INVALID"],
		[".agents/skills/new", "DESTINATION_INVALID"],
	] as const) {
		failure(await run(f.client, f.cache, "render", "team", "--output", output), code);
	}
	expect(await snapshot(f.client)).toEqual(before);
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
	const before = await snapshot(f.client);
	const unknown = await run(f.client, f.cache, "render", "team", "alpha", "gamma");
	failure(unknown, "SKILL_NOT_FOUND");
	expect(unknown.response.errors[0]?.message).toContain("gamma");
	failure(await run(f.client, f.cache, "render", "missing", "alpha"), "BUNDLE_NOT_FOUND");
	expect(await snapshot(f.client)).toEqual(before);
});
