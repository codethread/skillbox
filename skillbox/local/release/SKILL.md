---
name: release
description: Prepare, publish, and verify @codethread/skillbox releases through GitHub trusted publishing, including registry propagation waits.
---

# Release Skillbox

Release only `@codethread/skillbox`. Repository-local skills are not npm packages. Publishing is irreversible: obtain user agreement on the version and release scope before bumping or publishing. Loading this skill alone is not permission to publish.

Run commands from the repository root with Bun, Node.js, npm, Git, and (for GitHub releases) `gh` available. Set `SKILL_DIR` to the directory containing this file; after sync it is normally `.agents/skills/release`. The [verification script](scripts/verify-release.ts) works from either the source or installed skill directory.

## Prepare

1. Inspect the worktree, recent commits, previous release tag, and release task notes. Agree on the next version and release notes. Do not include unrelated edits. Confirm GitHub authentication with `gh auth status`.
2. Add the release's user-facing changes, commit references, breaking notes and adoption steps to `src/changelog.json`, then run `bun run changelog:generate`. Commit the generated `CHANGELOG.md`; it ships in the npm archive alongside the offline `changelog` command. Edit the root `package.json` version directly, then run `bun install` to refresh `bun.lock`. Do not use a version command that creates a commit or tag before verification. The CLI imports the package version; do not maintain a second version string. Validate the frozen lock and run checks/build:

    ```sh
    bun install --frozen-lockfile
    bun run check
    bun run build
    ```

3. Pack and verify the candidate locally:

    ```sh
    mkdir -p dist/release
    bun pm pack --destination dist/release --ignore-scripts
    bun "$SKILL_DIR/scripts/verify-release.ts" --packed
    ```

    `--ignore-scripts` is intentional: the build already ran. The verifier checks the exact archive file list, package metadata, MIT license and third-party notices; installs offline with a fresh npm cache and no install hooks; checks version flags, help, and bundled guidance; and runs add, restore, and repeated sync in disposable directories without a `package.json`. It verifies supporting resources, the Claude link, both tracking files, and preservation of an unrelated root lock. It cleans up on success or failure. This project has no application database to seed.

4. Commit the candidate and record the commit and version in the release task notes. The published archive is the one the workflow builds from that commit, not the local one.

## Publish and wait

[publish.yml](../../../.github/workflows/publish.yml) publishes through npm trusted publishing: no token, no `npm login`. npm trusts the `publish.yml` filename and the `npm` GitHub environment, which only admits `npm-v*` tags. `gh workflow run publish.yml` builds and verifies without publishing.

A new npm trust expires unless it publishes within 2 days, so register it only when the candidate is ready to tag. The user runs this, with 2FA:

```sh
npm login
npm trust github @codethread/skillbox --file publish.yml --repo codethread/skillbox --env npm --allow-publish
```

1. Push the candidate commit to `main`, then push the tag. **Pushing the tag publishes**:

    ```sh
    git tag npm-vVERSION COMMIT
    git push origin npm-vVERSION
    ```

2. Watch the run with `gh run watch RUN_ID --exit-status`. Then fetch the archive it published into an empty `dist/release`, and record its integrity and the run URL:

    ```sh
    rm -rf dist/release
    gh run download RUN_ID --name npm-archive --dir dist/release
    ```

3. Check npm against that archive:

    ```sh
    bun "$SKILL_DIR/scripts/verify-release.ts"
    ```

Exit `0` means npm metadata, downloaded bytes, `latest`, a fresh exact-version npm install, and CLI smoke checks passed. Exit `2` reports the unavailable stage. Other failures stop the release. Never replace an available version or treat an integrity mismatch as propagation delay.

Newly accepted packages can return `404` for several minutes, even after version metadata appears. A tarball-stage `404` or lagging `latest` means **wait**. Re-run verification after about 30 seconds, then 60 seconds, then every 120 seconds. After 10 minutes without completion, report the exact stage and arrange a later check.

If the run fails, nothing is published unless the `npm publish` step was accepted; check its log and the registry first. Retry the publish job with `gh run rerun RUN_ID --failed`, which reuses the same archive. If the fix needs a new commit, agree with the user before moving the `npm-vVERSION` tag. After npm accepts a version, changes require a new version.

## Finish

1. Once published verification passes, create an annotated `vVERSION` tag at the recorded candidate commit (or verify an existing tag points there). Push that exact tag without force.
2. Create or verify a GitHub release for that tag with the agreed user-facing changes, migration notes where needed, and verification results. Do not claim unimplemented PRD behavior. Use `gh release create vVERSION --verify-tag --title vVERSION --notes-file <notes-file>` after the tag is pushed.
3. Recheck `npm view @codethread/skillbox@VERSION version dist.integrity --registry https://registry.npmjs.org` and `npm view @codethread/skillbox dist-tags.latest --registry https://registry.npmjs.org`. Close the release task only after the archive matches npm, the installed CLI smoke passes, and the commit/tag/release are visible remotely. Record the links and verification output. Remove disposable files.
