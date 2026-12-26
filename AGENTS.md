# FlowCyto Agent & Developer Fast-Tooling Guide

## Fast Code Search (CRITICAL)
- **NEVER run `grep -rn` across the repo root or `packages/` / `apps/`** (crawls `node_modules/`, `target/`, `dist/` — historical `grep -rn` calls hung up to **808 seconds / 13.5 min**!).
- **ALWAYS use `git grep`**:
  ```bash
  git grep -n "pattern" -- packages/ apps/ e2e/
  ```

## Fast Typecheck, Unit Tests, E2E & Rust
- `npm run typecheck` runs all 5 workspaces in parallel via `scripts/parallel-typecheck.mjs`.
- `npm run test:e2e` runs Playwright with `fullyParallel: true` across multiple workers against `vite preview` (build `@flowcyto/web` once first).
- `apps/desktop/src-tauri/Cargo.toml` configures `[profile.dev] debug = "line-tables-only"` and `[profile.dev.package."*"] opt-level = 2, debug = 0`.
