# Skillbox

Give your agents reusable skills without copying them between projects. Compose bundles from upstream and locally authored skills, choose which bundles your project installs, and customize instructions with a record of **why** you changed them.

## Get started

Requires **Node.js 22.20+ and Git**. Install in your project, then import some skills:

```sh
npm install --save-dev @codethread/skillbox
# or: bun add --dev @codethread/skillbox
npx skillbox add skills codethread/agents development --path skillbox/coding
npx skillbox add skills codethread/agents development --path skillbox/dev
```

Here `development` is your destination bundle. Both source directories contribute skills to it; their skill names must not collide.

The first `add` creates `.skillbox/` in a new workspace. If `skillbox/` already exists, Skillbox uses it in place; use that name for the paths and ignore rules below. If both directories exist, workspace commands abort rather than choosing one or merging their contents. Each imported Skillbox repository follows the same rule independently.

Skills and their supporting files install into `.agents/skills/`; `.claude/skills` links to that directory. After cloning a configured project, install dependencies and restore its skills:

```sh
npx skillbox sync
```

In CI, run `npx skillbox sync --frozen` to install from a matching lockfile without rewriting it. If the active lockfile is missing or stale, frozen sync exits without changing installed skills. It can fetch recorded Git revisions on a cache miss. To refresh a stale lockfile, register any missing sources with `add`, then run `skillbox sync` locally. Review the changes before committing the shared lockfile.

Skills with `disable-model-invocation: true` in their final, patched `SKILL.md` install with `policy.allow_implicit_invocation: false` in `agents/openai.yaml`. Sync preserves other metadata and leaves authored sources and patch exports unchanged. If the flag is absent or false, it copies authored metadata unchanged and creates no policy file.

Below, use `npx skillbox` in a terminal or `skillbox` in package scripts, such as `"skills:sync": "skillbox sync"`.

## Compose a bundle

Use `add skills` for a repository with ordinary skill directories, or `add skillbox` for a repository publishing Skillbox bundles:

```sh
# Import selected skills from an arbitrary directory in a repository.
skillbox add skills owner/toolkit development --path skills --pick review --pick testing

# Add another contribution to the same destination bundle.
skillbox add skillbox owner/team development --bundle coding --bundle review \
  --pick '{"coding":["typescript"]}' --omit '{"review":["legacy"]}'
```

Both commands accept `--ref <ref>`. Omit `--bundle` to import every published bundle from a local or remote Skillbox source, regardless of what that source installs. Omit selectors to include all skills. Raw `skills` contributions accept either repeated `--pick` or repeated `--omit`, not both. For `skillbox` contributions, each upstream bundle can use pick or omit, but not both. Missing names and collisions fail rather than silently skipping or overwriting skills.

Author shared project skills at `.skillbox/development/<skill>/SKILL.md`, with supporting files alongside them. In shared config, that native directory contributes to the same `development` bundle automatically; it can coexist with imported contributions.

### Assemble a skill from Markdown

Put an include on its own line. For example, in `.skillbox/development/review/SKILL.md`:

```markdown
---
name: review
description: Review a proposed change.
---

# Review the change

{{include ./checks.md}}

Use [the reporting guide](reporting.md) for examples.
```

In the same directory, write `checks.md`. Set `skillbox.omit` to keep this file out of the installed directory while including its instructions:

```markdown
---
skillbox:
    omit: true
---

Check the changed behavior through its public interface.
```

Another skill in `development` can use `{{include ../review/checks.md}}`. Includes can nest. Each path resolves from the file containing it and must point to a regular Markdown file in the same producer bundle. Missing files and cycles report the source location. Inline examples and fenced code blocks stay literal.

Includes work in every installed Markdown file of a native skill, not only `SKILL.md`. A supporting file can be a one-line stub that installs as a self-contained copy of shared text. For example, `.skillbox/development/review/references/style.md` could contain only:

