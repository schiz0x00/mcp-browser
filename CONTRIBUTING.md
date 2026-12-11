# Contributing

Thanks for considering a contribution!

## Getting started

1. Fork the repo.
2. Create a feature branch (`git checkout -b feat/my-change`).
3. Make your changes.
4. With Node ≥ 22.13, run `corepack enable` (once — it provides the pinned pnpm), then
   `pnpm install --frozen-lockfile` and the checks below (`pnpm run lint`, `pnpm test`, `pnpm run e2e`).
   `pnpm run e2e` needs a browser: see [Tests](#tests).
5. Commit using [conventional commits](https://www.conventionalcommits.org/):
   - `fix:` — bug fix
   - `feat:` — new feature
   - `docs:` — documentation
   - `chore:` — tooling, CI, dependencies
   - `ci:` — workflow changes
6. Push and open a pull request.

## Code style

- TypeScript strict mode is on and stays on.
- Node 22.13+ (`engines` in `package.json`); CI runs 22 and 24.
- Avoid adding dependencies. This server intentionally runs on seven runtime dependencies.
- Keep the security invariants intact: the SSRF guard, the API-key check, the
  rate limiter, and per-session browser isolation. New tools that reach the
  network go through `assertUrlAllowed`, not around it.
- Anything that hands more power to page content (JS evaluation, cookies,
  private-IP access) stays behind an `ALLOW_*` flag defaulting to `false`.

## Tests

The unit tests live in `src/selftest.ts` and `src/*.test.ts`: plain
`node:test` suites, no framework, no fixtures. Add cases there for logic that
does not need a browser. They must stay browser-free and network-free, so CI
stays hermetic.

Browser tests live in `src/e2e/` and run against a real Chromium
(`pnpm run e2e`). They need a browser install first
(`pnpm exec playwright install chromium`, plus `--with-deps` on a bare Linux machine), or set
`E2E_BROWSER_CHANNEL=chrome` to use an installed Google Chrome.

If your change adds, removes, or alters a tool, update
[`docs/tools.md`](docs/tools.md) and regenerate
`docs/tools.generated.md` with `pnpm run gen:tool-docs` — CI fails if the
generated file is stale.

## Pull request checklist

- [ ] `pnpm run lint` passes
- [ ] `pnpm test` passes
- [ ] `pnpm run e2e` passes
- [ ] Tool changes: `docs/tools.md` updated and `docs/tools.generated.md` regenerated
- [ ] No new runtime dependencies (or a strong reason for them)
- [ ] Commit messages follow conventional commits
