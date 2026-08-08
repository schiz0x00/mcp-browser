# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0](https://github.com/schiz0x00/mcp-browser/compare/v1.0.0...v1.1.0) (2026-08-08)


### Features

* add observability, expand tool surface, CLI entrypoint, packaging scaffolding ([ab97232](https://github.com/schiz0x00/mcp-browser/commit/ab972325d598677cd2c71647983382e9abf741e5))
* **examples:** add MCP client config snippets for Claude Code, Desktop, Cursor, Windsurf, Cline ([519409c](https://github.com/schiz0x00/mcp-browser/commit/519409c1007f53b68cff6b45b5bb67cf02621b45))


### Documentation

* add architecture, threat model, tools reference, changelog, README updates ([f9132fc](https://github.com/schiz0x00/mcp-browser/commit/f9132fc1d40b221510e5a81124c06a47f3e0731e))

## [Unreleased]

### Added

- **stdio transport.** `mcp-browser --stdio` (or `MCP_TRANSPORT=stdio`) skips
  the HTTP layer and speaks MCP over stdin/stdout. Auth is bypassed (a local
  stdio pipe has no cross-user surface); logs redirect to stderr so JSON-RPC
  framing on stdout stays intact.
- **npm package.** Published as `mcp-browser` with `bin: mcp-browser`
  → `npx -y mcp-browser --stdio`. `files:` narrows the tarball to `dist/`
  runtime output + README/LICENSE/CHANGELOG/.env.example (~43 kB).
  `tsconfig.publish.json` excludes tests, e2e harness, self-check runner,
  and the tool-doc generator from the shipped build.
- **GHCR container images.** `.github/workflows/release.yml` builds
  multi-arch (amd64+arm64) on tag push, pushes to
  `ghcr.io/<owner>/mcp-browser:{version,major.minor,latest}`, attaches an
  SBOM + max-mode provenance, and signs each tag keylessly with cosign
  (GitHub OIDC → Rekor transparency log).
- **release-please automation.** `.github/workflows/release-please.yml`
  reads conventional commits on `main`, opens a release PR that bumps
  `package.json` + `CHANGELOG.md`, and tags on merge — which triggers the
  publish workflow above.

- Structured logging via `pino`, with a request-scoped `reqId` propagated to
  every tool handler through `AsyncLocalStorage`. Header/URL secrets are
  redacted (pino path redact for structured fields; free-text URL query
  redaction for embedded links).
- Prometheus text metrics at `GET /metrics`: `mcp_tool_calls_total`,
  `mcp_tool_duration_seconds` (histogram), `mcp_ssrf_blocks_total`,
  `mcp_rate_limit_hits_total`, `mcp_browser_reconnects_total`,
  `mcp_sessions_active`, `mcp_download_bytes_total`.
- Split health probes: `GET /live` (process alive) and `GET /ready` (browser
  connected). `GET /health` kept as an alias of `/ready`.
- CLI entrypoint `dist/cli.js` with flags `--config <yaml>`, `--print-config`,
  `--validate-config`, `--stdio`, `--help`.
- YAML config overlay (`--config path.yaml`); the process env still wins per
  key, YAML only fills unset defaults. Nested tables are rejected.
- Optional OpenTelemetry initialization when `OTEL_EXPORTER_OTLP_ENDPOINT`
  is set and `@opentelemetry/sdk-node` +
  `@opentelemetry/exporter-trace-otlp-http` are installed (both are
  documented as optional; no-op when missing).
- `src/gen-tool-docs.ts` and `pnpm gen:tool-docs`: enumerate every
  registered tool and emit `docs/tools.generated.md` from the live Zod
  schemas, as a checklist for hand-maintaining `docs/tools.md`.

### Changed

- `pnpm start` now runs `dist/cli.js` (still boots the HTTP server; the
  pre-P5 `node dist/server.js` path also still works).

## [1.0.0] - 2026-08-01

### Added

- MCP server over Streamable HTTP exposing browser-automation tools:
  `navigate`, `analyze_traffic`, `get_traffic`, `clear_traffic`, `click`,
  `wait_for_selector`, `get_html`, `screenshot`, plus gated `evaluate` and
  `set_cookies`/`get_cookies`.
- Dual pluggable headless-browser backends — Obscura (generic) and
  CloakBrowser (stealth) — selected per deployment via `CDP_URL`.
- Per-MCP-session `BrowserContext`, page, and traffic-log isolation.
- SSRF guard blocking loopback/private/link-local/CGNAT/multicast/reserved
  addresses, rechecked on every redirect hop, with an optional
  `URL_ALLOWLIST`.
- `x-api-key` authentication with constant-time comparison and per-IP rate
  limiting.
- Bounded resources throughout: traffic ring buffer, POST-body truncation,
  response size caps, session cap, idle-session reaping, `evaluate` timeout
  with page recovery.
- CI workflow (typecheck + unit tests), `SECURITY.md` security policy, and
  `CONTRIBUTING.md` contributing guide.

[Unreleased]: https://github.com/schiz0x00/mcp-browser/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/schiz0x00/mcp-browser/releases/tag/v1.0.0
