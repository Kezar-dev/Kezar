import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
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
  MockStripeBackend,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '../../../connectors/src/index.js';
import {
  executeToolCall,
  KezarClient,
  toAnthropicTools,
  toOpenAITools,
} from '../index.js';

describe('@kezar/sdk', () => {
  it('supports KezarClient, KezarSession, OpenAI/Anthropic adapters, inline editOp, and waitForResolution', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-sdk-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');

    const exec = new PgliteExecutor();
    await exec.exec(`
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE refund_ledger (id SERIAL PRIMARY KEY, stripe_refund_id TEXT NOT NULL, amount_cents INTEGER NOT NULL);
      INSERT INTO subscriptions (id, customer_id, status) VALUES ('sub_42', 'cust_1', 'past_due');
    `);

    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;

    const pg = new PostgresConnector(exec);
    await pg.init();
    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_sdk_1',
      customer: 'cus_1',
      amount: 14200,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const engine = new KezarEngine(
      ledger,
      config,
      new Map<ConnectorName, Connector>([
        ['postgres', pg],
        ['stripe', new StripeConnector(stripeBackend)],
        ['email', new EmailConnector(ledger, { mode: 'sink' })],
      ]),
    );

    const daemon = await startDaemon(engine, config, { tokenPath });
    try {
      const token = readFileSync(tokenPath, 'utf8').trim();
      const client = KezarClient.fromLocalDaemon({ apiUrl: daemon.apiUrl, token });
      assert.equal((await client.health()).ok, true);
      assert.equal((await client.configSummary()).mode, 'review_required');

      const openAiTools = toOpenAITools();
      const anthropicTools = toAnthropicTools();
      assert.ok(openAiTools.some((t) => t.function.name === 'stripe_create_refund'));
      assert.ok(anthropicTools.some((t) => t.name === 'http_call'));

      const session = await client.beginSession('SDK Test PR');
      await executeToolCall(session, 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
      });
      await session.stripeCreateRefund({ charge: 'ch_sdk_1', amount: 4200, reason: 'duplicate' });
      await session.pgExecute(
        'INSERT INTO refund_ledger (stripe_refund_id, amount_cents) VALUES ($ref:stripe.refund.step_2.id, 4200)',
      );
      await session.emailSend({
        to: 'alice@acme.io',
        subject: 'Original subject',
        body_text: 'Refund $ref:stripe.refund.step_2.id sent.',
      });

      const occBefore = await session.checkOcc();
      assert.equal(occBefore.conflicts.length, 0);

      const submitted = await session.submit('SDK PR', 'Refund $42 via SDK');
      assert.equal(submitted.session.status, 'READY_FOR_REVIEW');

      // Edit email before merge (plan_hash changes!)
      const detailBefore = await client.getSession(session.id);
      const emailOp = detailBefore.ops.find((o) => o.connector === 'email')!;
      const detailAfterEdit = await client.editOp(session.id, emailOp.id, {
        subject: 'Updated SDK Subject',
      });
      assert.notEqual(detailAfterEdit.plan_hash, detailBefore.plan_hash);

      // Merge with stale pre-edit hash must fail with PLAN_HASH_MISMATCH
      await assert.rejects(
        () => client.merge(session.id, detailBefore.plan_hash),
        (err: unknown) => (err as { code?: string }).code === 'PLAN_HASH_MISMATCH',
      );

      // Merge asynchronously with fresh plan_hash and await resolution
      setTimeout(() => {
        void client.merge(session.id, detailAfterEdit.plan_hash);
      }, 40);
      const resolved = await client.waitForResolution(session.id, { pollMs: 25, timeoutMs: 5000 });
      assert.equal(resolved.session.status, 'MERGED');
      assert.equal(resolved.delivered_emails[0].subject, 'Updated SDK Subject');
      assert.ok(/re_[a-z0-9]+/.test(resolved.delivered_emails[0].body_text));

      // Verify stats() and exportAudit()
      const stats = await client.stats();
      assert.equal(stats.merged_count, 1);
      assert.equal(stats.approved_refund_cents, 4200);

      const auditJson = await client.exportAudit({ format: 'json' });
      assert.equal(typeof auditJson, 'object');
      if (typeof auditJson !== 'string') {
        assert.ok(auditJson.bundle_sha256.startsWith('sha256:'));
        assert.equal(auditJson.sessions.length, 1);
      }
      const auditCsv = await client.exportAudit({ format: 'csv' });
      assert.equal(typeof auditCsv, 'string');
      assert.ok((auditCsv as string).includes('SDK PR'));
    } finally {
      await daemon.close();
      ledger.close();
      await exec.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
