import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  Ledger,
  loadConfig,
  KezarEngine,
  startDaemon,
  type Connector,
  type ConnectorName,
} from '@kezar/core';
import {
  EmailConnector,
  HttpConnector,
  LiveStripeBackend,
  MockStripeBackend,
  NodePgExecutor,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '@kezar/connectors';

function loadEnvFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && val && !process.env[key]) {
      process.env[key] = val;
    }
  }
}

const SANDBOX_SCHEMA_AND_SEED = `
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'pro'
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  billing_interval TEXT NOT NULL DEFAULT 'month'
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  plan_id TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sla_incidents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  eligible_tiers TEXT NOT NULL,
  credit_cents INTEGER NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS refund_ledger (
  id SERIAL PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  stripe_refund_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO plans (id, name, price_cents, billing_interval) VALUES
  ('enterprise_annual', 'Enterprise Annual', 14500, 'year'),
  ('pro_monthly', 'Pro Monthly', 7500, 'month'),
  ('pro_plus_monthly', 'Pro Plus Monthly', 14900, 'month'),
  ('starter_monthly', 'Starter Monthly', 4900, 'month'),
  ('enterprise_global', 'Enterprise Global', 150000, 'year')
ON CONFLICT (id) DO NOTHING;

INSERT INTO sla_incidents (id, title, eligible_tiers, credit_cents, active) VALUES
  ('inc_2026_12', 'Dec 2026 Enterprise API latency outage (4h)', 'enterprise', 20000, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO customers (id, email, name, tier) VALUES
  ('cust_1', 'alice@acme.io', 'Alice Vance', 'enterprise'),
  ('cust_2', 'bob@globex.io', 'Bob Mercer', 'pro'),
  ('cust_3', 'carla@initech.io', 'Carla Ortiz', 'pro'),
  ('cust_4', 'david@hooli.io', 'David Kim', 'starter'),
  ('cust_5', 'elena@soylent.io', 'Elena Rostova', 'enterprise')
ON CONFLICT (id) DO NOTHING;

INSERT INTO subscriptions (id, customer_id, plan_id, status) VALUES
  ('sub_42', 'cust_1', 'enterprise_annual', 'active'),
  ('sub_99', 'cust_2', 'pro_monthly', 'past_due'),
  ('sub_103', 'cust_3', 'pro_plus_monthly', 'active'),
  ('sub_104', 'cust_4', 'starter_monthly', 'past_due'),
  ('sub_105', 'cust_5', 'enterprise_global', 'active')
ON CONFLICT (id) DO NOTHING;
`;

