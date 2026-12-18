# Changelog

All notable changes to @http-forge/playwright will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased - 2026-12-17

### Added

- **Playwright workspace fixture** — `@http-forge/playwright/test` exports `test`/`expect` with `forge`, `forgeRequest`, `forgeEnvironment`, and `forgeWorkspace`, loading a specific `.http-forge/assets/environments` environment through core.
- **Configured request context** — `forgeRequest` builds a Playwright APIRequestContext from `http-forge.config.json > request`: timeout, redirect policy, strict SSL, resolved default headers, and host-matched client certificates. Certificate `{{secret:...}}` tokens are resolved through the configured secret providers, with inline PEM and file-path support.
- **Node environment and secrets loader** — `@http-forge/playwright/env` exports `createForgeRuntime` and `loadForgeEnvironment`; resolves globals, environment variables, dynamic variables, default headers, nested references, and `{{secret:...}}` tokens via the configured core secret providers.
- **Limited `pm` facade** — the loaded environment exposes `pm.environment`, `pm.variables`, and `pm.globals` for get/set/replace-in access. VS Code SecretStorage `secretVariables` remain unavailable in Node and fail by default unless `allowUnresolvedSecrets` is enabled.

### Changed

- **HTTP Forge family convention alignment** — integration guidance now consistently references the `.http-forge/` project layout and config location used across core, extension, and CLI.
- **Core runtime dependency** — the `env` and `test` subpaths reuse `@http-forge/core`'s authoritative environment and secret pipeline. Core is declared as an optional peer dependency (and a devDependency for this repo's build/tests), so the root export remains core-free without adding core to every consumer install; `/env` and `/test` users install `@http-forge/core` explicitly.
- **Dependency security refresh** — bumped the `esbuild` devDependency to `^0.28.2` and added `overrides` for `lodash`/`lodash-es` 4.18.1 (matching core) so transitive parser dependencies resolve patched versions; `npm audit` is clean.

## 0.1.1 - 2026-07-06

### Added

- **Detailed integration guide** — added `docs/integration-with-http-forge-family.md` describing how `@http-forge/playwright` works with extension, core, codegen, and CLI.

### Changed

- **README repositioned as family component landing page** — simplified README for discoverability, with clear role in the HTTP Forge family and links to deeper docs.
- **TypeScript config modernization** — updated compiler config to include Node types and modern module resolution behavior for clean diagnostics.
- **Keyword metadata alignment** — keywords synced with shared HTTP Forge family baseline while keeping Playwright/runtime-specific terms.
