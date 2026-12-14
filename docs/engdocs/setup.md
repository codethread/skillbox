# Maintainer setup

The CLI builds with `bun install --frozen-lockfile` and `bun run build`. To also install the pinned tools and configure Git hooks, install [mise](https://mise.jdx.dev/getting-started.html) and run from the repository root:

```sh
mise trust
mise run
```
