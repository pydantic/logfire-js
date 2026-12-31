# Agent Instructions

This file is the canonical project guide for coding agents. `CLAUDE.md` is kept as a symlink for tools that still look for that name. Keep this file tool-neutral and update it when project commands, package layout, or non-obvious conventions change.

## Project Overview

This repository is the Pydantic Logfire JavaScript SDK monorepo. It provides OpenTelemetry-based tracing and logging packages for Node.js, browsers, Cloudflare Workers, and standalone manual tracing.

## Repository Layout

- `packages/logfire-api` publishes `logfire`, the core manual tracing API.
- `packages/logfire-node` publishes `@pydantic/logfire-node`, which adds Node.js SDK setup and automatic instrumentation.
- `packages/logfire-cf-workers` publishes `@pydantic/logfire-cf-workers`, which adapts Logfire to Cloudflare Workers.
- `packages/otel-cf-workers` publishes `@pydantic/otel-cf-workers`, the lower-level Cloudflare Workers OpenTelemetry implementation used by the Logfire wrapper.
- `packages/logfire-browser` publishes `@pydantic/logfire-browser`, which adapts Logfire to browser tracing.
- `packages/logfire-session-replay` publishes `@pydantic/logfire-session-replay`, the optional standalone rrweb recorder used by the browser package's session replay integration.
- `packages/logfire-agent-sandboxes` publishes `@pydantic/logfire-agent-sandboxes`, which connects Node.js to Logfire Agent Sandboxes through the `MontyRemote` gRPC pool from the `@pydantic/monty` peer dependency. Its docs page (`docs/agent-sandboxes.md`) is hidden in navigation until the feature leaves beta.
- `packages/logfire-ai-sdk-code-mode` publishes `@pydantic/logfire-ai-sdk-code-mode`, the code mode for the Vercel AI SDK: `codeMode()` gives an agent one `run_code` tool that runs Python in one sandbox session per run, with the agent's tools as the typed stubs pydantic-ai CodeMode shows the model. Its prompt (`src/prompt.ts`) and messages are ported from pydantic-ai at the pinned commit, except the `osPolicy` clock line, ported from a later commit, and the `sleep: 'zero'` sentence, which is this package's own (both noted in `src/prompt.ts`). `fixtures/signatures/` holds the parity fixtures, including pydantic-ai's whole `run_code` description: `vp test` with `UPDATE_FIXTURES=1` rewrites the generated ones, and `python3 scripts/render-fixtures.py` renders the expected output with pydantic-ai (`--ref main` checks for upstream changes).
- `shared/browserUrlText.ts` scans URLs in text for both browser traces and session replay. Each package bundles it and applies its own redaction policy.
- `vite.shared.ts` holds the build helpers every package config imports: `packageDefines()` stamps `PACKAGE_VERSION` and `PACKAGE_TIMESTAMP` from the package's own `package.json`, and `copyCjsDeclarations()` emits the `.d.cts` files.
- `vite.config.ts` and `tsconfig.base.json` at the repository root hold the shared format, lint, task, and TypeScript configuration.
- `examples/` contains runnable examples for Express, Next.js, Deno, Cloudflare Workers, browser usage, browser route grouping with React Router, TanStack Router, and Vue Router, Agent Sandboxes, and related integrations. `examples/agent-sandboxes` doubles as a smoke test (`pnpm run test:examples`) that relays to a local `monty subprocess` worker instead of Logfire. The router examples run in the Playwright browser acceptance suite (`packages/logfire-session-replay/browser-tests/router-examples.pw.ts`), so keep their routes and link names in sync with that test.

## Environment

- Use the Node.js version in `.node-version`. The root `package.json` also enforces Node.js 24 through `engines`.
- Use pnpm 11.5.2. The package manager is pinned in `packageManager`.
- Use Vite+ (`vp`) for the JavaScript toolchain entrypoint. Vite+ manages Vite, Vitest, Oxlint, Oxfmt, and package build tasks.
- Run workspace commands from the repository root unless a package-level command is explicitly needed.

## Useful Commands

Install dependencies:

```bash
vp install
```

Build all packages:

```bash
pnpm run build
```

Build packages in watch-style development mode:

```bash
pnpm run dev
```

Run all package tests:

```bash
pnpm run test
```

Run all checks before broad or release-oriented changes:

```bash
pnpm run check
```

Run focused checks for one package:

```bash
vp run logfire#test
vp run @pydantic/logfire-node#test
vp run @pydantic/logfire-browser#typecheck
```

Run a single Vite+ test by name from a package:

```bash
vp run logfire#test -- -t "test name pattern"
```

Format or verify formatting:

```bash
pnpm run format
pnpm run format-check
```

Add a changeset when a package-visible change needs a release note or version bump:

```bash
pnpm run changeset-add
```

Merging a PR that contains a changeset releases it: the CI release job commits the version bump straight to `main` and stages the new versions on npm. There is no Version Packages PR, so check the bump type in the changeset before merging.

