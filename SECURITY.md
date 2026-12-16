# Security Policy

Kezar is designed as a defense-in-depth transactional boundary between AI agents and production systems.

## Security Architecture Highlights

- **Zero Secrets in Agent Context:** Upstream credentials (`DATABASE_URL`, `STRIPE_SECRET_KEY`, `RESEND_API_KEY`, internal API tokens, Slack secrets) live strictly inside the Kezar daemon process—never inside MCP client configs or LLM prompts. All API responses, audit logs, and compliance exports scrub configured secrets automatically.
- **Fail-Closed Policy & SQL Guard:** Unknown tools are blocked fail-closed. Postgres SQL statements are parsed with a full AST guard rejecting multi-statement SQL, DDL, transaction control, `FOR UPDATE`, PK-less writes, and unguarded `UPDATE`/`DELETE` without `WHERE`.
- **Cryptographic Approval-Binding (`SHA-256`):** Every Action PR computes a canonical `plan_hash` over its ordered mutating operations. Both the Web Review UI and Slack interactive buttons submit `expected_plan_hash`, failing closed with `409 PLAN_HASH_MISMATCH` if any operation was modified after human review.
- **Scoped RBAC & Four-Eyes Approvals:** Enable `team:` in `kezar.yaml` to separate agent staging tokens (cannot approve, merge, edit, rebase, or export audit logs) from `viewer`, `reviewer`, and `admin` human accounts.
- **SSRF & DNS-Rebinding Protection:** The HTTP connector blocks private/RFC1918/link-local/cloud metadata (`169.254.169.254`) targets by default. The local daemon enforces loopback `Host` header checks, `Origin` allowlists, `X-Kezar-Token` auth, and HMAC-SHA256 `X-Slack-Signature` verification with a 5-minute replay window on Slack webhooks.
- **Idempotent Atomic Commits:** Concurrent approve/merge clicks across Slack and the Web UI are serialized by an atomic DB status transition (`READY_FOR_REVIEW → COMMITTING`), and all Stripe/HTTP writes carry deterministic `Idempotency-Key` headers.

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities. Email `security@kezar.dev` or use GitHub's private Security Advisory tab ("Report a vulnerability") so we can investigate and ship a coordinated patch promptly.