async function main() {
  const cwd = process.cwd();
  const reset = process.argv.includes('--reset');
  const sandboxDir = path.join(cwd, '.kezar-sandbox');

  loadEnvFile(path.join(cwd, '.env.sandbox'));
  loadEnvFile(path.join(cwd, '.env'));

  if (reset && existsSync(sandboxDir)) {
    rmSync(sandboxDir, { recursive: true, force: true });
    console.log('Reset .kezar-sandbox/ state.');
  }
  mkdirSync(sandboxDir, { recursive: true });

  const dbPath = path.join(sandboxDir, 'ledger.db');
  const pgDataDir = path.join(sandboxDir, 'pgdata');
  const tokenPath = path.join(sandboxDir, 'daemon.token');

  // Local persistent-in-session CRM / Support Ticketing API for HTTP connector
  const tickets = new Map<string, { id: string; customer: string; status: string; refund_id: string | null }>([
    ['tkt_101', { id: 'tkt_101', customer: 'alice@acme.io', status: 'open', refund_id: null }],
    ['tkt_102', { id: 'tkt_102', customer: 'bob@globex.io', status: 'open', refund_id: null }],
    ['tkt_103', { id: 'tkt_103', customer: 'carla@initech.io', status: 'open', refund_id: null }],
    ['tkt_104', { id: 'tkt_104', customer: 'david@hooli.io', status: 'open', refund_id: null }],
    ['tkt_105', { id: 'tkt_105', customer: 'elena@soylent.io', status: 'open', refund_id: null }],
  ]);

  const crmServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const m = /^\/tickets\/([^/]+)$/.exec(url.pathname);
    if (!m) {
      res.writeHead(404);
      res.end();
      return;
    }
    const id = m[1];
    if (req.method === 'GET') {
      const t = tickets.get(id);
      if (!t) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(t));
      return;
    }
    if (req.method === 'PATCH') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const patch = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const existing = tickets.get(id) ?? { id, customer: '', status: 'open', refund_id: null };
      const updated = {
        ...existing,
        ...(typeof patch.status === 'string' ? { status: patch.status } : {}),
        ...(patch.refund_id !== undefined ? { refund_id: patch.refund_id as string | null } : {}),
      };
      tickets.set(id, updated);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(updated));
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise<void>((r) => crmServer.listen(0, '127.0.0.1', r));
  const crmPort = (crmServer.address() as { port: number }).port;
  const crmBaseUrl = `http://127.0.0.1:${crmPort}`;

  const config = loadConfig(path.join(cwd, 'kezar.yaml'));
  config.connectors.http = {
    enabled: true,
    allow_loopback: true,
    max_calls_per_session: 10,
    endpoints: [
      {
        name: 'get_ticket',
        description: 'Read support ticket in local sandbox CRM',
        method: 'GET',
        url: `${crmBaseUrl}/tickets/{{id}}`,
        reversibility_tier: 'R0',
        headers: {},
        occ_fields: ['status'],
        require_approval: false,
      },
      {
        name: 'update_ticket',
        description: 'Update support ticket in local sandbox CRM',
        method: 'PATCH',
        url: `${crmBaseUrl}/tickets/{{id}}`,
        read_before_url: `${crmBaseUrl}/tickets/{{id}}`,
        occ_fields: ['status'],
        reversibility_tier: 'R2',
        headers: { 'X-Service': 'kezar-sandbox' },
        compensate_url: `${crmBaseUrl}/tickets/{{id}}`,
        compensate_method: 'PATCH',
        require_approval: false,
      },
    ],
  };

  if (process.env.RESEND_API_KEY?.trim()) {
    config.connectors.email.mode = 'resend';
  }

  const ledger = new Ledger(dbPath);
  const secrets: string[] = [];
  for (const k of [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'STRIPE_SECRET_KEY',
    'RESEND_API_KEY',
    'DATABASE_URL',
    'KEZAR_SLACK_WEBHOOK_URL',
    'KEZAR_SLACK_SIGNING_SECRET',
  ]) {
    const v = process.env[k]?.trim();
    if (v && v.length >= 6) secrets.push(v);
  }

  // Postgres: DATABASE_URL or persistent embedded PGlite
  const useLivePg = Boolean(process.env.DATABASE_URL?.trim());
  const pgExec = useLivePg
    ? new NodePgExecutor(process.env.DATABASE_URL!.trim())
    : new PgliteExecutor(pgDataDir);
  await pgExec.exec(SANDBOX_SCHEMA_AND_SEED);
  const pgConn = new PostgresConnector(pgExec, {
    requireWhereClause: config.connectors.postgres.require_where_clause,
  });
  await pgConn.init();

  // Stripe: live STRIPE_SECRET_KEY (sk_test_...) or realistic local Stripe sandbox
  const useLiveStripe = Boolean(process.env.STRIPE_SECRET_KEY?.trim());
  let stripeBackend;
  if (useLiveStripe) {
    stripeBackend = new LiveStripeBackend(process.env.STRIPE_SECRET_KEY!.trim());
  } else {
    const mock = new MockStripeBackend();
    mock.seedCustomer({ id: 'cus_alice', email: 'alice@acme.io', name: 'Alice Vance', metadata: { pg_id: 'cust_1' } });
    mock.seedCustomer({ id: 'cus_bob', email: 'bob@globex.io', name: 'Bob Mercer', metadata: { pg_id: 'cust_2' } });
    mock.seedCustomer({ id: 'cus_carla', email: 'carla@initech.io', name: 'Carla Ortiz', metadata: { pg_id: 'cust_3' } });
    mock.seedCustomer({ id: 'cus_david', email: 'david@hooli.io', name: 'David Kim', metadata: { pg_id: 'cust_4' } });
    mock.seedCustomer({ id: 'cus_elena', email: 'elena@soylent.io', name: 'Elena Rostova', metadata: { pg_id: 'cust_5' } });

    // Alice: single $200.00 charge (NO duplicate — so fake double-charge claims get DENIED!)
    mock.seedCharge({
      id: 'ch_alice_200',
      customer: 'cus_alice',
      amount: 20000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    // Bob: TWO identical $75.00 charges (REAL duplicate charge — so duplicate-charge claims get APPROVED!)
    mock.seedCharge({
      id: 'ch_bob_75_a',
      customer: 'cus_bob',
      amount: 7500,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    mock.seedCharge({
      id: 'ch_bob_75_b',
      customer: 'cus_bob',
      amount: 7500,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    mock.seedCharge({
      id: 'ch_carla_149',
      customer: 'cus_carla',
      amount: 14900,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    mock.seedCharge({
      id: 'ch_david_49',
      customer: 'cus_david',
      amount: 4900,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    mock.seedCharge({
      id: 'ch_elena_1500',
      customer: 'cus_elena',
      amount: 150000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    stripeBackend = mock;
  }

  const connectors = new Map<ConnectorName, Connector>([
    ['postgres', pgConn],
    ['stripe', new StripeConnector(stripeBackend)],
    [
      'email',
      new EmailConnector(ledger, {
        mode: config.connectors.email.mode,
        resendApiKey: process.env.RESEND_API_KEY?.trim(),
        fromAddress: process.env.KEZAR_EMAIL_FROM?.trim(),
      }),
    ],
    ['http', new HttpConnector(config.connectors.http)],
  ]);

  const engine = new KezarEngine(ledger, config, connectors, secrets);
  const daemon = await startDaemon(engine, config, { tokenPath });

  const llmLabel = process.env.GEMINI_API_KEY?.trim()
    ? `Gemini LIVE (${process.env.KEZAR_AUTOPILOT_MODEL ?? 'gemini-3.5-flash-lite'})`
    : process.env.ANTHROPIC_API_KEY?.trim()
      ? `Anthropic LIVE (${process.env.KEZAR_AUTOPILOT_MODEL ?? 'claude-sonnet-4-20250514'})`
      : process.env.OPENAI_API_KEY?.trim()
        ? `OpenAI LIVE (${process.env.KEZAR_AUTOPILOT_MODEL ?? 'gpt-4o-mini'})`
        : 'Local $0 triage rules (paste GEMINI_API_KEY into .env.sandbox to enable Gemini)';

  console.log('\nKezar CEO Sandbox is live!');
  console.log(`  Dashboard : ${daemon.uiUrl}`);
  console.log(`  API       : ${daemon.apiUrl}`);
  console.log(`  Autopilot : ${llmLabel}`);
  console.log(`  Postgres  : ${useLivePg ? 'External DATABASE_URL' : `Persistent PGlite (${pgDataDir})`}`);
  console.log(`  Stripe    : ${useLiveStripe ? 'Live Stripe API (STRIPE_SECRET_KEY)' : 'Seeded Sandbox (Alice $200, Bob 2x$75 dup, Carla $149, David $49, Elena $1500)'}`);
  console.log(`  Email     : ${process.env.RESEND_API_KEY?.trim() ? 'Live Resend API' : 'Local Email Inbox Sink'}`);
  console.log(`  Slack     : ${config.notifications.webhook_url ? 'Live Slack Webhook enabled' : 'Not configured (add KEZAR_SLACK_WEBHOOK_URL to .env.sandbox)'}`);
  console.log(`  CRM API   : Local Mock CRM (${crmBaseUrl}, tickets tkt_101..tkt_105)`);
  console.log(`  State dir : ${sandboxDir} (pass --reset to wipe)\n`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await daemon.close();
    await pgConn.close();
    ledger.close();
    await new Promise<void>((r) => crmServer.close(() => r()));
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
