import { expect, test } from "bun:test";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	commit,
	failure,
	fixture,
	put,
	repository,
	run,
	skill,
	snapshot,
	success,
} from "./helpers.ts";

const config = JSON.stringify({ sources: [], install: ["team"] });
const hidden = "---\nskillbox:\n  omit: true\n---\n";

test("sync expands shared Markdown in place while preserving source, links and ordinary resources", async () => {
	const { root, client, cache } = await fixture();
	try {
		const team = join(client, ".skillbox/team");
		await put(client, ".skillbox/config.json", config);
		const sample = "[Guide](guide.md)\n\n```md\n{{include example.md}}\n```";
		const guide = "---\ntitle: Guide\n---\nCheck the plan.\n";
		await put(
			team,
			"lead/SKILL.md",
			skill("lead", "Before\n{{include brief.md}}\nAfter\n" + sample),
		);
		await put(team, "lead/brief.md", hidden + "Brief\n{{include ./guide.md}}\n");
		await put(team, "lead/guide.md", guide);
		await put(team, "lead/draft.md", hidden + "Unused draft");
		await put(team, "other/SKILL.md", skill("helper", "{{include ../lead/brief.md}}"));
		await put(team, "plain/SKILL.md", skill("plain", "Keep {{include inline.md}} literal."));
		const before = await snapshot(team);
		const installed = join(client, ".agents/skills");
		const read = (path: string) => readFile(join(installed, path), "utf8");
		success(await run(client, cache, "sync"));
		expect(await read("lead/SKILL.md")).toBe(
			skill("lead", "Before\nBrief\nCheck the plan.\nAfter\n" + sample),
		);
		expect(await read("helper/SKILL.md")).toBe(skill("helper", "Brief\nCheck the plan."));
		expect(await read("plain/SKILL.md")).toBe(
			skill("plain", "Keep {{include inline.md}} literal."),
		);
		expect((await readdir(join(installed, "lead"))).sort()).toEqual(["SKILL.md", "guide.md"]);
		expect(await read("lead/guide.md")).toBe(guide);
		expect(await snapshot(team)).toEqual(before);
		expect(success(await run(client, cache, "sync", "--frozen")).status).toBe("unchanged");
		await put(team, "lead/brief.md", hidden + "Revised");
		failure(await run(client, cache, "sync", "--frozen"), "LOCK_OUT_OF_DATE");
		expect(success(await run(client, cache, "sync"))).toMatchObject({
			installed: 2,
			unchanged: 1,
		});
		expect(await read("helper/SKILL.md")).toBe(skill("helper", "Revised"));
		expect(await read("lead/SKILL.md")).toBe(
			skill("lead", "Before\nRevised\nAfter\n" + sample),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("pinned producer renders before selection, patch preparation and frozen replay", async () => {
	const { root, client, cache } = await fixture();
	try {
		const producer = join(root, "producer");
		const url = await repository(producer);
		const team = join(producer, "skillbox/team");
		await put(team, "guide/SKILL.md", skill("guide", "{{include text.md}}"));
		await put(team, "other/SKILL.md", skill("helper", "{{include ../guide/text.md}}"));
		await put(team, "guide/text.md", hidden + "Version one.");
		await commit(producer);
		success(
			await run(
				client,
				cache,
				"add",
				"skillbox",
				url,
				"work",
				"--bundle",
				"team",
				"--pick",
				'{"team":["helper"]}',
			),
		);
		const installed = join(client, ".agents/skills/helper/SKILL.md");
		expect(await readFile(installed, "utf8")).toBe(skill("helper", "Version one."));
		await put(team, "guide/text.md", hidden + "Version two.");
		await commit(producer);
		await rm(join(client, ".agents/skills"), { recursive: true });
		success(await run(client, cache, "sync", "--frozen"));
		expect(await readFile(installed, "utf8")).toBe(skill("helper", "Version one."));
		const update = success(await run(client, cache, "update", "work"));
		expect(await readFile(join(update.pristine, "skills/other/SKILL.md"), "utf8")).toBe(
			skill("helper", "Version two."),
		);
		expect(await readFile(installed, "utf8")).toBe(skill("helper", "Version one."));
		success(await run(client, cache, "patch", "capture", "work", "--from", update.workspace));
		success(await run(client, cache, "sync"));
		expect(await readFile(installed, "utf8")).toBe(skill("helper", "Version two."));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 60_000);

test("raw skill imports keep literal include examples and all supporting files", async () => {
	const { root, client, cache } = await fixture();
	try {
		const raw = join(root, "raw");
		const text = skill("example", "{{include ./missing.md}}");
		await put(raw, "skills/example/SKILL.md", text);
		await put(raw, "skills/example/note.md", hidden + "A note");
		success(await run(client, cache, "add", "skills", raw, "team", "--path", "skills"));
		const installed = join(client, ".agents/skills/example");
		expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe(text);
		expect(await readFile(join(installed, "note.md"), "utf8")).toBe(hidden + "A note");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("omit requires a boolean and cannot remove the entry point", async () => {
	const { root, client, cache } = await fixture();
	try {
		await put(client, "skillbox/config.json", config);
		const directory = join(client, "skillbox/team/alpha");
		await put(
			directory,
			"SKILL.md",
			skill("alpha").replace("name:", "skillbox: { omit: true }\nname:"),
		);
		failure(await run(client, cache, "sync"), "INVALID_SKILL_DIRECTIVE");
		await put(directory, "SKILL.md", skill("alpha"));
		await put(directory, "note.md", '---\nskillbox: { omit: "true" }\n---\nA note');
		const invalid = await run(client, cache, "sync");
		failure(invalid, "INVALID_SKILL_DIRECTIVE");
		expect(invalid.response.errors[0].message).toContain("alpha/note.md");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("missing, unsafe and cyclic includes report source locations and leave the installation intact", async () => {
	const { root, client, cache } = await fixture();
	try {
		await put(client, "skillbox/config.json", config);
		const team = join(client, "skillbox/team");
		await put(team, "alpha/SKILL.md", skill("alpha"));
		success(await run(client, cache, "sync"));
		await put(team, "alpha/SKILL.md", skill("alpha", "{{include a.md}}"));
		await put(team, "alpha/b.md", "{{include a.md}}");
		for (const [target, code] of [
			["absent.md", "INCLUDE_NOT_FOUND"],
			["../../outside.md", "INCLUDE_PATH_UNSAFE"],
			["/outside.md", "INCLUDE_PATH_UNSAFE"],
			["b.md", "INCLUDE_CYCLE"],
		]) {
			await put(team, "alpha/a.md", hidden + "Paragraph\n{{include " + target + "}}\n");
			const before = await snapshot(client);
			const result = await run(client, cache, "sync");
			failure(result, code);
			const message = result.response.errors[0].message;
			expect(message).toContain("alpha/a.md:6");
			expect(message).toContain(target);
			if (code === "INCLUDE_CYCLE") expect(message).toContain("alpha/b.md:1");
			expect(await snapshot(client)).toEqual(before);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("supporting Markdown expands its includes for local and Git-pinned installs", async () => {
	const { root, client, cache } = await fixture();
	try {
		const fence = "```md\n{{include literal.md}}\n```\n";
		const reference = "---\ntitle: Stub\n---\n\n{{include ../../shared/rule.md}}\n" + fence;
		const expanded = "---\ntitle: Stub\n---\n\nShared rule.\nFragment.\n" + fence;
		async function author(team: string) {
			await put(team, "lead/SKILL.md", skill("lead", "Check:\n{{include fragment.md}}"));
			await put(team, "lead/references/rule.md", reference);
			await put(team, "lead/fragment.md", hidden + "\r\n \t\r\nFragment.\n");
			await put(team, "shared/rule.md", "\nShared rule.\n{{include ../lead/fragment.md}}\n");
		}
		await put(client, ".skillbox/config.json", config);
		await author(join(client, ".skillbox/team"));
		const installed = join(client, ".agents/skills/lead");
		success(await run(client, cache, "sync"));
		expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe(
			skill("lead", "Check:\nFragment."),
		);
		expect(await readFile(join(installed, "references/rule.md"), "utf8")).toBe(expanded);
		expect((await readdir(installed)).sort()).toEqual(["SKILL.md", "references"]);
		expect(success(await run(client, cache, "sync", "--frozen")).status).toBe("unchanged");

		const producer = join(root, "producer");
		const url = await repository(producer);
		await author(join(producer, "skillbox/team"));
		await commit(producer);
		const consumer = join(root, "consumer");
		await put(consumer, ".skillbox/config.json", JSON.stringify({ sources: [], install: [] }));
		success(await run(consumer, cache, "add", "skillbox", url, "work", "--bundle", "team"));
		const imported = join(consumer, ".agents/skills/lead");
		expect(await readFile(join(imported, "references/rule.md"), "utf8")).toBe(expanded);
		expect((await readdir(imported)).sort()).toEqual(["SKILL.md", "references"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 60_000);
