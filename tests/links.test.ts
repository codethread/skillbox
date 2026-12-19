import { afterEach, expect, test } from "bun:test";
import { cp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import {
	commit,
	failure,
	fixture,
	json,
	put,
	repository,
	run,
	skill,
	snapshot,
	success,
} from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const hidden = "---\nskillbox:\n  omit: true\n---\n";
const config = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({ sources: [], install: ["team"], ...extra });
const read = (...path: string[]) => readFile(join(...path), "utf8");

/** A native bundle "team": a skill linking to siblings, nested files, spaces and an included fragment. */
async function author(root: string, tracking = ".skillbox") {
	const team = join(root, tracking, "team");
	await put(
		team,
		"lead/SKILL.md",
		skill(
			"lead",
			[
				"Read {{link ./guide.md}} then [the guide]({{link ./guide.md}}).",
				"Nested: [x]({{link references/deep/note.md}}) and {{link ./my notes.md}}.",
				'Spaced: [n]({{link ./my notes.md}}) and [t]({{link ./my notes.md}} "Title").',
				"{{include ../shared/frag.md}}",
			].join("\n"),
		),
	);
	await put(team, "lead/guide.md", "# Guide\nBack: {{link ./SKILL.md}}\n");
	await put(team, "lead/my notes.md", "notes\n");
	await put(team, "shared/frag.md", hidden + "Fragment links {{link ./guide.md}}.\n");
	await put(
		team,
		"lead/references/deep/note.md",
		"Up: [skill]({{link ../../SKILL.md}}), sibling {{link ./other.markdown}}, script {{link ../../run.sh}}\n",
	);
	await put(team, "lead/references/deep/other.markdown", "{{link ../../guide.md}}\n");
	await put(team, "lead/run.sh", "#!/bin/sh\n");
	return team;
}

test("render resolves nested links relative to their installed file and preserves code examples", async () => {
	const f = await fixture();
	roots.push(f.root);
	const team = await author(f.client);
	const literal = [
		"---",
		'title: "{{link ./guide.md}}"',
		"---",
		"Inline `{{link ./guide.md}}` and ``{{link ./nope.md}}`` stay literal.",
		"```md",
		"{{link ./nope.md}}",
		"```",
		"[ordinary](guide.md) and {{ link ./guide.md }} stay too.",
		"",
		"    {{link ./indented.md}}",
		"",
		"> ~~~md",
		"> {{link ./quoted.md}}",
		"> ~~~",
		"",
		"- Nested example",
		"",
		"    ~~~",
		"    {{link ./list.md}}",
		"    ~~~",
		"",
		"```literal {{link ./span.md}}```",
		"",
	].join("\n");
	await put(team, "lead/literal.md", literal + "Follow {{link ./guide.md}}\n");
	const before = await snapshot(join(f.client, ".skillbox"));
	const result = success(await run(f.client, f.cache, "render", "team"));
	const out = join(f.client, ".skillbox/.render/team/lead");
	expect(result.directory).toBe(join(f.client, ".skillbox/.render/team"));
	expect(await read(out, "SKILL.md")).toBe(
		skill(
			"lead",
			[
				"Read ./guide.md then [the guide](./guide.md).",
				"Nested: [x](references/deep/note.md) and ./my notes.md.",
				'Spaced: [n](<./my notes.md>) and [t](<./my notes.md> "Title").',
				"Fragment links ./guide.md.",
			].join("\n"),
		),
	);
	expect(await read(out, "guide.md")).toBe("# Guide\nBack: ./SKILL.md\n");
	expect(await read(out, "references/deep/note.md")).toBe(
		"Up: [skill](../../SKILL.md), sibling ./other.markdown, script ../../run.sh\n",
	);
	expect(await read(out, "references/deep/other.markdown")).toBe("../../guide.md\n");
	expect(await read(out, "literal.md")).toBe(literal + "Follow ./guide.md\n");
	// The authored source is untouched.
	const after = await snapshot(join(f.client, ".skillbox"));
	delete (after as Record<string, unknown>)[".render"];
	expect(after).toEqual(before);
});

test("render uses the shared config's absolute mode with the preview's real paths", async () => {
	const f = await fixture();
	roots.push(f.root);
	await author(f.client);
	await put(f.client, ".skillbox/config.json", config({ linkMode: "absolute" }));
	const output = join(f.root, "elsewhere");
	success(await run(f.client, f.cache, "render", "team", "--output", output));
	const guide = join(output, "lead/guide.md");
	const skillText = await read(output, "lead/SKILL.md");
	expect(skillText).toContain(`Read ${guide} then [the guide](${guide}).`);
	expect(skillText).toContain(`[n](<${join(output, "lead/my notes.md")}>)`);
	expect(skillText).toContain(`Fragment links ${guide}.`);
	expect(await read(output, "lead/references/deep/note.md")).toContain(
		`[skill](${join(output, "lead/SKILL.md")})`,
	);
	// Default destinations preview their own paths, never staging.
	success(await run(f.client, f.cache, "render", "team", "lead"));
	expect(await read(f.client, ".skillbox/.render/team/lead/SKILL.md")).toContain(
		`Read ${join(f.client, ".skillbox/.render/team/lead/guide.md")} then`,
	);
});

test("bad link targets fail with their location before anything is published", async () => {
	const f = await fixture();
	roots.push(f.root);
	const team = await author(f.client);
	await put(f.client, ".skillbox/config.json", config());
	success(await run(f.client, f.cache, "render", "team"));
	success(await run(f.client, f.cache, "sync"));
	const published = async () => ({
		skills: await snapshot(join(f.client, ".agents")),
		preview: await snapshot(join(f.client, ".skillbox/.render")),
		lock: await read(f.client, ".skillbox/lock.json"),
		receipt: await read(f.client, ".skillbox/.local/install-state.json"),
	});
	const before = await published();
	await put(team, "lead/draft.md", hidden + "omitted");
	await put(team, "lead/folder/inner.md", "x");
	await put(team, "outside.md", "outside the skill");
	const cases: [string, string][] = [
		["./absent.md", "LINK_TARGET_NOT_FOUND"],
		["./draft.md", "LINK_TARGET_NOT_FOUND"],
		["./Guide.md", "LINK_TARGET_NOT_FOUND"],
		["./folder", "LINK_TARGET_NOT_FILE"],
		["./folder/", "LINK_TARGET_NOT_FILE"],
		["../outside.md", "LINK_PATH_UNSAFE"],
		["/etc/hosts", "LINK_PATH_UNSAFE"],
		["C:/x.md", "LINK_PATH_UNSAFE"],
		[".\\guide.md", "LINK_PATH_UNSAFE"],
		["", "LINK_DIRECTIVE_MALFORMED"],
	];
	for (const [target, code] of cases) {
		await put(team, "lead/bad.md", `One\n\nTwo {{link ${target}}}\n`);
		for (const command of [["render", "team"], ["sync"]]) {
			const result = await run(f.client, f.cache, ...command);
			failure(result, code);
			expect(result.response.errors.find((item) => item.code === code)).toMatchObject({
				skill: "lead",
				input: "bad.md:3",
				target,
			});
		}
	}
	for (const text of ["{{link ./guide.md", "{{link {{link ./guide.md}}}}"]) {
		await put(team, "lead/bad.md", text);
		for (const command of [["render", "team"], ["sync"]])
			failure(await run(f.client, f.cache, ...command), "LINK_DIRECTIVE_MALFORMED");
	}
	expect(await published()).toEqual(before);
	// Every bad directive is reported, not just the first.
	await put(team, "lead/bad.md", "{{link ./x.md}}\n{{link ./y.md}}\n");
	const many = await run(f.client, f.cache, "sync");
	expect(many.response.errors.map((item) => (item as { input?: string }).input)).toEqual([
		"bad.md:1",
		"bad.md:2",
	]);
});

test("raw skill imports and ordinary files keep their directives byte for byte", async () => {
	const f = await fixture();
	roots.push(f.root);
	const raw = join(f.root, "raw");
	const text = skill("example", "{{link ./missing.md}} and {{link ./note.md}}");
	await put(raw, "skills/example/SKILL.md", text);
	await put(raw, "skills/example/note.md", "{{link ./missing.md}}\n");
	await put(raw, "skills/example/data.txt", "{{link ./note.md}}\n");
	success(await run(f.client, f.cache, "add", "skills", raw, "team", "--path", "skills"));
	const installed = join(f.client, ".agents/skills/example");
	expect(await read(installed, "SKILL.md")).toBe(text);
	expect(await read(installed, "note.md")).toBe("{{link ./missing.md}}\n");
	await author(f.client);
	await put(f.client, ".skillbox/config.json", config());
	// Native text files other than Markdown are not rewritten.
	await put(f.client, ".skillbox/team/lead/data.txt", "{{link ./guide.md}}\n");
	success(await run(f.client, f.cache, "sync"));
	expect(await read(f.client, ".agents/skills/lead/data.txt")).toBe("{{link ./guide.md}}\n");
});

test("sync defaults to relative paths and honours consumer mode changes", async () => {
	const f = await fixture();
	roots.push(f.root);
	await author(f.client);
	await put(f.client, ".skillbox/config.json", config());
	const installed = join(f.client, ".agents/skills/lead");
	success(await run(f.client, f.cache, "sync"));
	expect(await read(installed, "SKILL.md")).toContain(
		"Read ./guide.md then [the guide](./guide.md).",
	);
	const lock = await json(join(f.client, ".skillbox/lock.json"));
	expect(JSON.stringify(lock)).not.toContain(f.client);
	expect(success(await run(f.client, f.cache, "sync")).status).toBe("unchanged");
	expect(success(await run(f.client, f.cache, "sync", "--frozen")).status).toBe("unchanged");

	await put(f.client, ".skillbox/config.json", config({ linkMode: "absolute" }));
	const absolute = success(await run(f.client, f.cache, "sync"));
	expect(absolute).toMatchObject({ status: "synced", installed: 1 });
	expect(await read(installed, "SKILL.md")).toContain(
		`Read ${join(installed, "guide.md")} then [the guide](${join(installed, "guide.md")}).`,
	);
	expect(await read(installed, "SKILL.md")).toContain(`[n](<${join(installed, "my notes.md")}>)`);
	expect(await json(join(f.client, ".skillbox/lock.json"))).toEqual(lock);
	expect(success(await run(f.client, f.cache, "sync")).status).toBe("unchanged");
	// .claude/skills still reaches the real installed files.
	expect(await read(f.client, ".claude/skills/lead/guide.md")).toContain(
		`Back: ${join(installed, "SKILL.md")}`,
	);

	await put(f.client, ".skillbox/config.json", config());
	expect(success(await run(f.client, f.cache, "sync"))).toMatchObject({ installed: 1 });
	expect(await read(installed, "guide.md")).toContain("Back: ./SKILL.md");
});

test("a consumer's mode wins over the producer's across pinned imports, and add keeps it", async () => {
	const f = await fixture();
	roots.push(f.root);
	const producer = join(f.root, "producer");
	const url = await repository(producer);
	await author(producer, "skillbox");
	await put(producer, "skillbox/config.json", config({ linkMode: "absolute" }));
	await commit(producer);

	success(await run(f.client, f.cache, "add", "skillbox", url, "work", "--bundle", "team"));
	const installed = join(f.client, ".agents/skills/lead");
	expect(await read(installed, "guide.md")).toContain("Back: ./SKILL.md");
	const lock = await json(join(f.client, ".skillbox/lock.json"));

	// The producer's config says absolute, yet the consumer's installed text is relative until it chooses.
	const path = join(f.client, ".skillbox/config.json");
	const consumer = await json(path);
	await put(
		f.client,
		".skillbox/config.json",
		JSON.stringify({ ...consumer, linkMode: "absolute" }),
	);
	success(await run(f.client, f.cache, "sync"));
	expect(await read(installed, "guide.md")).toContain(`Back: ${join(installed, "SKILL.md")}`);
	expect(await json(join(f.client, ".skillbox/lock.json"))).toEqual(lock);

	// Adding another contribution rewrites config.json without losing the choice.
	const other = join(f.root, "other");
	await put(other, "skills/extra/SKILL.md", skill("extra"));
	success(await run(f.client, f.cache, "add", "skills", other, "more", "--path", "skills"));
	expect((await json(path)).linkMode).toBe("absolute");
	expect(await read(installed, "guide.md")).toContain(`Back: ${join(installed, "SKILL.md")}`);

	await put(
		f.client,
		".skillbox/config.json",
		JSON.stringify({ ...consumer, linkMode: "sideways" }),
	);
	failure(await run(f.client, f.cache, "sync"), "CONFIG_INVALID");
});

test("frozen replay is portable across roots and a moved consumer re-syncs", async () => {
	const f = await fixture();
	roots.push(f.root);
	const producer = join(f.root, "producer");
	const url = await repository(producer);
	await author(producer, "skillbox");
	await commit(producer);
	success(await run(f.client, f.cache, "add", "skillbox", url, "work", "--bundle", "team"));
	const settings = await json(join(f.client, ".skillbox/config.json"));
	await put(
		f.client,
		".skillbox/config.json",
		JSON.stringify({ ...settings, linkMode: "absolute" }),
	);
	success(await run(f.client, f.cache, "sync"));

	const second = join(f.root, "second");
	await put(second, ".skillbox/config.json", await read(f.client, ".skillbox/config.json"));
	await put(second, ".skillbox/lock.json", await read(f.client, ".skillbox/lock.json"));
	const replay = success(await run(second, f.cache, "sync", "--frozen"));
	expect(replay).toMatchObject({ status: "synced", installed: 1 });
	const replayed = join(second, ".agents/skills/lead");
	expect(await read(replayed, "SKILL.md")).toContain(`Read ${join(replayed, "guide.md")} then`);
	expect(await read(second, ".skillbox/lock.json")).toBe(
		await read(f.client, ".skillbox/lock.json"),
	);
	expect(success(await run(second, f.cache, "sync", "--frozen")).status).toBe("unchanged");

	const moved = join(f.root, "moved");
	await rename(second, moved);
	expect(success(await run(moved, f.cache, "sync", "--frozen"))).toMatchObject({
		status: "synced",
		installed: 1,
	});
	const movedSkill = join(moved, ".agents/skills/lead");
	expect(await read(movedSkill, "SKILL.md")).toContain(
		`Read ${join(movedSkill, "guide.md")} then`,
	);
	expect(await read(movedSkill, "SKILL.md")).not.toContain(second);
});

test("installed edits are protected, and a lost receipt recovers only identical bytes", async () => {
	const f = await fixture();
	roots.push(f.root);
	await author(f.client);
	await put(f.client, ".skillbox/config.json", config({ linkMode: "absolute" }));
	success(await run(f.client, f.cache, "sync"));
	const installed = join(f.client, ".agents/skills/lead");
	const receipt = join(f.client, ".skillbox/.local/install-state.json");
	const text = await read(installed, "SKILL.md");

	// A real receipt rejects bytes it never wrote, even ones the next sync would stage itself.
	await put(f.client, ".skillbox/config.json", config());
	const relative = join(f.root, "relative");
	success(await run(f.client, f.cache, "render", "team", "--output", relative));
	await cp(join(relative, "lead"), installed, { recursive: true, force: true });
	failure(await run(f.client, f.cache, "sync"), "MANAGED_SKILL_MODIFIED");
	// A lost receipt cannot vouch for the bytes, but exactly the staged ones are provably unedited.
	await rm(receipt);
	expect(success(await run(f.client, f.cache, "sync")).status).toBe("synced");
	await put(f.client, ".skillbox/config.json", config({ linkMode: "absolute" }));
	success(await run(f.client, f.cache, "sync"));
	expect(await read(installed, "SKILL.md")).toBe(text);

	// Expanded bytes are not an edit.
	expect(success(await run(f.client, f.cache, "sync")).status).toBe("unchanged");

	await put(installed, "guide.md", "mine\n");
	failure(await run(f.client, f.cache, "sync"), "MANAGED_SKILL_MODIFIED");
	expect(await read(installed, "guide.md")).toBe("mine\n");
	await rm(receipt);
	failure(await run(f.client, f.cache, "sync"), "MANAGED_SKILL_MODIFIED");
	expect(await read(installed, "guide.md")).toBe("mine\n");

	// Restoring the exact staged bytes lets a lost receipt recover.
	await put(
		installed,
		"guide.md",
		(await read(f.client, ".skillbox/team/lead/guide.md")).replace(
			"{{link ./SKILL.md}}",
			join(installed, "SKILL.md"),
		),
	);
	expect(success(await run(f.client, f.cache, "sync")).status).toBe("synced");
	expect(await read(installed, "SKILL.md")).toBe(text);
	expect(success(await run(f.client, f.cache, "sync")).status).toBe("unchanged");

	await rm(receipt);
	await put(installed, "run.sh", "#!/bin/sh\necho edited\n");
	failure(await run(f.client, f.cache, "sync"), "MANAGED_SKILL_MODIFIED");
});

test("patches apply to portable text before links are written", async () => {
	const f = await fixture();
	roots.push(f.root);
	const producer = join(f.root, "producer");
	const url = await repository(producer);
	await author(producer, "skillbox");
	await commit(producer);
	success(await run(f.client, f.cache, "add", "skillbox", url, "work", "--bundle", "team"));
	const prepared = success(await run(f.client, f.cache, "patch", "prepare", "work"));
	const edited = join(prepared.editable, "skills/lead/guide.md");
	expect(await read(edited)).toBe("# Guide\nBack: {{link ./SKILL.md}}\n");
	await put(edited, "", "# Guide\nConsumer: {{link ./SKILL.md}} and {{link ./run.sh}}\n");
	// A mode change does not invalidate a patch prepared against the portable source.
	const settings = await json(join(f.client, ".skillbox/config.json"));
	await put(
		f.client,
		".skillbox/config.json",
		JSON.stringify({ ...settings, linkMode: "absolute" }),
	);
	success(await run(f.client, f.cache, "patch", "capture", "work", "--from", prepared.workspace));
	const manifestPath = join(f.client, ".skillbox/patches/work/lead/patch.toml");
	const manifest = parse(await read(manifestPath)) as {
		files: Record<string, { intent: string }>;
	};
	for (const value of Object.values(manifest.files)) value.intent = "Consumer wording.";
	await put(manifestPath, "", stringify(manifest));
	success(await run(f.client, f.cache, "sync"));
	const installed = join(f.client, ".agents/skills/lead");
	expect(await read(installed, "guide.md")).toBe(
		`# Guide\nConsumer: ${join(installed, "SKILL.md")} and ${join(installed, "run.sh")}\n`,
	);
	await put(f.client, ".skillbox/config.json", JSON.stringify(settings));
	success(await run(f.client, f.cache, "sync", "--frozen"));
	expect(await read(installed, "guide.md")).toBe("# Guide\nConsumer: ./SKILL.md and ./run.sh\n");
	expect(success(await run(f.client, f.cache, "sync", "--frozen")).status).toBe("unchanged");
});