```markdown
{{include ../../shared/style.md}}
```

Skillbox preserves the including file's frontmatter and inserts only the bodies of included files, without their leading blank lines. Skillbox expands includes before patches, including when another project imports the bundle. Raw `add skills` sources stay verbatim.

### Link to a file the agent can open later

Use `{{link ./path.md}}` to check that a file ships with the skill. In `review/SKILL.md` you can point to the supporting file above.

```markdown
For style questions, read [the style guide]({{link ./references/style.md}}).
```

Skillbox replaces the directive with the path alone. You can also use it in prose. Ordinary Markdown links stay as written. Use inline code or fenced code blocks to show a directive literally.

Write the path relative to the **installed Markdown file containing the link**. For example, `references/style.md` can use `{{link ../reporting.md}}` to reach `reporting.md` in the skill root. This rule also applies to text inserted by an include. After applying patches, Skillbox checks that the target is a regular file inside the same skill. A missing, omitted or unsafe target stops the install before it replaces existing files.

Paths are relative by default. To emit absolute paths, set `"linkMode": "absolute"` in the consumer's active `config.json` and run `skillbox sync`. Set it to `"relative"` or remove the field to switch back. The consumer's choice applies to local and imported Skillbox skills. Both `.agents/skills` and `.claude/skills` use the same files.

After moving or copying a checkout with absolute links, run `skillbox sync --frozen` to refresh them against the new location. The lockfile and prepared patches stay portable.

### Preview a native bundle

Inspect native sources in the producer workspace before installing anything. These commands work without a config or lockfile:

```sh
skillbox files development --skill review
skillbox files development --omitted
skillbox files development --includes review/SKILL.md
skillbox files development --used-by review/checks.md
skillbox render development
skillbox render development review --output /tmp/review-preview
```

`files` lists bundle-relative paths in order. Each row shows the owning skill (`null` outside skill directories), the `omit` setting, direct `includes` and direct users in `includedBy`. The two path filters follow all levels and exclude the starting file. Combine filters to narrow the result. Use `--limit` and `--offset` to page through `data.files` until `data.nextOffset` is null.

`render` writes the tree `sync` would install for the bundle's native skills, before patches. It checks link targets in the preview and uses the shared config's `linkMode`. Absolute links point inside the preview. By default it renders every native skill and replaces `.skillbox/.render/<bundle>/` on each run. Pass skill names to narrow the preview. Use `--output <dir>` for a missing or empty directory; relative paths resolve from the workspace. Keep custom output outside the tracking and installed skill directories, or under the tracking directory's `.render/`.

The JSON result gives the absolute `data.directory`, plus each skill's name, absolute directory and sorted relative file paths in `data.skills`. Open the files there to check links and references. [Ignore `.render/` in Git](#what-to-commit). Sources, installed skills and lockfiles are unchanged. Run `skillbox sync` to install.

## Publish separately from installation

`.skillbox/config.json` defines imported contributions and a separate installation list:

```json
{
	"sources": [
		{
			"type": "skills",
			"id": "development",
			"source": "owner/toolkit",
			"path": "skills",
			"pick": ["review", "testing"]
		},
		{
			"type": "skillbox",
			"id": "development",
			"source": "owner/team",
			"bundles": ["coding"],
			"pick": { "coding": ["typescript"] }
		}
	],
	"install": ["development", "local"]
}
```

Every shared composed bundle is publishable, whether or not it appears in `install`. Native bundles such as `.skillbox/local/` are publishable too; a native-only producer needs no config. The name `local` is a convention, not access control. Imports read only the producer's shared config, lock, and patches, never its personal setup.

`add` selects the destination for installation by default. Use `--no-install` to add a publishable contribution without changing `install`. Edit `install` and run `sync` to change what this project uses; an empty list installs no bundles without removing their exports. A local Skillbox source such as `"."` can compose other bundles in this repository; composition cycles fail.

## Try personal skills

