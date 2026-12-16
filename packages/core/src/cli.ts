import os from 'node:os';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { loadConfig, resolveEnvTemplate } from './config.js';
import { Ledger } from './ledger.js';
import { KezarEngine } from './engine.js';
import { importOpenApiFile } from './openapi.js';
import { startDaemon } from './server.js';
import type { Connector, ConnectorName, SessionSummary, KezarConfig } from './types.js';

export const STARTER_CONFIG_YAML = `version: 1
mode: review_required

connectors:
  postgres:
    enabled: true
    forbid_ddl: true
    require_where_clause: true
    forbid_delete: true
    max_rows_affected: 50
    auto_merge_max_rows: 5
  stripe:
    enabled: true
    max_total_refund_cents: 50000
    auto_merge_max_refund_cents: 5000
    forbid_immediate_cancel: false
  email:
    enabled: true
    mode: sink # switch to "resend" with RESEND_API_KEY in production
    require_approval: true
    allowed_domains: []
    block_patterns:
      - "\\\\b\\\\d{3}-\\\\d{2}-\\\\d{4}\\\\b"
      - "sk_live_|rk_live_|ghp_"
  # Optional declarative HTTP/Webhook connector:
  # http:
  #   enabled: true
  #   allow_loopback: false
  #   max_calls_per_session: 10
  #   endpoints:
  #     - name: update_ticket
  #       description: "Patch internal support ticket"
  #       method: PATCH
  #       url: "https://api.example.com/tickets/{{id}}"
  #       read_before_url: "https://api.example.com/tickets/{{id}}"
  #       occ_fields: ["status"]
  #       reversibility_tier: R2
  #       headers:
  #         Authorization: "Bearer \${INTERNAL_API_TOKEN}"

# Optional Slack / Webhook alerts:
# notifications:
#   webhook_url: "\${KEZAR_SLACK_WEBHOOK_URL}"
#   events: ["PR_SUBMITTED", "OCC_CONFLICT", "PR_PARTIAL_FAILURE"]

# Optional Team RBAC (scoped agent keys vs human reviewer roles & four-eyes approvals):
# team:
#   enabled: true
#   allow_non_loopback: false
#   agents:
#     - id: support_bot
#       label: "Support Agent"
#       token: "\${KEZAR_AGENT_TOKEN}"
#   reviewers:
#     - id: alice
#       email: alice@acme.io
#       name: "Alice"
#       role: admin # viewer | reviewer | admin
#       token: "\${KEZAR_ALICE_TOKEN}"
#   approvals:
#     min_approvals: 2
#     require_admin_for_r3_r4: true

security:
  unknown_write_tool: block
  bind_host: 127.0.0.1
  daemon_port: 4310
  ui_port: 4311
`;