Releases use npm staged publishing (`stagedPublishing` in `.changeset/config.json`). A staged version is not installable until a maintainer with publish access approves it with 2FA:

- On npmjs.com, open the Staged Packages tab, check each version, and approve it. Batch approval takes several packages with one 2FA prompt; wait until validation finishes, because approval stays disabled until then.
- Or use the CLI with an interactive npm login (OIDC tokens cannot approve): `npm stage list <package>`, then `npm stage approve <stage-id>`.
- Approve `logfire` before the packages that depend on it, so a dependent version never resolves to an unapproved one.
- The release job pushes the git tags and creates the GitHub releases when it stages, before approval. If you reject a staged version with `npm stage reject <stage-id>`, the next release run stages the same version again, because npm still lacks it. To drop it for good, merge a fix with a new changeset, and delete the rejected version's tag and GitHub release.
- A brand-new package still needs its first publish from a local machine (see the comment in `.github/workflows/main.yml`). `changeset publish` stages that too; approve it the same way, or run `changeset publish --no-stage` to publish it directly.

## Architecture Notes

- `logfire` wraps OpenTelemetry tracing APIs with convenience methods such as `span`, `startSpan`, `info`, `debug`, `warn`, and `error`.
- Runtime packages depend on `logfire` and add environment-specific configuration and instrumentation.
- Message templates are formatted by `logfireFormatWithExtras()` in `packages/logfire-api/src/formatter.ts`; template fields become structured attributes.
- Sensitive data scrubbing is handled by `AttributeScrubber` in `packages/logfire-api/src/AttributeScrubber.ts`.
- Trace IDs use ULIDs through `ULIDGenerator`.
- Logfire spans use `logfire.span_type`: `log` for point-in-time events and `span` for duration-based work.

## Development Conventions

- Prefer existing package patterns, helpers, and OpenTelemetry abstractions over introducing new wrappers.
- Keep changes scoped to the package or example relevant to the task.
- Update examples or docs when public behavior, configuration, or package usage changes.
- `docs/navigation.yml` owns the TypeScript subtree embedded in the Logfire docs.
  Update it alongside changes to published JS docs pages; keep public slugs and
  existing aliases stable unless a redirect is intentional. The Logfire Python
  repository only supplies the subtree's placement. Unified-docs reads this
  manifest from logfire-js `main`; trigger its docs deployment after merging a
  navigation change. No `pydantic/logfire` change is needed.
- Add or update tests for behavior changes. If a package has minimal tests or `--passWithNoTests`, still run typecheck/build for that package when relevant.
- Avoid adding production dependencies without a clear need; keep workspace dependency and lockfile changes together.
- Do not put agent-specific or vendor-specific instructions here unless they are explicitly about repository compatibility. Use generic wording that applies to any coding agent.

## Testing Guidance

- Tests use Vitest and usually live alongside source files as `*.test.ts`.
- Prefer exact assertions over fuzzy matching for stable output. Use `toBe` or `toEqual` with deterministic inputs instead of `toContain` or broad regex matching.
- When testing formatted errors or stack output, mock stack strings so assertions stay deterministic.
- The focused eval coverage script is temporarily disabled during the Vite+ migration because Vite+ coverage currently reports mixed Vitest package versions. For eval changes, run the package tests and typecheck instead:

```bash
vp run logfire#test
vp run logfire#typecheck
```

## Package-Specific Notes

- `packages/logfire-node/src/logfireConfig.ts` owns Node SDK configuration and environment variable handling.
- Relevant environment variables include `LOGFIRE_TOKEN`, `LOGFIRE_SERVICE_NAME`, `LOGFIRE_SERVICE_VERSION`, `LOGFIRE_ENVIRONMENT`, `LOGFIRE_CONSOLE`, `LOGFIRE_SEND_TO_LOGFIRE`, and `LOGFIRE_DISTRIBUTED_TRACING`.
- `packages/logfire-api` is the base API package and should not depend on runtime-specific packages.
- Cloudflare Workers code should stay compatible with Worker runtime constraints.
- Browser code should avoid Node-only APIs.
- Prefer browser `configureFrontend({ baseUrl, token, ...options })` for direct frontend application setup; it enables auto-instrumentation and Web Vitals metrics by default. Keep `configure()` for custom transports and proxies. See `docs/packages/browser.md` for overrides and optional replay.

## Examples

Use examples to validate integration behavior when package-level tests do not cover the runtime path. Check the target example's `package.json` before running it, because scripts vary by example.

Typical flow:

```bash
cd examples/express
pnpm install
pnpm run dev
```

## Agent Guidance Maintenance

- Keep this file concise and operational. Prefer links or file paths over copied explanations when the code is self-describing.
- If a subdirectory needs different build, test, or safety rules, add a nested `AGENTS.md` in that directory instead of growing this root file.
- Instructions closest to the edited file should be treated as more specific than this root file.
- Preserve the `CLAUDE.md` symlink unless the repository drops compatibility with tools that read it.
