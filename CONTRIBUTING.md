# Contributing to Kezar

We welcome bug reports, new connectors, policy rules, and documentation improvements!

## Repository Layout

- `packages/core` — Engine, Ledger (SQLite + `PostgresLedger`), Policy engine, `$ref` DAG, OCC, Autopilot (Eligibility & Merit Gate), HTTP/SSE daemon, Slack interactive approvals, OpenAPI importer, and CLI.
- `packages/connectors` — Postgres (zero-lock `BEGIN ... ROLLBACK` RYOW + AST SQL guard), Stripe, Email (local sink / Resend), Declarative HTTP/Webhook, and Generic Upstream MCP wrapper.
- `packages/mcp-proxy` — Zero-secret stdio MCP server for Claude Code, Cursor, and MCP clients.
- `packages/sdk` — TypeScript SDK (`KezarClient`, `KezarSession`, OpenAI & Anthropic tool adapters).
- `packages/ui` — React + Vite/esbuild Action PR Review Dashboard (Executive Overview + Technical Diff + Execution Plan + OCC + Audit Trail + Compliance Export).
- `demo` — Zero-cost local proof scenarios (`pnpm demo`) and persistent CEO Sandbox (`pnpm run sandbox`).

## Local Development

Requires **Node.js >= 22.5** (for built-in `node:sqlite`) and **pnpm** (via `corepack`).

```bash
pnpm install
pnpm build
pnpm test
```

## Pull Request Checklist

1. Run `pnpm build` (builds UI bundle + `tsc --noEmit`) with zero errors.
2. Run `pnpm test` and include unit tests covering any new behavior or bug fix.
3. Preserve fail-closed security invariants (never relax SSRF, SQL AST guard, RBAC scope checks, or secret scrubbing).