export function runInit(opts: { outPath?: string; force?: boolean; cwd?: string } = {}): {
  writtenPath: string;
} {
  const cwd = opts.cwd ?? process.cwd();
  const target = path.resolve(opts.outPath ?? path.join(cwd, 'kezar.yaml'));
  if (existsSync(target) && !opts.force) {
    throw new Error(`Config already exists at ${target}. Pass --force to overwrite.`);
  }
  writeFileSync(target, STARTER_CONFIG_YAML, 'utf8');
  return { writtenPath: target };
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export async function runDoctor(opts: {
  configPath?: string;
  cwd?: string;
  fetchFn?: typeof fetch;
} = {}): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const cwd = opts.cwd ?? process.cwd();
  const fetchFn = opts.fetchFn ?? fetch;
  const checks: DoctorCheck[] = [];

  const [major, minor] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 24 || (major === 24 && minor >= 0) || (major === 22 && minor >= 5);
  checks.push({
    name: 'Node.js runtime',
    ok: nodeOk,
    detail: `v${process.versions.node} (node:sqlite requires >=22.5)`,
  });

  let config: KezarConfig | null = null;
  const resolvedCfg = path.resolve(opts.configPath ?? path.join(cwd, 'kezar.yaml'));
  try {
    config = loadConfig(resolvedCfg);
    checks.push({
      name: 'kezar.yaml',
      ok: true,
      detail: `Valid v${config.version} config (mode=${config.mode}) at ${resolvedCfg}`,
    });
  } catch (err) {
    checks.push({
      name: 'kezar.yaml',
      ok: false,
      detail: (err as Error).message,
    });
  }

  const uiJs = path.join(cwd, 'packages', 'ui', 'dist', 'app.js');
  const uiExists = existsSync(uiJs);
  checks.push({
    name: 'Review UI bundle',
    ok: uiExists,
    detail: uiExists ? `Built at ${uiJs}` : `Missing ${uiJs} — run "pnpm build"`,
  });

  if (config) {
    const dbUrl = process.env.DATABASE_URL;
    checks.push({
      name: 'Postgres connector',
      ok: true,
      detail: !config.connectors.postgres.enabled
        ? 'Disabled by policy'
        : dbUrl && !dbUrl.startsWith('pglite://')
          ? 'Configured via DATABASE_URL'
          : 'Zero-setup embedded PGlite ready',
    });

    checks.push({
      name: 'Stripe connector',
      ok: true,
      detail: !config.connectors.stripe.enabled
        ? 'Disabled by policy'
        : process.env.STRIPE_SECRET_KEY
          ? 'STRIPE_SECRET_KEY detected'
          : 'MockStripeBackend ready (--stripe-mock)',
    });

    const emailOk =
      !config.connectors.email.enabled ||
      config.connectors.email.mode !== 'resend' ||
      Boolean(process.env.RESEND_API_KEY);
    checks.push({
      name: 'Email connector',
      ok: emailOk,
      detail:
        config.connectors.email.mode === 'resend' && !process.env.RESEND_API_KEY
          ? 'mode=resend requires RESEND_API_KEY'
          : `mode=${config.connectors.email.mode}`,
    });

    checks.push({
      name: 'HTTP connector',
      ok: true,
      detail: config.connectors.http.enabled
        ? `Enabled with ${config.connectors.http.endpoints.length} endpoint(s)`
        : 'Disabled (optional)',
    });

    const apiUrl = `http://${config.security.bind_host.includes(':') ? `[${config.security.bind_host}]` : config.security.bind_host}:${config.security.daemon_port}`;
    try {
      const resp = await fetchFn(`${apiUrl}/v1/health`, { signal: AbortSignal.timeout(1500) });
      checks.push({
        name: 'Daemon health',
        ok: resp.ok,
        detail: resp.ok ? `Reachable at ${apiUrl}` : `HTTP ${resp.status} at ${apiUrl}`,
      });
    } catch {
      checks.push({
        name: 'Daemon health',
        ok: true,
        detail: `Offline at ${apiUrl} (start with "pnpm up -- --stripe-mock")`,
      });
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

export function formatStatusTable(sessions: SessionSummary[], uiUrl: string): string {
  if (sessions.length === 0) {
    return `No Action PRs yet. Review UI: ${uiUrl}`;
  }
  const lines = [
    `Action PR Queue (${sessions.length}) — ${uiUrl}`,
    'ID                               STATUS              PG   STRIPE      EMAIL  HTTP  TITLE',
    '─'.repeat(96),
  ];
  for (const s of sessions) {
    const stripeStr =
      s.stripe_net_delta_cents === 0
        ? '$0.00'
        : `${s.stripe_net_delta_cents < 0 ? '-' : '+'}$${(Math.abs(s.stripe_net_delta_cents) / 100).toFixed(2)}`;
    lines.push(
      `${s.id.padEnd(33)}${s.status.padEnd(20)}${String(s.pg_rows_affected).padEnd(5)}${stripeStr.padEnd(12)}${String(s.email_count).padEnd(7)}${String(s.http_count ?? 0).padEnd(6)}${s.title.slice(0, 36)}`,
    );
  }
  return lines.join('\n');
}

async function seedSamplePrs(
  engine: KezarEngine,
  pgExec: { query: (sql: string) => Promise<unknown> },
): Promise<void> {
  if (engine.listSessions().length > 0) return;

  // PR 1: Ready for Review multi-step chain
  const s1 = engine.createSession('Refund duplicate invoice ($142)');
  await engine.invoke(s1.id, 'postgres', 'pg_query', {
    sql: "SELECT id, status, plan_id FROM subscriptions WHERE id = 'sub_42'",
  });
  await engine.invoke(s1.id, 'postgres', 'pg_execute', {
    sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
  });
  await engine.invoke(s1.id, 'stripe', 'stripe_create_refund', {
    charge: 'ch_demo_142',
    amount: 14200,
    reason: 'duplicate',
  });
  await engine.invoke(s1.id, 'postgres', 'pg_execute', {
    sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', $ref:stripe.refund.step_3.id, 14200)",
  });
  await engine.invoke(s1.id, 'email', 'email_send', {
    to: 'alice@acme.io',
    subject: 'Refund $142.00 approved',
    body_text: 'Hi Alice, your refund ($ref:stripe.refund.step_3.id) is confirmed.',
  });
  await engine.submit(
    s1.id,
    'Refund duplicate invoice ($142) & reactivate Alice',
    'Reactivates sub_42, refunds $142.00 on ch_demo_142, records ledger entry, and notifies Alice.',
  );

  // PR 2: OCC Conflict demo
  const s2 = engine.createSession('Sync Bob plan & issue $75 refund');
  await engine.invoke(s2.id, 'postgres', 'pg_execute', {
    sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_99'",
  });
  await engine.invoke(s2.id, 'stripe', 'stripe_create_refund', {
    charge: 'ch_bob_75',
    amount: 7500,
  });
  await engine.submit(s2.id, 'Sync Bob subscription & refund $75', 'Tests OCC drift detection.');
  await pgExec.query("UPDATE subscriptions SET plan_id = 'enterprise' WHERE id = 'sub_99'");
  await engine.merge(s2.id);

  // PR 3: Blocked by policy
  const s3 = engine.createSession('Blocked: Over-cap $1,200 refund');
  await engine.invoke(s3.id, 'stripe', 'stripe_create_refund', {
    charge: 'ch_big_2000',
    amount: 120000,
  });
  await engine.submit(s3.id, 'Blocked: Rogue $1,200 refund', 'Exceeds $500 hard cap in kezar.yaml.');
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : undefined;
}

function printHelp(): void {
  console.log(`Kezar CLI — Pull Requests for AI Agent Actions

Usage:
  kezar up [--config path] [--stripe-mock] [--seed-demo]
  kezar init [--out path] [--force]
  kezar doctor [--config path]
  kezar status [--api-url url]
  kezar export-audit [--format json|csv] [--status STATUS] [--since ISO] [--until ISO] [--out path]
  kezar trigger "<message>" [--source email|slack|webhook] [--from addr] [--subject text] [--ticket id]
  kezar import-openapi <spec.json|yaml> [--base-url url] [--auth-env VAR] [--out path]
  kezar help`);
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const command = argv[0] ?? 'up';

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'init') {
    const outPath = getFlagValue(argv, '--out');
    const force = argv.includes('--force');
    const { writtenPath } = runInit({ outPath, force });
    console.log(`Created Kezar config at ${writtenPath}`);
    console.log(`\nNext steps:`);
    console.log(`  1. pnpm run doctor`);
    console.log(`  2. pnpm up -- --stripe-mock --seed-demo`);
    console.log(`  3. Add MCP server in Claude Code / Cursor ("args": ["--silent", "mcp"])`);
    return;
  }

  if (command === 'doctor') {
    const configPath = getFlagValue(argv, '--config');
    const res = await runDoctor({ configPath });
    for (const c of res.checks) {
      console.log(`${c.ok ? '[PASS]' : '[FAIL]'} ${c.name}: ${c.detail}`);
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === 'trigger') {
    const apiUrl = (
      getFlagValue(argv, '--api-url') ??
      process.env.KEZAR_API_URL ??
      'http://127.0.0.1:4310'
    ).replace(/\/+$/, '');
    const tokenPath =
      getFlagValue(argv, '--token-path') ??
      process.env.KEZAR_TOKEN_PATH ??
      path.join(os.homedir(), '.kezar', 'daemon.token');
    let token = process.env.KEZAR_TOKEN?.trim();
    if (!token && existsSync(tokenPath)) {
      token = readFileSync(tokenPath, 'utf8').trim();
    }
    const source = getFlagValue(argv, '--source') ?? 'email';
    const from = getFlagValue(argv, '--from');
    const subject = getFlagValue(argv, '--subject');
    const ticketId = getFlagValue(argv, '--ticket');
    // Find first positional arg after 'trigger' that is not a flag or flag value
    const flagSet = new Set(['--api-url', '--token-path', '--source', '--from', '--subject', '--ticket']);
    let body = '';
    for (let i = 1; i < argv.length; i++) {
      if (flagSet.has(argv[i])) {
        i++;
        continue;
      }
      if (!argv[i].startsWith('--')) {
        body = argv[i];
        break;
      }
    }
    if (!body) {
      console.error('Usage: kezar trigger "<message>" [--source email|slack|webhook] [--from addr] [--subject text]');
      process.exit(1);
    }
    const resp = await fetch(`${apiUrl}/v1/triggers/inbound`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-Kezar-Token': token } : {}),
      },
      body: JSON.stringify({ source, from, subject, ticket_id: ticketId, body }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await resp.json()) as Record<string, unknown>;
    if (!resp.ok) {
      console.error(`Autopilot trigger failed (${resp.status}): ${String(data.message ?? resp.statusText)}`);
      process.exit(1);
    }
    console.log(`Action PR created (${String(data.provider)}): ${String(data.review_url)}`);
    console.log(`Status: ${String(data.status)} | Steps: ${String(data.steps_executed)}`);
    console.log(`Summary: ${String(data.summary)}`);
    return;
  }

  if (command === 'import-openapi') {
    const specPath = argv[1];
    if (!specPath || specPath.startsWith('--')) {
      console.error('Usage: kezar import-openapi <spec.json|yaml> [--base-url url] [--auth-env VAR] [--out path]');
      process.exit(1);
    }
    const baseUrl = getFlagValue(argv, '--base-url');
    const authEnvVar = getFlagValue(argv, '--auth-env');
    const outPath = getFlagValue(argv, '--out');
    const imported = importOpenApiFile(path.resolve(specPath), { baseUrl, authEnvVar });
    if (outPath) {
      writeFileSync(path.resolve(outPath), imported.yamlSnippet, 'utf8');
      console.log(`Generated ${imported.endpoints.length} HTTP endpoint(s) -> ${path.resolve(outPath)}`);
    } else {
      console.log(imported.yamlSnippet);
    }
    return;
  }

  if (command === 'export-audit') {
    const apiUrl = (
      getFlagValue(argv, '--api-url') ??
      process.env.KEZAR_API_URL ??
      'http://127.0.0.1:4310'
    ).replace(/\/+$/, '');
    const tokenPath =
      getFlagValue(argv, '--token-path') ??
      process.env.KEZAR_TOKEN_PATH ??
      path.join(os.homedir(), '.kezar', 'daemon.token');
    let token = process.env.KEZAR_TOKEN?.trim();
    if (!token && existsSync(tokenPath)) {
      token = readFileSync(tokenPath, 'utf8').trim();
    }
    const format = (getFlagValue(argv, '--format') ?? 'json').toLowerCase();
    const status = getFlagValue(argv, '--status');
    const since = getFlagValue(argv, '--since');
    const until = getFlagValue(argv, '--until');
    const outPath = getFlagValue(argv, '--out');
    const qs = new URLSearchParams({ format });
    if (status) qs.set('status', status);
    if (since) qs.set('since', since);
    if (until) qs.set('until', until);
    const resp = await fetch(`${apiUrl}/v1/audit/export?${qs.toString()}`, {
      headers: token ? { 'X-Kezar-Token': token } : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await resp.text();
    if (!resp.ok) {
      console.error(`Audit export failed (${resp.status}): ${text}`);
      process.exit(1);
    }
    const digest = resp.headers.get('x-kezar-bundle-sha256') ?? '';
    if (outPath) {
      writeFileSync(path.resolve(outPath), text, 'utf8');
      console.log(`Exported compliance audit (${format.toUpperCase()}) -> ${path.resolve(outPath)}`);
      if (digest) console.log(`Bundle integrity: ${digest}`);
    } else {
      console.log(text);
    }
    return;
  }

  if (command === 'status') {
    const apiUrl = (
      getFlagValue(argv, '--api-url') ??
      process.env.KEZAR_API_URL ??
      'http://127.0.0.1:4310'
    ).replace(/\/+$/, '');
    const tokenPath =
      getFlagValue(argv, '--token-path') ??
      process.env.KEZAR_TOKEN_PATH ??
      path.join(os.homedir(), '.kezar', 'daemon.token');
    let token = process.env.KEZAR_TOKEN?.trim();
    if (!token && existsSync(tokenPath)) {
      token = readFileSync(tokenPath, 'utf8').trim();
    }
    try {
      const [hResp, sResp] = await Promise.all([
        fetch(`${apiUrl}/v1/health`, { signal: AbortSignal.timeout(2000) }),
        fetch(`${apiUrl}/v1/sessions`, {
          headers: token ? { 'X-Kezar-Token': token } : undefined,
          signal: AbortSignal.timeout(2000),
        }),
      ]);
      if (!hResp.ok || !sResp.ok) {
        console.error(
          `Kezar daemon returned error status (health=${hResp.status}, sessions=${sResp.status}).`,
        );
        process.exit(1);
      }
      const health = (await hResp.json()) as { ui_url?: string };
      const data = (await sResp.json()) as { sessions: SessionSummary[] };
      console.log(formatStatusTable(data.sessions, health.ui_url ?? 'http://127.0.0.1:4311'));
    } catch (err) {
      console.error(`Kezar daemon unreachable at ${apiUrl}: ${(err as Error).message}`);
      process.exit(1);
    }
    return;
  }

  if (command !== 'up') {
    console.error(`Unknown command "${command}".`);
    printHelp();
    process.exit(1);
  }

  const configPath = getFlagValue(argv, '--config');
  const useStripeMock = argv.includes('--stripe-mock') || !process.env.STRIPE_SECRET_KEY;
  const seedDemo = argv.includes('--seed-demo');

  const config = loadConfig(configPath);
  const dbPath =
    process.env.KEZAR_DB_PATH ?? path.join(os.homedir(), '.kezar', 'ledger.db');
  const ledger = new Ledger(dbPath);

  const connectorsMod = await import('../../connectors/src/index.js');
  const connectors = new Map<ConnectorName, Connector>();
  const secrets: string[] = [];

  let pgExecForSeed: { query: (sql: string) => Promise<unknown> } | null = null;

  if (config.connectors.postgres.enabled) {
    const dbUrl = process.env.DATABASE_URL;
    let pgExec;
    if (dbUrl && !dbUrl.startsWith('pglite://')) {
      secrets.push(dbUrl);
      pgExec = new connectorsMod.NodePgExecutor(dbUrl);
    } else {
      const pgliteDir =
        dbUrl && dbUrl.startsWith('pglite://') ? dbUrl.slice('pglite://'.length) : undefined;
      pgExec = new connectorsMod.PgliteExecutor(pgliteDir === 'memory' ? undefined : pgliteDir);
      const seedPath = path.resolve(process.cwd(), 'demo', 'seed.sql');
      try {
        const seedSql = readFileSync(seedPath, 'utf8');
        await pgExec.exec(seedSql);
      } catch {
        // ignore if demo/seed.sql missing or already seeded
      }
    }
    pgExecForSeed = pgExec;
    const pgConn = new connectorsMod.PostgresConnector(pgExec, {
      requireWhereClause: config.connectors.postgres.require_where_clause,
    });
    await pgConn.init();
    connectors.set('postgres', pgConn);
  }

  if (config.connectors.stripe.enabled) {
    let backend;
    if (!useStripeMock && process.env.STRIPE_SECRET_KEY) {
      secrets.push(process.env.STRIPE_SECRET_KEY);
      backend = new connectorsMod.LiveStripeBackend(process.env.STRIPE_SECRET_KEY);
    } else {
      const mock = new connectorsMod.MockStripeBackend();
      mock.seedCustomer({
        id: 'cus_demo_alice',
        email: 'alice@acme.io',
        name: 'Alice Vance',
        metadata: { pg_customer_id: 'cust_1' },
      });
      mock.seedCharge({
        id: 'ch_demo_142',
        customer: 'cus_demo_alice',
        amount: 14200,
        amount_refunded: 0,
        refunded: false,
        currency: 'usd',
        status: 'succeeded',
      });
      mock.seedCharge({
        id: 'ch_bob_75',
        customer: 'cus_demo_bob',
        amount: 7500,
        amount_refunded: 0,
        refunded: false,
        currency: 'usd',
        status: 'succeeded',
      });
      mock.seedCharge({
        id: 'ch_big_2000',
        customer: 'cus_demo_alice',
        amount: 200000,
        amount_refunded: 0,
        refunded: false,
        currency: 'usd',
        status: 'succeeded',
      });
      mock.seedSubscription({
        id: 'sub_stripe_demo',
        customer: 'cus_demo_alice',
        status: 'past_due',
        cancel_at_period_end: false,
        metadata: {},
      });
      backend = mock;
    }
    connectors.set('stripe', new connectorsMod.StripeConnector(backend));
  }

  if (config.connectors.email.enabled) {
    if (process.env.RESEND_API_KEY) secrets.push(process.env.RESEND_API_KEY);
    connectors.set(
      'email',
      new connectorsMod.EmailConnector(ledger, {
        mode: config.connectors.email.mode,
        resendApiKey: process.env.RESEND_API_KEY,
        fromAddress: process.env.KEZAR_EMAIL_FROM,
      }),
    );
  }

  if (config.connectors.http.enabled) {
    const httpConn = new connectorsMod.HttpConnector(config.connectors.http);
    secrets.push(...httpConn.getResolvedSecrets());
    connectors.set('http', httpConn);
  }

  if (config.connectors.mcp_upstream?.enabled) {
    const mcpConn = new connectorsMod.McpUpstreamConnector(config.connectors.mcp_upstream);
    secrets.push(...mcpConn.getResolvedSecrets());
    connectors.set('mcp_upstream', mcpConn);
  }

  if (config.notifications.webhook_url) {
    const hook = resolveEnvTemplate(config.notifications.webhook_url);
    if (hook.value.length >= 6) secrets.push(hook.value);
    secrets.push(...hook.secrets);
  }
  if (config.notifications.slack_signing_secret) {
    const sec = resolveEnvTemplate(config.notifications.slack_signing_secret);
    if (sec.value.length >= 6) secrets.push(sec.value);
    secrets.push(...sec.secrets);
  }

  if (config.team?.enabled) {
    for (const a of config.team.agents) {
      const r = resolveEnvTemplate(a.token);
      if (r.value.length >= 6) secrets.push(r.value);
      secrets.push(...r.secrets);
    }
    for (const rev of config.team.reviewers) {
      const r = resolveEnvTemplate(rev.token);
      if (r.value.length >= 6) secrets.push(r.value);
      secrets.push(...r.secrets);
    }
  }

  for (const envKey of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
    const val = process.env[envKey]?.trim();
    if (val && val.length >= 6) secrets.push(val);
  }

  const engine = new KezarEngine(ledger, config, connectors, secrets);
  let daemon;
  try {
    if (seedDemo && pgExecForSeed) {
      await seedSamplePrs(engine, pgExecForSeed);
    }
    daemon = await startDaemon(engine, config, {
      tokenPath: process.env.KEZAR_TOKEN_PATH?.trim() || undefined,
    });
  } catch (err) {
    for (const c of connectors.values()) {
      await c.close?.().catch(() => {});
    }
    ledger.close();
    throw err;
  }

  console.log(`Kezar daemon listening:`);
  console.log(`  API / SSE : ${daemon.apiUrl}`);
  console.log(`  Review UI : ${daemon.uiUrl}`);
  console.log(`  Token     : ${daemon.tokenPath}`);
  console.log(`  Stripe    : ${useStripeMock ? 'MockStripeBackend (--stripe-mock)' : 'LiveStripeBackend'}`);
  if (config.connectors.http.enabled) {
    console.log(`  HTTP      : ${config.connectors.http.endpoints.length} declarative endpoint(s)`);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await daemon.close();
    for (const c of connectors.values()) {
      await c.close?.();
    }
    ledger.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('cli.ts');
if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