Add the [private ignore rules](#what-to-commit). Create `.skillbox/.local/config.json` to choose your own installation without changing the shared setup. It selects personal config instead of `config.json`, without merging either file. Import `"."` to include shared bundles explicitly:

```json
{
	"sources": [
		{
			"type": "skillbox",
			"id": "team",
			"source": ".",
			"omit": { "pstack": ["poteto-mode"] }
		},
		{
			"type": "skills",
			"id": "personal",
			"source": "../my-skills",
			"path": "skills"
		}
	],
	"install": ["team", "personal"]
}
```

This example imports all shared bundles, omits `poteto-mode` from `pstack`, and adds skills from `../my-skills/skills/`. Use your source's exact bundle and skill names. Shared native bundles enter only through the explicit import.

Run `skillbox sync`. The first personal sync resolves its own Git pins; shared producer pins and patches remain authoritative. Later additions that need new pins use `add`. Commands that mutate state report the selected config path.

Personal config, lock, patches, and installation state live under `.skillbox/.local/`. Both configs use `.skillbox/.prepare/` for prepared edits. Capture with the same config active as when you prepared the edit.

To return to the shared installation, move `.skillbox/.local/config.json` out of that path and run sync. Restore it and sync to resume your personal setup. Keep the rest of `.local/` through both switches.

## Published workflow skills

This repository publishes the PSTACK workflow adaptation for CT-configured Botlake agents and an unchanged, pinned reference to Cursor Team Kit's `deslop` cleanup skill:

```sh
skillbox add skillbox codethread/skillbox workflows --bundle pstack --bundle deslop
```

Keep project-specific changes in your consumer-owned patches; the shared PSTACK patches stay with this producer.

## Customize and update

An unchanged import needs its active config and matching lock, not a patch directory or copied upstream files. The lock records immutable Git pins and flattened provenance. Ordinary sync retains Git pins rather than following upstream changes. Filesystem-path sources are live local worktrees; use a Git URL (including `file://`) when you need immutable replay.

To customize a composed bundle:

```sh
skillbox patch prepare development
# Edit the prepared skills at the returned path, then:
skillbox patch capture development --from <workspace>
# Fill in the per-file reasons in the reported patch.toml files.
skillbox sync
```

`skillbox update development` stages an upstream candidate for review; capture accepts the reviewed candidate, then sync installs it. Producer patches belong to the producer. A consumer receives that producer's pinned output and records only its own additional changes and intent.

## Let your agent handle the details

**Skillbox ships offline instructions for agents** covering setup, authoring, migration, customization, and upstream review:

```sh
skillbox skills list
skillbox skills get skillbox-configure
skillbox skills get skillbox-patch
```

Instructions and references are built into the CLI. No checkout or network is needed. If the project already has unmanaged installed skills, load `skillbox-migrate` before the first add. Use `skillbox <command> --help` for options. Operational commands return JSON by default; `--workspace <dir>` selects another project directory.

## What to commit

Commit shared `.skillbox/config.json`, `.skillbox/lock.json`, authored bundles, and any `.skillbox/patches/<bundle>/<skill>/patch.toml` files with their `changes/` payloads. Include dependency changes and shared ignore rules. Keep personal sources outside the repository or in a separately ignored directory.

Edit owned sources or prepared skills, not generated installations. Capture wanted edits before deleting a preparation workspace. Add these rules to `.gitignore`, or use Git's private `info/exclude` for a personal opt-in. Skillbox edits neither file:

```gitignore
/.agents/skills/
/.claude/skills
/.skillbox/.prepare/
/.skillbox/.render/
/.skillbox/.local/
```

If the project uses `skillbox/` instead of `.skillbox/`, use `/skillbox/` in those tracking-directory rules.

`.skillbox/.local/install-state.json` tracks the physical installation across shared and personal syncs. Keep it when switching configs.

See [release history](CHANGELOG.md), also available through `skillbox changelog`.
