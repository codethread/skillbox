import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { failure, fixture, json, put, run, skill, snapshot, success } from "./helpers.ts";

for (const directory of [".skillbox", "skillbox"]) {
	test(`add uses ${directory} and resolves the producer layout independently`, async () => {
		const f = await fixture();
		try {
			const other = directory === ".skillbox" ? "skillbox" : ".skillbox";
			if (directory === "skillbox") await mkdir(join(f.client, directory));
			await put(f.root, `producer/${other}/team/review/SKILL.md`, skill("review"));
			const result = success(
				await run(
					f.root,
					f.cache,
					"--workspace",
					"client",
					"add",
					"skillbox",
					"./producer",
					"team",
				),
			);
			expect(result.config).toBe(`${directory}/config.json`);
			expect(
				(await json(join(f.client, directory, "lock.json"))).bundles.team.members[0].path,
			).toBe(`${other}/team/review`);
			expect(await readFile(join(f.client, ".agents/skills/review/SKILL.md"), "utf8")).toBe(
				skill("review"),
			);
			failure(
				await run(
					f.client,
					f.cache,
					"patch",
					"prepare",
					"team",
					"--output",
					`${other}/edit`,
				),
				"DESTINATION_INVALID",
			);
			expect(await readdir(f.client)).not.toContain(other);
		} finally {
			await rm(f.root, { recursive: true, force: true });
		}
	});
}

test("ambiguous tracking directories abort workspace commands and producer imports without publishing", async () => {
	const f = await fixture();
	try {
		await put(f.client, "skillbox/.local/config.json", "not a config");
		await mkdir(join(f.client, ".skillbox"));
		const before = await snapshot(f.client);
		for (const args of [
			["add", "skillbox", ".", "team"],
			["sync"],
			["update", "team"],
			["patch", "prepare", "team"],
			["patch", "capture", "team", "--from", "edit"],
		]) {
			failure(await run(f.client, f.cache, ...args), "WORKSPACE_DIRECTORY_CONFLICT");
		}
		expect(await snapshot(f.client)).toEqual(before);
		const consumer = join(f.root, "consumer");
		await mkdir(consumer);
		failure(
			await run(consumer, f.cache, "add", "skillbox", "../client", "team"),
			"WORKSPACE_DIRECTORY_CONFLICT",
		);
		expect(await readdir(consumer)).toEqual([]);
	} finally {
		await rm(f.root, { recursive: true, force: true });
	}
});
