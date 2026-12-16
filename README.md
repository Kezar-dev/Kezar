# Kezar — Transactional Action PRs for AI Agents

**Website:** [kezar.dev](https://kezar.dev) · **Contact:** `hello@kezar.dev`

**Stop per-tool-call approval popups. Batch multi-system AI agent writes into one atomic, reviewable Action PR.**

Kezar is a local-first **transactional staging, unified diffing, Optimistic Concurrency Control (OCC), cryptographic approval-binding, and 1-click atomic merge layer** for AI agents mutating **Postgres**, **Stripe**, **Email**, **declarative HTTP/OpenAPI APIs**, and **upstream MCP servers**.

![Kezar Executive Overview — Action PR Review](demo/media/01_ready_top.png)

---

## Why Action PRs (Instead of Per-Call MCP Popups)?

Traditional MCP approval proxies pause on *every* tool call — forcing humans to click through raw JSON payloads one at a time (causing up to 93% blind-click approval fatigue) or leaving Step 1 committed live in production before Step 3 is even approved.

Kezar changes the primitive:

1. **Multi-System Staged Diffs + Read-Your-Own-Writes (RYOW):** Agents read live production state overlaid with their own uncommitted writes (ephemeral `BEGIN ... ROLLBACK` Postgres sandboxes + in-memory Stripe/HTTP overlays), chain `$ref` IDs across tools, and submit **one Action PR** with **0 live changes** until approved.
2. **Executive Overview + Technical Diff:** Non-technical reviewers (CEO, Ops, Finance) get a 3-second plain-English decision brief (Recommendation, Contracted Plan vs. Stripe Charge, Prior Refunds, Inline Email/Refund Editing) on Web or Slack — while engineers inspect row-level SQL diffs, `$ref` DAGs, and OCC snapshots.
3. **Live Optimistic Concurrency Control (OCC) + Conflict Rebase:** Captures pre-image snapshots (`xmin`/fields) at read/stage time and re-verifies live state right before commit. If production drifted mid-flight, Kezar aborts with **0 writes** and lets you **Rebase on Live State** in 1 click.
4. **Tiered R0–R4 Commit DAG + R3-Bounded Saga Rollback:** Commits reversible writes (R1/R2) first and irreversible writes (R3 Stripe refunds, R4 outbound emails) last. If a pre-R3 step fails, Kezar automatically compensates in LIFO order; if a failure happens *after* R3, it stops at the R3 boundary instead of corrupting accounting history.
5. **Cryptographic Approval-Binding (`SHA-256`):** Every Action PR computes a canonical `plan_hash` (`sha256:...`) over its ordered mutating operations. Both the Review UI and Slack interactive buttons bind approvals to that exact digest — failing closed (`409 PLAN_HASH_MISMATCH`) if any payload changed after human inspection.

| Capability | Per-Call MCP Firewall / Proxy | Kezar Action PRs |
|---|---|---|
| Multi-system atomic staging (PG + Stripe + CRM + Email) | Per-call pause; partial live writes | **1 batched Action PR; 0 live writes until merge** |
| Read-Your-Own-Writes across uncommitted tools | No | **Yes** (`BEGIN ... ROLLBACK` + `$ref` chaining) |
| Live state drift detection (OCC) + Rebase | No | **Yes** (`xmin` / field snapshots + 1-click Rebase) |
| Tiered Commit DAG + R3-Bounded Saga rollback | No | **Yes** (R0–R4 tiers + LIFO compensation) |
| Cryptographic SHA-256 approval-binding | Rare | **Yes** (verified on Web UI + Slack commits) |
| Executive Decision Brief + Eligibility/Merit Gate | Raw JSON-RPC args | **Yes** (Plan pricing, prior refunds, inline edit) |

---

## Quickstart ($0 Local Demo)

```bash
pnpm install
pnpm build
pnpm test
pnpm demo
```

Inspect all 4 proof scenarios (PG + Stripe + CRM Webhook + Email, OCC Drift, Policy Block, and Inline Edit) live in the Review UI at `http://127.0.0.1:4311`:

```bash
pnpm demo -- --keep-alive
```

### Product Screenshots

- **Executive Overview:** [`01_ready_top.png`](demo/media/01_ready_top.png) · **Technical Diff:** [`02_ready_diffs_lower.png`](demo/media/02_ready_diffs_lower.png) · **Inline Edit & OCC Check:** [`03_occ_clean_and_email_edit.png`](demo/media/03_occ_clean_and_email_edit.png)
- **SHA-256 Commit Confirmation:** [`04_merge_confirm_modal.png`](demo/media/04_merge_confirm_modal.png) · **Merged:** [`05_merged_delivered.png`](demo/media/05_merged_delivered.png)
- **Live OCC Conflict:** [`06_occ_conflict.png`](demo/media/06_occ_conflict.png) · **Policy Block:** [`07_blocked_policy.png`](demo/media/07_blocked_policy.png) · **Tiered Execution DAG:** [`08_execution_dag_plan.png`](demo/media/08_execution_dag_plan.png)
- **SOC 2 / Compliance Audit Export:** [`09_governance_audit_export.png`](demo/media/09_governance_audit_export.png)
- **Regenerate screenshots locally:** `pnpm run capture-media -- --screenshots-only` (requires Chrome or Edge installed locally).

---

## Live CEO Sandbox (Gemini / Anthropic / OpenAI + Stripe Test Mode + Slack)

Test Kezar Autopilot end-to-end against real Stripe Test Mode, persistent Postgres (PGlite) with contracted `plans` & `sla_incidents`, and live interactive Slack approvals:

```bash
cp .env.sandbox.example .env.sandbox
# Optional: add GEMINI_API_KEY (or ANTHROPIC_API_KEY / OPENAI_API_KEY),
# STRIPE_SECRET_KEY (sk_test_...), and KEZAR_SLACK_WEBHOOK_URL
pnpm run sandbox
```

Open `http://127.0.0.1:4311` and click **`+ Incoming Ticket`** to run 6 built-in billing scenarios (proven plan overcharge, real duplicate charge, fake overcharge merit denial, already-refunded eligibility denial, Enterprise SLA credit, and `$1,200` policy block).

**Code-Enforced Eligibility & Merit Gate:** Before any LLM stages a refund, Kezar deterministically audits customer identity, clean un-refunded Stripe charge balance, prior-refund history, contracted plan pricing (`plans.price_cents`), and active `sla_incidents` — and enforces the verdict in code so even a prompt-ignoring model cannot stage an unauthorized refund.

---

## CLI Commands

```bash
pnpm run init-config                        # Scaffold kezar.yaml in the current repo
pnpm run doctor                             # Check Node >=22.5, config, UI bundle, connectors, & health
pnpm up -- --stripe-mock --seed-demo        # Start local daemon + seed sample Action PRs
pnpm run sandbox                            # Persistent CEO Sandbox (Autopilot + Stripe + Slack)
pnpm run trigger -- --source email --body "..." # Send an inbound ticket to Autopilot from CLI
pnpm run status                             # Print aligned Action PR table from the running daemon
pnpm run export-audit -- --format csv --out audit.csv # Export SHA-256 sealed compliance audit log
pnpm run import-openapi -- spec.yaml        # Generate declarative HTTP endpoints from OpenAPI 3.x
```

---

## Claude Code / Cursor MCP Setup (Zero Secrets in Agent Context)

1. Start the daemon (`kezar.yaml` + env vars `DATABASE_URL`, `STRIPE_SECRET_KEY`, `RESEND_API_KEY`, `KEZAR_SLACK_WEBHOOK_URL` stay isolated inside the daemon process):

```bash
pnpm up -- --stripe-mock
```

2. Add the stdio MCP proxy to Claude Code / Cursor (holds **zero** upstream credentials):

```json
{
  "mcpServers": {
    "kezar": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/Kezar", "mcp"]
    }
  }
}
```

3. Open the Action PR Review UI at `http://127.0.0.1:4311`.

---

## TypeScript SDK (`@kezar/sdk`) + OpenAI / Anthropic Adapters

For teams orchestrating agents in TypeScript instead of MCP:

```ts
import { KezarClient, toOpenAITools, executeToolCall } from '@kezar/sdk';

const sg = KezarClient.fromLocalDaemon();
const session = await sg.beginSession('Refund duplicate invoice');

await session.pgExecute("UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'");
await session.stripeCreateRefund({ charge: 'ch_dup_142', amount: 14200 });
await session.emailSend({
  to: 'alice@acme.io',
  subject: 'Refund $142.00 confirmed',
  body_text: 'Refund $ref:stripe.refund.step_2.id has been issued.',
});

const { review_url } = await session.submit('Refund $142', 'Reactivated sub_42 & refunded.');
const resolved = await sg.waitForResolution(session.id);
```

Export OpenAI or Anthropic tool definitions directly via `toOpenAITools()` / `toAnthropicTools()` and dispatch tool calls with `executeToolCall(session, name, args)`.

---

## Declarative HTTP / OpenAPI + Interactive Slack Approvals (`kezar.yaml`)

Wrap internal REST APIs (CRM, Jira/Linear, support desk) in `kezar.yaml` or auto-generate them from OpenAPI 3.x via `pnpm run import-openapi`:

```yaml
connectors:
  http:
    enabled: true
    allow_loopback: false
    max_calls_per_session: 10
    endpoints:
      - name: update_ticket
        description: "Resolve customer support ticket"
        method: PATCH
        url: "https://api.example.com/tickets/{{id}}"
        read_before_url: "https://api.example.com/tickets/{{id}}"
        occ_fields: ["status"]
        reversibility_tier: R2
        headers:
          Authorization: "Bearer ${INTERNAL_API_TOKEN}"

notifications:
  webhook_url: "${KEZAR_SLACK_WEBHOOK_URL}"
  slack_signing_secret: "${KEZAR_SLACK_SIGNING_SECRET}" # HMAC-SHA256 verified Approve/Reject buttons
  interactive_actions: true
  events: ["PR_SUBMITTED", "OCC_CONFLICT", "PR_PARTIAL_FAILURE"]
```

---

## Team Mode & Enterprise Primitives

- **RBAC & Four-Eyes Approvals (`team:`):** Separate scoped Agent keys (stage/submit only) from Human Reviewer accounts (`viewer`, `reviewer`, `admin` with optional `slack_user_id`), enforce `min_approvals` and `require_admin_for_r3_r4`, and attribute every mutation & approval in the audit trail.
- **Merit-Gated Graduated Autonomy (`mode: auto_merge_safe`):** Auto-merge verified reversible R1/R2 commits—and optionally small verified R3/R4 refunds + confirmation emails (`allow_auto_merge_verified_refunds: true`, `auto_merge_with_verified_merit: true`) when Eligibility & Merit checks 100% pass within dollar caps—while routing high-value, repeat, denied, or conflicted PRs to human review.
- **SOC 2 / EU AI Act Compliance Export (`GET /v1/audit/export` & `pnpm run export-audit`):** Export secret-scrubbed JSON or CSV audit bundles sealed with a canonical `bundle_sha256` checksum, actor attribution, `plan_hash` digests, policy verdicts, and OCC counts.
- **Interactive Slack Approvals:** HMAC-SHA256 verified (`X-Slack-Signature`, 5-minute replay window), bound to the Action PR's SHA-256 `plan_hash`, updating Slack cards in-place (including self-healing stale buttons if resolved elsewhere).
- **Generic Upstream MCP Wrapper (`connectors.mcp_upstream`):** Wrap existing stdio MCP servers so R0 reads pass through while mutating tools are staged until Action PR merge.
- **Shared Storage (`PostgresLedger`):** Drop-in Postgres ledger adapter alongside the default zero-config local SQLite `Ledger`.

---

## Production Docker Deploy & Static Landing Page

```bash
# Production container (Node 22 slim, non-root user, persistent /data volume, /v1/health check)
docker compose -f docker-compose.prod.yml up -d
```

A self-contained product landing page is also included under [`site/`](site/index.html) (zero build step—deploy `site/` directly to Cloudflare Pages, Vercel, or GitHub Pages).

## Optional Local Docker Postgres

```bash
docker compose -f demo/docker-compose.yml up -d
DATABASE_URL=postgres://kezar:kezar_dev_password@127.0.0.1:5432/kezar_demo pnpm up -- --stripe-mock
```
