# Agent guide for PLexus

Read `README.md` first: what PLexus does and its commands. `docs/` holds the
rest.

## Validation

- `npm run check`: typecheck, build and unit tests.
- `npm run smoke:start-route-stop` runs a real image in a scratch scope of
  its own. Its options are listed at the top of
  `scripts/smoke-start-route-stop.mjs`. It is not part of `npm run check`.
- `node scripts/check-mcp-close.mjs` closes real servers as hosts do and
  counts what is left, on Linux and macOS. Run it after a change to how
  `plexus mcp` closes. Its options are listed at its top.
- `node scripts/check-tool-list.mjs` lists the tools of a real server after
  each start, stop and delete, and calls every one. Run it after a change to
  what `plexus mcp` lists. Its options are listed at its top.
- `npm run update:tool-list` writes the tools of the pinned MCP release, from a
  real image, into `packages/plexus/src/config/pharoMcpTools.ts`. Run it when
  the pin moves, and never edit that file.

## Issues and pull requests

Read `CONTRIBUTING.md` before opening either. `gh issue create --body` and
`gh pr create --body` skip the forms in `.github/`: write their headings
yourself.
