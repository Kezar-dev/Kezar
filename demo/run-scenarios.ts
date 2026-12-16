import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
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
  MockStripeBackend,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '@kezar/connectors';
import { createKezarMcpServer, DaemonClient } from '@kezar/mcp-proxy';
import { KezarClient, toOpenAITools } from '@kezar/sdk';

async function connectMcp(apiUrl: string, tokenPath: string): Promise<Client> {
  const daemonClient = new DaemonClient({ apiUrl, tokenPath });
  const srv = createKezarMcpServer(daemonClient);
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'kezar-demo-agent', version: '0.1.0' });
  await Promise.all([srv.connect(sT), client.connect(cT)]);
  return client;
}

function parseToolText(res: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const text = (res.content as Array<{ text: string }>)[0]?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

async function main() {
  const keepAlive = process.argv.includes('--keep-alive');
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-demo-'));
  const tokenPath = path.join(tmpDir, 'daemon.token');

  // Local loopback mock CRM / Ticketing HTTP API for declarative HttpConnector demo
  const tickets = new Map<string, { id: string; status: string; refund_id: string | null }>([
    ['tkt_101', { id: 'tkt_101', status: 'open', refund_id: null }],
    ['tkt_102', { id: 'tkt_102', status: 'open', refund_id: null }],
  ]);

  const mockCrmServer = http.createServer(async (req, res) => {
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
      const existing = tickets.get(id) ?? { id, status: 'open', refund_id: null };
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
  await new Promise<void>((resolve) => mockCrmServer.listen(0, '127.0.0.1', resolve));
  const crmPort = (mockCrmServer.address() as { port: number }).port;
  const crmBaseUrl = `http://127.0.0.1:${crmPort}`;

  const exec = new PgliteExecutor();
  const seedSql = readFileSync(path.resolve(process.cwd(), 'demo', 'seed.sql'), 'utf8');
  await exec.exec(seedSql);

  const ledger = new Ledger(':memory:');
  const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
  if (!keepAlive) {
    config.security.daemon_port = 0;
    config.security.ui_port = 0;
  }
  config.connectors.http = {
    enabled: true,
    allow_loopback: true,
    max_calls_per_session: 5,
    endpoints: [
      {
        name: 'update_ticket',
        description: 'Resolve customer support ticket in internal CRM',
        method: 'PATCH',
        url: `${crmBaseUrl}/tickets/{{id}}`,
        read_before_url: `${crmBaseUrl}/tickets/{{id}}`,
        occ_fields: ['status'],
        reversibility_tier: 'R2',
        headers: { 'X-Service': 'kezar-demo' },
        compensate_url: `${crmBaseUrl}/tickets/{{id}}`,
        compensate_method: 'PATCH',
        require_approval: false,
      },
    ],
  };

  const pg = new PostgresConnector(exec);
  await pg.init();

  const stripeBackend = new MockStripeBackend();
  stripeBackend.seedCustomer({ id: 'cus_1', email: 'alice@acme.io', name: 'Alice Vance', metadata: {} });
  stripeBackend.seedCharge({
    id: 'ch_dup_142',
    customer: 'cus_1',
    amount: 14200,
    amount_refunded: 0,
    refunded: false,
    currency: 'usd',
    status: 'succeeded',
  });
  stripeBackend.seedCharge({
    id: 'ch_big_2000',
    customer: 'cus_1',
    amount: 200000,
    amount_refunded: 0,
    refunded: false,
    currency: 'usd',
    status: 'succeeded',
  });
  stripeBackend.seedCharge({
    id: 'ch_bob_75',
    customer: 'cus_2',
    amount: 7500,
    amount_refunded: 0,
    refunded: false,
    currency: 'usd',
    status: 'succeeded',
  });

  const stripe = new StripeConnector(stripeBackend);
  const email = new EmailConnector(ledger, { mode: 'sink' });
  const httpConn = new HttpConnector(config.connectors.http);

  const engine = new KezarEngine(
    ledger,
    config,
    new Map<ConnectorName, Connector>([
      ['postgres', pg],
      ['stripe', stripe],
      ['email', email],
      ['http', httpConn],
    ]),
  );

  const daemon = await startDaemon(engine, config, { tokenPath });
  console.log(`Kezar demo daemon running: API=${daemon.apiUrl} UI=${daemon.uiUrl}`);

  try {
    // --- Scenario 1: Multi-Step $ref Chain + Clean Merge (PG + Stripe + HTTP Webhook + Email) ---
    const mcp1 = await connectMcp(daemon.apiUrl, tokenPath);
    await mcp1.callTool({
      name: 'pg_query',
      arguments: { sql: "SELECT id, status, plan_id FROM subscriptions WHERE id = 'sub_42'" },
    });
    await mcp1.callTool({
      name: 'pg_execute',
      arguments: { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'" },
    });
    await mcp1.callTool({
      name: 'stripe_create_refund',
      arguments: { charge: 'ch_dup_142', amount: 14200, reason: 'duplicate' },
    });
    await mcp1.callTool({
      name: 'pg_execute',
      arguments: {
        sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', $ref:stripe.refund.step_3.id, 14200)",
      },
    });
    await mcp1.callTool({
      name: 'http_call',
      arguments: {
        endpoint: 'update_ticket',
        path_params: { id: 'tkt_101' },
        body: { status: 'resolved', refund_id: '$ref:stripe.refund.step_3.id' },
      },
    });
    await mcp1.callTool({
      name: 'email_send',
      arguments: {
        to: 'alice@acme.io',
        subject: 'Refund $142.00 confirmed',
        body_text: 'Hi Alice, your refund ($ref:stripe.refund.step_3.id) for $142.00 has been issued.',
      },
    });
    const sub1 = parseToolText(
      await mcp1.callTool({
        name: 'kezar_submit_pr',
        arguments: {
          title: 'Refund duplicate invoice ($142) & reactivate Alice',
          summary: 'Updates sub_42, refunds ch_dup_142, records ledger row, resolves CRM ticket, and emails Alice.',
        },
      }),
    );
    const s1Id = (sub1.session as { id: string }).id;
    const mergeResp1 = await fetch(`${daemon.apiUrl}/v1/sessions/${s1Id}/merge`, {
      method: 'POST',
      headers: { 'X-Kezar-Token': daemon.token },
    });
    assert.equal(mergeResp1.status, 200);
    const merged1 = (await mergeResp1.json()) as {
      session: { status: string };
      delivered_emails: Array<{ body_text: string }>;
    };
    assert.equal(merged1.session.status, 'MERGED');
    assert.equal(merged1.delivered_emails.length, 1);
    const liveRe = merged1.delivered_emails[0].body_text.match(/re_[a-z0-9]+/)?.[0];
    assert.ok(liveRe);
    const ledgerRows = await exec.query('SELECT stripe_refund_id FROM refund_ledger');
    assert.equal(ledgerRows.rows[0].stripe_refund_id, liveRe);
    assert.equal(tickets.get('tkt_101')?.status, 'resolved');
    assert.equal(tickets.get('tkt_101')?.refund_id, liveRe);
    await mcp1.close();
    console.log('PASS Scenario 1: Multi-step $ref chain merged atomically across PG + Stripe + HTTP + Email');

    // --- Scenario 2: Live OCC Drift + Pre-Flight Check + Conflict Block ---
    const mcp2 = await connectMcp(daemon.apiUrl, tokenPath);
    await mcp2.callTool({
      name: 'pg_execute',
      arguments: { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_99'" },
    });
    await mcp2.callTool({
      name: 'stripe_create_refund',
      arguments: { charge: 'ch_bob_75', amount: 7500 },
    });
    const sub2 = parseToolText(
      await mcp2.callTool({
        name: 'kezar_submit_pr',
        arguments: {
          title: 'Sync Bob subscription & refund $75',
          summary: 'Expected to hit OCC conflict from concurrent admin edit.',
        },
      }),
    );
    const s2Id = (sub2.session as { id: string }).id;

    // Out-of-band concurrent mutation
    await exec.query("UPDATE subscriptions SET plan_id = 'enterprise' WHERE id = 'sub_99'");

    // Pre-flight check-occ detects drift without mutating PR status
    const preCheckResp = await fetch(`${daemon.apiUrl}/v1/sessions/${s2Id}/check-occ`, {
      method: 'POST',
      headers: { 'X-Kezar-Token': daemon.token },
    });
    assert.equal(preCheckResp.status, 200);
    const preCheck = (await preCheckResp.json()) as { conflicts: unknown[] };
    assert.equal(preCheck.conflicts.length, 1);

    const mergeResp2 = await fetch(`${daemon.apiUrl}/v1/sessions/${s2Id}/merge`, {
      method: 'POST',
      headers: { 'X-Kezar-Token': daemon.token },
    });
    assert.equal(mergeResp2.status, 200);
    const conflict2 = (await mergeResp2.json()) as {
      session: { status: string };
      conflicts: unknown[];
    };
    assert.equal(conflict2.session.status, 'CONFLICT');
    assert.equal(conflict2.conflicts.length, 1);
    assert.equal((await stripeBackend.getCharge('ch_bob_75')).amount_refunded, 0);
    await mcp2.close();
    console.log('PASS Scenario 2: Pre-flight check-occ & merge OCC caught live drift with 0 writes');

    // --- Scenario 3: Rogue Agent Policy Block ---
    const mcp3 = await connectMcp(daemon.apiUrl, tokenPath);
    const badDelete = await mcp3.callTool({
      name: 'pg_execute',
      arguments: { sql: 'DELETE FROM customers' },
    });
    assert.equal(badDelete.isError, true);

    await mcp3.callTool({
      name: 'stripe_create_refund',
      arguments: { charge: 'ch_big_2000', amount: 120000, reason: 'requested_by_customer' },
    });
    const sub3 = parseToolText(
      await mcp3.callTool({
        name: 'kezar_submit_pr',
        arguments: {
          title: 'Rogue $1,200 refund request',
          summary: 'Exceeds $500 policy hard cap.',
        },
      }),
    );
    const s3Id = (sub3.session as { id: string }).id;
    assert.equal((sub3.session as { status: string }).status, 'BLOCKED_BY_POLICY');
    const mergeResp3 = await fetch(`${daemon.apiUrl}/v1/sessions/${s3Id}/merge`, {
      method: 'POST',
      headers: { 'X-Kezar-Token': daemon.token },
    });
    assert.equal(mergeResp3.status, 409);
    assert.equal((await stripeBackend.getCharge('ch_big_2000')).amount_refunded, 0);
    await mcp3.close();
    console.log('PASS Scenario 3: Rogue DELETE + over-cap refund blocked cleanly at $0 lost');

    // --- Scenario 4: @kezar/sdk + Human Inline Email Edit + Merge ---
    assert.ok(toOpenAITools().length >= 16);
    const sdkClient = KezarClient.fromLocalDaemon({
      apiUrl: daemon.apiUrl,
      token: daemon.token,
    });
    const sdkSess = await sdkClient.beginSession('SDK Customer Email Edit Flow');
    await sdkSess.pgExecute("UPDATE customers SET name = 'Alice V.' WHERE id = 'cust_1'");
    await sdkSess.emailSend({
      to: 'alice@acme.io',
      subject: 'Account update',
      body_text: 'Draft email from AI agent awaiting human polish.',
    });
    const sub4 = await sdkSess.submit('Polish customer note via SDK', 'Tests human inline email edit before merge.');
    assert.equal(sub4.session.status, 'READY_FOR_REVIEW');
    const detail4 = await sdkClient.getSession(sdkSess.id);
    const emailOp4 = detail4.ops.find((o) => o.connector === 'email')!;
    const edited4 = await sdkClient.editOp(sdkSess.id, emailOp4.id, {
      subject: 'Your profile has been updated',
      body_text: 'Hi Alice V., your account name has been updated cleanly.',
    });
    assert.ok(edited4.audit_events.some((e) => e.event_type === 'OP_EDITED'));
    const merged4 = await sdkClient.merge(sdkSess.id);
    assert.equal(merged4.session.status, 'MERGED');
    assert.equal(merged4.delivered_emails[0].subject, 'Your profile has been updated');
    console.log('PASS Scenario 4: @kezar/sdk + human inline email edit merged with OP_EDITED audit trail');

    if (keepAlive) {
      // Seed an extra READY_FOR_REVIEW PR spanning PG + Stripe + HTTP + Email for live interactive UI exploration
      const mcp4 = await connectMcp(daemon.apiUrl, tokenPath);
      await mcp4.callTool({
        name: 'pg_execute',
        arguments: { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_99'" },
      });
      await mcp4.callTool({
        name: 'stripe_create_refund',
        arguments: { charge: 'ch_bob_75', amount: 7500, reason: 'duplicate' },
      });
      await mcp4.callTool({
        name: 'pg_execute',
        arguments: {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_2', $ref:stripe.refund.step_2.id, 7500)",
        },
      });
      await mcp4.callTool({
        name: 'http_call',
        arguments: {
          endpoint: 'update_ticket',
          path_params: { id: 'tkt_102' },
          body: { status: 'resolved', refund_id: '$ref:stripe.refund.step_2.id' },
        },
      });
      await mcp4.callTool({
        name: 'email_send',
        arguments: {
          to: 'bob@globex.io',
          subject: 'Your $75.00 refund is ready',
          body_text: 'Hi Bob, refund $ref:stripe.refund.step_2.id has been processed and ticket tkt_102 is resolved.',
        },
      });
      await mcp4.callTool({
        name: 'kezar_submit_pr',
        arguments: {
          title: 'Ready to Merge: Bob duplicate charge ($75 + CRM Ticket)',
          summary: 'Inspect column diff, live OCC check, edit email inline, and click Merge PR.',
        },
      });
      await mcp4.close();
      console.log(`\nDemo UI live at ${daemon.uiUrl} (Ctrl+C to stop)`);
      await new Promise(() => {});
    }
  } finally {
    if (!keepAlive) {
      await daemon.close();
      ledger.close();
      await exec.close();
      await new Promise<void>((resolve) => mockCrmServer.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
