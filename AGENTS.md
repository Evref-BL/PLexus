# Agent guide for PLexus

Read `README.md` first: what PLexus does and its commands. `docs/` holds the
rest.

## Validation

- `npm run check`: typecheck, build and unit tests.
- `npm run smoke:start-route-stop` runs a real image in a scratch scope of
  its own. Its options are listed at the top of
  `scripts/smoke-start-route-stop.mjs`. It is not part of `npm run check`.

## Issues and pull requests

Read `CONTRIBUTING.md` before opening either. `gh issue create --body` and
`gh pr create --body` skip the forms in `.github/`: write their headings
yourself.
