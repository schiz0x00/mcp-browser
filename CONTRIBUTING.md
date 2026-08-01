# Contributing

Thanks for considering a contribution!

## Getting started

1. Fork the repo.
2. Create a feature branch (`git checkout -b feat/my-change`).
3. Make your changes.
4. Run `pnpm install --frozen-lockfile`, then `pnpm typecheck && pnpm test`.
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
- Avoid adding dependencies. This server intentionally runs on four of them.
- Keep the security invariants intact: the SSRF guard, the API-key check, the
  rate limiter, and per-session browser isolation. New tools that reach the
  network go through `assertUrlAllowed`, not around it.
- Anything that hands more power to page content (JS evaluation, cookies,
  private-IP access) stays behind an `ALLOW_*` flag defaulting to `false`.

## Tests

`src/selftest.ts` is a plain `node:test` suite — no framework, no fixtures.
Add cases there. It must keep running without launching a browser or touching
the network, so CI stays hermetic.

## Pull request checklist

- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] No new dependencies (or a strong reason for them)
- [ ] Commit messages follow conventional commits
