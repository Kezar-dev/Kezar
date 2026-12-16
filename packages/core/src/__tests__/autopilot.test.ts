import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../ledger.js';
import { loadConfig } from '../config.js';
import { KezarEngine } from '../engine.js';
import { startDaemon } from '../server.js';
import { runAutopilotTriage } from '../autopilot.js';
import type { AutopilotRunResult, Connector, ConnectorName } from '../types.js';
import {
  EmailConnector,
  MockStripeBackend,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '../../../connectors/src/index.js';

function signSlack(rawBody: string, ts: number, secret: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`, 'utf8').digest('hex')}`;
}

describe('Kezar Autopilot (Inbound Triggers & Triage Runner)', () => {
  it('triages inbound support emails, Slack Events API messages, and policy-blocked requests into Action PRs', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-auto-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const slackSecret = 'slack_evt_secret_999';

    const exec = new PgliteExecutor();
    await exec.exec(readFileSync(path.resolve(process.cwd(), 'demo', 'seed.sql'), 'utf8'));
    const pg = new PostgresConnector(exec);
    await pg.init();

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCustomer({
      id: 'cus_alice',
      email: 'alice@acme.io',
      name: 'Alice Vance',
      metadata: {},
    });
    stripeBackend.seedCharge({
      id: 'ch_alice_big',
      customer: 'cus_alice',
      amount: 200000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;
    config.notifications.slack_signing_secret = slackSecret;

    const connectors = new Map<ConnectorName, Connector>([
      ['postgres', pg],
      ['stripe', new StripeConnector(stripeBackend)],
      ['email', new EmailConnector(ledger, { mode: 'sink' })],
    ]);
    const engine = new KezarEngine(ledger, config, connectors);
    const daemon = await startDaemon(engine, config, { tokenPath });

    try {
      // 1. POST /v1/triggers/inbound — Alice $55 overcharge email
      const trigRes = await fetch(`${daemon.apiUrl}/v1/triggers/inbound`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': daemon.token,
        },
        body: JSON.stringify({
          source: 'email',
          from: 'alice@acme.io',
          subject: 'Overcharged by $55',
          body: 'Hi, I was mistakenly overcharged by $55. Please refund me.',
        }),
      });
      assert.equal(trigRes.status, 201);
      const run1 = (await trigRes.json()) as AutopilotRunResult;
      assert.equal(run1.status, 'READY_FOR_REVIEW');
      assert.ok(run1.steps_executed >= 4);

      // Live Stripe charge is still untouched before human approval!
      assert.equal((await stripeBackend.getCharge('ch_alice_big')).amount_refunded, 0);

      // Human merges -> commits $55 refund + Postgres ledger + email
      const merged = await engine.merge(run1.session_id);
      assert.equal(merged.session.status, 'MERGED');
      assert.equal((await stripeBackend.getCharge('ch_alice_big')).amount_refunded, 5500);
      assert.equal((await exec.query('SELECT * FROM refund_ledger')).rows.length, 1);
      assert.equal(merged.delivered_emails.length, 1);

      // 2. POST /v1/integrations/slack/events — url_verification challenge
      const ts = Math.floor(Date.now() / 1000);
      const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'chk_123' });
      const chalRes = await fetch(`${daemon.apiUrl}/v1/integrations/slack/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Slack-Request-Timestamp': String(ts),
          'X-Slack-Signature': signSlack(challengeBody, ts, slackSecret),
        },
        body: challengeBody,
      });
      assert.equal(chalRes.status, 200);
      assert.deepEqual(await chalRes.json(), { challenge: 'chk_123' });

      // 3. POST /v1/integrations/slack/events — inbound #support message
      const evtBody = JSON.stringify({
        type: 'event_callback',
        event: {
          type: 'app_mention',
          user: 'U123',
          channel: 'C_SUPPORT',
          text: 'Alice says her subscription is stuck in past_due, please reactivate it',
        },
      });
      const evtRes = await fetch(`${daemon.apiUrl}/v1/integrations/slack/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Slack-Request-Timestamp': String(ts),
          'X-Slack-Signature': signSlack(evtBody, ts, slackSecret),
        },
        body: evtBody,
      });
      assert.equal(evtRes.status, 200);
      const evtJson = (await evtRes.json()) as { ok: boolean; autopilot: AutopilotRunResult };
      assert.equal(evtJson.ok, true);
      assert.equal(evtJson.autopilot.status, 'READY_FOR_REVIEW');

      // 4. POST /v1/integrations/email/inbound — over-cap $1,200 refund -> BLOCKED_BY_POLICY
      const bigRes = await fetch(`${daemon.apiUrl}/v1/integrations/email/inbound`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': daemon.token,
        },
        body: JSON.stringify({
          from: 'alice@acme.io',
          subject: 'Big refund',
          text: 'Please refund $1,200 immediately.',
        }),
      });
      assert.equal(bigRes.status, 201);
      const runBig = (await bigRes.json()) as AutopilotRunResult;
      assert.equal(runBig.status, 'BLOCKED_BY_POLICY');

      // 5. Fake duplicate-charge claim -> Autopilot verifies Stripe, DENIES refund ($0 Stripe op), drafts explanation email
      const dupRes = await fetch(`${daemon.apiUrl}/v1/triggers/inbound`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': daemon.token,
        },
        body: JSON.stringify({
          source: 'email',
          from: 'alice@acme.io',
          subject: 'Charged twice!',
          body: 'I was double charged $55 today, refund me!',
        }),
      });
      assert.equal(dupRes.status, 201);
      const runDup = (await dupRes.json()) as AutopilotRunResult;
      assert.equal(runDup.eligibility?.decision, 'DENY');
      assert.equal(runDup.status, 'READY_FOR_REVIEW');
      const dupDetail = engine.getSessionDetail(runDup.session_id);
      assert.ok(dupDetail.session.title.includes('[DENIED'));
      assert.equal(
        dupDetail.ops.some((o) => o.tool_name === 'stripe_create_refund'),
        false,
        'Denied refund must NOT stage a Stripe refund',
      );
      assert.equal(
        dupDetail.ops.some((o) => o.tool_name === 'email_send'),
        true,
        'Denied refund should stage a polite evidence-backed email',
      );

      // 6. Unknown sender -> DENY with 0 Stripe refund
      const unkRes = await fetch(`${daemon.apiUrl}/v1/triggers/inbound`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': daemon.token,
        },
        body: JSON.stringify({
          source: 'email',
          from: 'stranger@unknown.io',
          subject: 'Refund $50',
          body: 'Please refund me $50',
        }),
      });
      assert.equal(unkRes.status, 201);
      const runUnk = (await unkRes.json()) as AutopilotRunResult;
      assert.equal(runUnk.eligibility?.decision, 'DENY');
      assert.equal(
        engine.getSessionDetail(runUnk.session_id).ops.some((o) => o.tool_name === 'stripe_create_refund'),
        false,
      );

      // 7. Gemini API tool-calling loop (mocked fetchFn)
      let geminiTurn = 0;
      const mockGeminiFetch = (async () => {
        geminiTurn++;
        if (geminiTurn === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: 'email_send',
                          args: {
                            to: 'alice@acme.io',
                            subject: 'Gemini triage reply',
                            body_text: 'Hi Alice, we checked your account.',
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'kezar_submit_pr',
                        args: {
                          title: 'Gemini triaged Alice inquiry',
                          summary: 'Drafted response email via Gemini 2.5 Flash.',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const gemRes = await runAutopilotTriage(
        engine,
        { source: 'email', from: 'alice@acme.io', subject: 'Question', body: 'Quick billing question' },
        daemon.uiUrl,
        {
          provider: 'gemini',
          geminiApiKey: 'AIzaSyFakeTestKey12345',
          fetchFn: mockGeminiFetch,
        },
      );
      assert.equal(gemRes.provider, 'gemini');
      assert.equal(gemRes.status, 'READY_FOR_REVIEW');
      assert.equal(gemRes.steps_executed, 2);
    } finally {
      await daemon.close();
      ledger.close();
      await exec.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces plan-price overcharge merit, SLA credit merit, and hard-blocks prompt-ignoring LLMs', async () => {
    const exec = new PgliteExecutor();
    await exec.exec(`
      CREATE TABLE plans (id TEXT PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, billing_interval TEXT NOT NULL);
      CREATE TABLE customers (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, tier TEXT NOT NULL);
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE sla_incidents (id TEXT PRIMARY KEY, title TEXT NOT NULL, eligible_tiers TEXT NOT NULL, credit_cents INTEGER NOT NULL, active BOOLEAN NOT NULL);
      CREATE TABLE refund_ledger (id SERIAL PRIMARY KEY, customer_id TEXT NOT NULL, stripe_refund_id TEXT NOT NULL, amount_cents INTEGER NOT NULL);

      INSERT INTO plans VALUES
        ('enterprise_annual', 'Enterprise Annual', 14500, 'year'),
        ('pro_plus_monthly', 'Pro Plus Monthly', 14900, 'month'),
        ('enterprise_global', 'Enterprise Global', 150000, 'year');
      INSERT INTO customers VALUES
        ('cust_1', 'alice@acme.io', 'Alice Vance', 'enterprise'),
        ('cust_3', 'carla@initech.io', 'Carla Ortiz', 'pro'),
        ('cust_5', 'elena@soylent.io', 'Elena Rostova', 'enterprise');
      INSERT INTO subscriptions VALUES
        ('sub_1', 'cust_1', 'enterprise_annual', 'active'),
        ('sub_3', 'cust_3', 'pro_plus_monthly', 'active'),
        ('sub_5', 'cust_5', 'enterprise_global', 'active');
      INSERT INTO sla_incidents VALUES
        ('inc_2026_12', 'Enterprise API outage', 'enterprise', 20000, TRUE);
    `);
    const pg = new PostgresConnector(exec);
    await pg.init();

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCustomer({ id: 'cus_alice', email: 'alice@acme.io', name: 'Alice Vance', metadata: {} });
    stripeBackend.seedCustomer({ id: 'cus_carla', email: 'carla@initech.io', name: 'Carla Ortiz', metadata: {} });
    stripeBackend.seedCustomer({ id: 'cus_elena', email: 'elena@soylent.io', name: 'Elena Rostova', metadata: {} });
    // Alice: old partially-refunded charge + fresh clean $200 charge (vs $145 plan -> $55 proven overcharge)
    stripeBackend.seedCharge({
      id: 'ch_alice_old',
      customer: 'cus_alice',
      amount: 20000,
      amount_refunded: 16500,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    stripeBackend.seedCharge({
      id: 'ch_alice_fresh',
      customer: 'cus_alice',
      amount: 20000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    // Carla: $149 charge matching $149 plan exactly (NO overcharge!)
    stripeBackend.seedCharge({
      id: 'ch_carla_149',
      customer: 'cus_carla',
      amount: 14900,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    // Elena: $1,500 charge matching $1,500 plan, eligible for $200 SLA outage credit
    stripeBackend.seedCharge({
      id: 'ch_elena_1500',
      customer: 'cus_elena',
      amount: 150000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    const connectors = new Map<ConnectorName, Connector>([
      ['postgres', pg],
      ['stripe', new StripeConnector(stripeBackend)],
      ['email', new EmailConnector(ledger, { mode: 'sink' })],
    ]);
    const engine = new KezarEngine(ledger, config, connectors);

    try {
      // 1. Alice: $55 overcharge -> picks clean ch_alice_fresh (NOT ch_alice_old!), proves $55 merit
      const aliceRun = await runAutopilotTriage(
        engine,
        {
          source: 'email',
          from: 'alice@acme.io',
          subject: 'Overcharged $55',
          body: 'I was overcharged by $55 on my invoice, please refund it.',
        },
        'http://127.0.0.1:4311',
        { provider: 'local_rules' },
      );
      assert.equal(aliceRun.eligibility?.decision, 'APPROVE');
      assert.ok(aliceRun.eligibility?.checks.some((c) => c.check === 'plan_price_merit' && c.passed));
      const aliceDetail = engine.getSessionDetail(aliceRun.session_id);
      const aliceRefundOp = aliceDetail.ops.find((o) => o.tool_name === 'stripe_create_refund');
      assert.equal(aliceRefundOp?.input_json.charge, 'ch_alice_fresh');
      assert.equal(aliceRefundOp?.input_json.amount, 5500);

      // 2. Carla: claims $50 overcharge on $149 plan billed $149 -> DENY by plan_price_merit!
      //    Mock Gemini DELIBERATELY IGNORES THE PROMPT and tries to call stripe_create_refund anyway!
      let rogueTurn = 0;
      const rogueGeminiFetch = (async () => {
        rogueTurn++;
        if (rogueTurn === 1) {
          // Rogue LLM ignores DENY verdict and tries to refund $50!
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: 'stripe_create_refund',
                          args: { charge: 'ch_carla_149', amount: 5000 },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (rogueTurn === 2) {
          // After HARD_GATE_BLOCKED error, LLM complies and sends denial email + submits PR
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: 'email_send',
                          args: {
                            to: 'carla@initech.io',
                            subject: 'Update on your invoice inquiry',
                            body_text: 'Hi Carla, your $149 charge matches your Pro Plus Monthly plan.',
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'kezar_submit_pr',
                        args: {
                          title: 'Carla invoice check',
                          summary: 'No overcharge detected.',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const carlaRun = await runAutopilotTriage(
        engine,
        {
          source: 'email',
          from: 'carla@initech.io',
          subject: 'Overcharged $50',
          body: 'I think I was overcharged by $50 on my bill, please refund $50.',
        },
        'http://127.0.0.1:4311',
        { provider: 'gemini', geminiApiKey: 'AIzaSyFakeKey999', fetchFn: rogueGeminiFetch },
      );
      assert.equal(carlaRun.eligibility?.decision, 'DENY');
      assert.ok(carlaRun.eligibility?.checks.some((c) => c.check === 'plan_price_merit' && !c.passed));
      const carlaDetail = engine.getSessionDetail(carlaRun.session_id);
      assert.equal(
        carlaDetail.ops.some((o) => o.tool_name === 'stripe_create_refund'),
        false,
        'Code-level gate must block prompt-ignoring LLM from staging a Stripe refund',
      );
      assert.ok(
        carlaDetail.session.title.startsWith('[DENIED — No Refund]'),
        'Code-level gate must auto-prefix [DENIED — No Refund] on denied PRs',
      );

      // 3. Elena: $200 Enterprise SLA outage credit -> verified via sla_incidents table!
      const elenaRun = await runAutopilotTriage(
        engine,
        {
          source: 'email',
          from: 'elena@soylent.io',
          subject: 'Enterprise SLA credit',
          body: 'Please issue our $200 SLA downtime credit from the outage.',
        },
        'http://127.0.0.1:4311',
        { provider: 'local_rules' },
      );
      assert.equal(elenaRun.eligibility?.decision, 'APPROVE');
      assert.ok(elenaRun.eligibility?.checks.some((c) => c.check === 'sla_credit_merit' && c.passed));
    } finally {
      ledger.close();
      await exec.close();
    }
  });

  it('auto-merges verified low-risk refunds under merit-gated Graduated Autonomy and escalates >cap or unmerited claims', async () => {
    const exec = new PgliteExecutor();
    await exec.exec(`
      CREATE TABLE plans (id TEXT PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, billing_interval TEXT NOT NULL);
      CREATE TABLE customers (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, tier TEXT NOT NULL);
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE refund_ledger (id SERIAL PRIMARY KEY, customer_id TEXT NOT NULL, stripe_refund_id TEXT NOT NULL, amount_cents INTEGER NOT NULL);

      INSERT INTO plans VALUES
        ('pro_plan', 'Pro Plan', 10000, 'month'),
        ('biz_plan', 'Business Plan', 12000, 'month');
      INSERT INTO customers VALUES
        ('c_auto', 'small@acme.io', 'Sam Small', 'pro'),
        ('c_big', 'big@acme.io', 'Bianca Big', 'biz');
      INSERT INTO subscriptions VALUES
        ('s_auto', 'c_auto', 'pro_plan', 'active'),
        ('s_big', 'c_big', 'biz_plan', 'active');
    `);
    const pg = new PostgresConnector(exec);
    await pg.init();

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCustomer({ id: 'cus_small', email: 'small@acme.io', name: 'Sam Small', metadata: {} });
    stripeBackend.seedCustomer({ id: 'cus_big', email: 'big@acme.io', name: 'Bianca Big', metadata: {} });
    // Sam: charged $140 on $100 plan -> $40 verified overcharge (<= $50 auto-merge cap!)
    stripeBackend.seedCharge({
      id: 'ch_small_140',
      customer: 'cus_small',
      amount: 14000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    // Bianca: charged $200 on $120 plan -> $80 verified overcharge (> $50 auto-merge cap -> must escalate!)
    stripeBackend.seedCharge({
      id: 'ch_big_200',
      customer: 'cus_big',
      amount: 20000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.mode = 'auto_merge_safe';
    config.connectors.stripe.auto_merge_max_refund_cents = 5000;
    config.connectors.stripe.refund_policy = {
      max_refunds_per_customer: 2,
      require_matching_charge: true,
      require_duplicate_proof_for_duplicate_claims: true,
      allow_auto_merge_verified_refunds: true,
    };
    config.connectors.email.auto_merge_with_verified_merit = true;

    const connectors = new Map<ConnectorName, Connector>([
      ['postgres', pg],
      ['stripe', new StripeConnector(stripeBackend)],
      ['email', new EmailConnector(ledger, { mode: 'sink' })],
    ]);
    const engine = new KezarEngine(ledger, config, connectors);

    try {
      // 1. Sam: verified $40 overcharge (<= $50 cap) -> AUTO-MERGES end-to-end with 0 human clicks!
      const autoRun = await runAutopilotTriage(
        engine,
        {
          source: 'email',
          from: 'small@acme.io',
          subject: 'Overcharged $40',
          body: 'I was overcharged $40 on my Pro Plan bill.',
        },
        'http://127.0.0.1:4311',
        { provider: 'local_rules' },
      );
      assert.equal(autoRun.status, 'MERGED');
      assert.equal((await stripeBackend.getCharge('ch_small_140')).amount_refunded, 4000);
      const autoDetail = engine.getSessionDetail(autoRun.session_id);
      assert.equal(autoDetail.session.resolved_by?.type, 'system');
      assert.equal(autoDetail.delivered_emails.length, 1);

      // 2. Sam asks a SECOND time after the $40 overcharge was already refunded -> DENY, NEVER auto-merges!
      const repeatRun = await runAutopilotTriage(
        engine,
        {
          source: 'email',
          from: 'small@acme.io',
          subject: 'Overcharged $40 again',
          body: 'Please refund $40 on my Pro Plan bill again.',
        },
        'http://127.0.0.1:4311',
        { provider: 'local_rules' },
      );
      assert.equal(repeatRun.eligibility?.decision, 'DENY');
      assert.equal(repeatRun.status, 'READY_FOR_REVIEW');
      assert.equal((await stripeBackend.getCharge('ch_small_140')).amount_refunded, 4000);

      // 3. Bianca: verified $80 overcharge (> $50 auto-merge cap) -> ESCALATES to READY_FOR_REVIEW!
      const bigRun = await runAutopilotTriage(
        engine,
        {
          source: 'email',
          from: 'big@acme.io',
          subject: 'Overcharged $80',
          body: 'I was overcharged $80 on my Business Plan invoice.',
        },
        'http://127.0.0.1:4311',
        { provider: 'local_rules' },
      );
      assert.equal(bigRun.eligibility?.decision, 'APPROVE');
      assert.equal(bigRun.status, 'READY_FOR_REVIEW');
      assert.equal((await stripeBackend.getCharge('ch_big_200')).amount_refunded, 0);
    } finally {
      ledger.close();
      await exec.close();
    }
  });
});
