import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Ledger } from '../ledger.js';
import { loadConfig } from '../config.js';
import { KezarEngine } from '../engine.js';
import { KezarError, type Connector, type ConnectorName } from '../types.js';
import {
  EmailConnector,
  MockStripeBackend,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '../../../connectors/src/index.js';

async function createTestHarness(mode: 'review_required' | 'auto_merge_safe' = 'review_required') {
  const exec = new PgliteExecutor();
  await exec.exec(`
    CREATE TABLE customers (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE subscriptions (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE refund_ledger (id SERIAL PRIMARY KEY, customer_id TEXT NOT NULL, stripe_refund_id TEXT NOT NULL, amount_cents INTEGER NOT NULL);
    INSERT INTO customers (id, email, name) VALUES ('cust_1', 'alice@acme.io', 'Alice');
    INSERT INTO subscriptions (id, customer_id, plan_id, status) VALUES ('sub_42', 'cust_1', 'pro', 'past_due');
  `);

  const ledger = new Ledger(':memory:');
  const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
  config.mode = mode;

  const pg = new PostgresConnector(exec);
  await pg.init();

  const stripeBackend = new MockStripeBackend();
  stripeBackend.seedCustomer({ id: 'cus_1', email: 'alice@acme.io', name: 'Alice', metadata: {} });
  stripeBackend.seedCharge({
    id: 'ch_1',
    customer: 'cus_1',
    amount: 14200,
    amount_refunded: 0,
    refunded: false,
    currency: 'usd',
    status: 'succeeded',
  });
  stripeBackend.seedSubscription({
    id: 'sub_stripe_1',
    customer: 'cus_1',
    status: 'past_due',
    cancel_at_period_end: false,
    metadata: {},
  });

  const stripe = new StripeConnector(stripeBackend);
  const email = new EmailConnector(ledger, { mode: 'sink' });

  const connectors = new Map<ConnectorName, Connector>([
    ['postgres', pg],
    ['stripe', stripe],
    ['email', email],
  ]);

  const engine = new KezarEngine(ledger, config, connectors);

  return {
    exec,
    ledger,
    config,
    stripeBackend,
    pg,
    stripe,
    email,
    engine,
    async cleanup() {
      ledger.close();
      await exec.close();
    },
  };
}

describe('KezarEngine', () => {
  it('executes full multi-step $ref chain across Postgres, Stripe, and Email on 1-click merge', async () => {
    const h = await createTestHarness();
    try {
      const sess = h.engine.createSession('Billing fix');
      await h.engine.invoke(sess.id, 'postgres', 'pg_query', {
        sql: "SELECT id, status FROM subscriptions WHERE id = 'sub_42'",
      });
      await h.engine.invoke(sess.id, 'postgres', 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
      });
      await h.engine.invoke(sess.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_1',
        amount: 14200,
        reason: 'duplicate',
      });
      await h.engine.invoke(sess.id, 'postgres', 'pg_execute', {
        sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', $ref:stripe.refund.step_3.id, 14200)",
      });
      await h.engine.invoke(sess.id, 'email', 'email_send', {
        to: 'alice@acme.io',
        subject: 'Refund $142.00 confirmed',
        body_text: 'Your refund $ref:stripe.refund.step_3.id is complete.',
      });

      const submitted = await h.engine.submit(sess.id, 'Fix duplicate charge', 'Refunded $142 and reactivated sub.');
      assert.equal(submitted.session.status, 'READY_FOR_REVIEW');

      // Nothing committed yet
      assert.equal((await h.exec.query('SELECT count(*)::int AS c FROM refund_ledger')).rows[0].c, 0);
      assert.equal((await h.stripeBackend.getCharge('ch_1')).amount_refunded, 0);

      const merged = await h.engine.merge(sess.id);
      assert.equal(merged.session.status, 'MERGED');
      assert.equal(merged.delivered_emails.length, 1);

      const liveRefundId = merged.delivered_emails[0].body_text.match(/re_[a-z0-9]+/)?.[0];
      assert.ok(liveRefundId, 'Email body must contain resolved live Stripe refund ID');

      const pgLedger = await h.exec.query('SELECT stripe_refund_id, amount_cents FROM refund_ledger');
      assert.equal(pgLedger.rows.length, 1);
      assert.equal(pgLedger.rows[0].stripe_refund_id, liveRefundId);
      assert.equal((await h.stripeBackend.getCharge('ch_1')).amount_refunded, 14200);
    } finally {
      await h.cleanup();
    }
  });

  it('catches live OCC drift before commit with 0 writes and rejects concurrent duplicate merge with 409', async () => {
    const h = await createTestHarness();
    try {
      const sess = h.engine.createSession('OCC + double merge');
      await h.engine.invoke(sess.id, 'postgres', 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
      });
      await h.engine.invoke(sess.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_1',
        amount: 5000,
      });
      await h.engine.submit(sess.id, 'Update & refund', 'Test OCC');

      // Out-of-band Postgres mutation before merge
      await h.exec.query("UPDATE subscriptions SET plan_id = 'enterprise' WHERE id = 'sub_42'");

      const conflictDetail = await h.engine.merge(sess.id);
      assert.equal(conflictDetail.session.status, 'CONFLICT');
      assert.equal(conflictDetail.conflicts.length, 1);
      assert.equal((await h.stripeBackend.getCharge('ch_1')).amount_refunded, 0);

      // Clean session: verify concurrent double merge never double-executes Stripe refund
      const s2 = h.engine.createSession('Concurrent merge');
      await h.engine.invoke(s2.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_1',
        amount: 5000,
      });
      await h.engine.submit(s2.id, 'Single refund', 'Check CAS');

      const [rA, rB] = await Promise.allSettled([h.engine.merge(s2.id), h.engine.merge(s2.id)]);
      const fulfilled = [rA, rB].filter((r) => r.status === 'fulfilled');
      const rejected = [rA, rB].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(rejected[0].reason instanceof KezarError);
      assert.equal(rejected[0].reason.statusCode, 409);
      assert.equal((await h.stripeBackend.getCharge('ch_1')).amount_refunded, 5000);

      // invoke on non-OPEN session returns 409
      await assert.rejects(
        () =>
          h.engine.invoke(s2.id, 'postgres', 'pg_query', {
            sql: 'SELECT id FROM customers',
          }),
        (err: unknown) => err instanceof KezarError && err.statusCode === 409,
      );
    } finally {
      await h.cleanup();
    }
  });

  it('enforces R3-bounded LIFO Saga compensation: rolls back pre-R3 failure, stops at R3 boundary on post-R3 failure', async () => {
    // Case A: Pre-R3 failure -> Stripe R1 customer update rolled back when Tier 3 PG commit fails
    const hA = await createTestHarness();
    try {
      const sA = hA.engine.createSession('Pre-R3 failure rollback');
      await hA.engine.invoke(sA.id, 'stripe', 'stripe_update_customer', {
        customer_id: 'cus_1',
        fields: { email: 'new@acme.io' },
      });
      await hA.engine.invoke(sA.id, 'postgres', 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
      });
      await hA.engine.submit(sA.id, 'Pre-R3 rollback', 'Should rollback Stripe R1');

      // Force PG commitBatch to throw an unexpected error
      const origCommit = hA.pg.commitBatch.bind(hA.pg);
      hA.pg.commitBatch = async () => {
        throw new Error('Simulated PG transient deadlock');
      };
      const outA = await hA.engine.merge(sA.id);
      hA.pg.commitBatch = origCommit;

      assert.equal(outA.session.status, 'ROLLED_BACK');
      assert.equal((await hA.stripeBackend.getCustomer('cus_1')).email, 'alice@acme.io');
    } finally {
      await hA.cleanup();
    }

    // Case B: Post-R3 failure -> pre-R3 PG update stays committed, post-R3 PG insert compensated, status PARTIAL_FAILURE
    const hB = await createTestHarness();
    try {
      const sB = hB.engine.createSession('Post-R3 boundary');
      await hB.engine.invoke(sB.id, 'postgres', 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
      });
      await hB.engine.invoke(sB.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_1',
        amount: 5000,
      });
      await hB.engine.invoke(sB.id, 'postgres', 'pg_execute', {
        sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', $ref:stripe.refund.step_2.id, 5000)",
      });
      await hB.engine.invoke(sB.id, 'email', 'email_send', {
        to: 'alice@acme.io',
        subject: 'Refund',
        body_text: 'Refund $ref:stripe.refund.step_2.id sent',
      });
      await hB.engine.submit(sB.id, 'Post-R3 failure', 'Email fails after refund + ledger');

      // Force Email R4 to fail after Stripe R3 and post-R3 PG insert succeeded
      hB.email.commitBatch = async () => {
        throw new Error('SMTP/Resend outage');
      };

      const outB = await hB.engine.merge(sB.id);
      assert.equal(outB.session.status, 'PARTIAL_FAILURE');
      // Stripe R3 refund stayed executed
      assert.equal((await hB.stripeBackend.getCharge('ch_1')).amount_refunded, 5000);
      // Pre-R3 PG subscription update MUST remain 'active' (NOT reverted across R3 boundary!)
      assert.equal((await hB.exec.query("SELECT status FROM subscriptions WHERE id = 'sub_42'")).rows[0].status, 'active');
      // Post-R3 PG refund_ledger insert WAS compensated cleanly
      assert.equal((await hB.exec.query('SELECT count(*)::int AS c FROM refund_ledger')).rows[0].c, 0);
    } finally {
      await hB.cleanup();
    }
  });

  it('serializes concurrent invoke/submit calls cleanly and recovers from pre-flight checkOcc transient errors', async () => {
    const h = await createTestHarness();
    try {
      const s1 = h.engine.createSession('Concurrent invoke vs submit');
      const [inv1, inv2, subRes] = await Promise.allSettled([
        h.engine.invoke(s1.id, 'postgres', 'pg_execute', {
          sql: "UPDATE subscriptions SET status = 'trialing' WHERE id = 'sub_42'",
        }),
        h.engine.invoke(s1.id, 'stripe', 'stripe_create_refund', {
          charge: 'ch_1',
          amount: 1000,
        }),
        h.engine.submit(s1.id, 'Race submit', 'Should cleanly fence'),
      ]);
      assert.equal(inv1.status, 'fulfilled');
      assert.equal(inv2.status, 'fulfilled');
      assert.equal(subRes.status, 'fulfilled');
      const detail = h.engine.getSessionDetail(s1.id);
      assert.equal(detail.ops.length, 2);
      assert.deepEqual(detail.ops.map((o) => o.seq), [1, 2]);

      const s2 = h.engine.createSession('Transient OCC error');
      await h.engine.invoke(s2.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_1',
        amount: 2000,
      });
      await h.engine.submit(s2.id, 'Check OCC revert', 'Should not stick in COMMITTING');

      const origCheckOcc = h.stripe.checkOcc.bind(h.stripe);
      h.stripe.checkOcc = async () => {
        throw new Error('Stripe 503 transient outage');
      };
      await assert.rejects(() => h.engine.merge(s2.id), /503/);
      h.stripe.checkOcc = origCheckOcc;

      assert.equal(h.engine.getSessionDetail(s2.id).session.status, 'READY_FOR_REVIEW');
      const retry = await h.engine.merge(s2.id);
      assert.equal(retry.session.status, 'MERGED');
    } finally {
      await h.cleanup();
    }
  });

  it('rejects dangling $ref on invoke, supports non-mutating checkConflicts(), and supports inline editOp()', async () => {
    const h = await createTestHarness();
    try {
      const s = h.engine.createSession('Phase 1 engine features');
      await assert.rejects(
        () =>
          h.engine.invoke(s.id, 'email', 'email_send', {
            to: 'alice@acme.io',
            subject: 'Missing ref',
            body_text: 'Ref $ref:stripe.refund.step_99.id missing',
          }),
        (err: unknown) => err instanceof KezarError && err.code === 'UNRESOLVED_REF',
      );

      await h.engine.invoke(s.id, 'postgres', 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'",
      });
      await h.engine.invoke(s.id, 'email', 'email_send', {
        to: 'alice@acme.io',
        subject: 'Oops secret',
        body_text: 'Leak sk_live_secret_12345',
      });

      const sub = await h.engine.submit(s.id, 'Check edit & OCC', 'Blocked initially by secret pattern');
      assert.equal(sub.session.status, 'BLOCKED_BY_POLICY');

      // Pre-flight checkConflicts is non-mutating
      const occClean = await h.engine.checkConflicts(s.id);
      assert.equal(occClean.fingerprint_count, 1);
      assert.equal(occClean.conflicts.length, 0);

      // Edit the blocked email to remove secret -> flips status to READY_FOR_REVIEW
      const emailOp = h.engine.getSessionDetail(s.id).ops.find((o) => o.connector === 'email')!;
      const edited = await h.engine.editOp(s.id, emailOp.id, {
        subject: 'Clean confirmation',
        body_text: 'Your subscription is now active.',
      });
      assert.equal(edited.session.status, 'READY_FOR_REVIEW');
      assert.ok(edited.audit_events.some((e) => e.event_type === 'OP_EDITED'));

      // Drift live Postgres and check pre-flight OCC without changing session status
      await h.exec.query("UPDATE subscriptions SET plan_id = 'enterprise' WHERE id = 'sub_42'");
      const occDrift = await h.engine.checkConflicts(s.id);
      assert.equal(occDrift.conflicts.length, 1);
      assert.equal(h.engine.getSessionDetail(s.id).session.status, 'READY_FOR_REVIEW');
    } finally {
      await h.cleanup();
    }
  });

  it('enforces cryptographic SHA-256 approval-binding and rejects merge/approve on PLAN_HASH_MISMATCH', async () => {
    const h = await createTestHarness();
    try {
      const s = h.engine.createSession('Approval-binding test');
      await h.engine.invoke(s.id, 'email', 'email_send', {
        to: 'alice@acme.io',
        subject: 'Refund $55',
        body_text: 'Your $55 refund is ready.',
      });
      await h.engine.submit(s.id, 'Refund $55', 'Ready for review');

      const beforeEdit = h.engine.getSessionDetail(s.id);
      assert.ok(beforeEdit.plan_hash.startsWith('sha256:'));
      assert.equal(beforeEdit.plan_hash.length, 7 + 64);

      // Edit the staged email after the reviewer captured the original plan_hash
      const emailOp = beforeEdit.ops.find((o) => o.connector === 'email')!;
      const afterEdit = await h.engine.editOp(s.id, emailOp.id, {
        body_text: 'Your $550 refund is ready.',
      });
      assert.notEqual(afterEdit.plan_hash, beforeEdit.plan_hash);

      // Attempting to approve or merge using the stale pre-edit plan_hash must fail closed (409)
      await assert.rejects(
        () =>
          h.engine.approve(
            s.id,
            { type: 'human', id: 'rev_1', label: 'Reviewer', role: 'admin' },
            beforeEdit.plan_hash,
          ),
        (err: unknown) => (err as { code?: string; statusCode?: number }).code === 'PLAN_HASH_MISMATCH',
      );
      await assert.rejects(
        () => h.engine.merge(s.id, null, beforeEdit.plan_hash),
        (err: unknown) => (err as { code?: string; statusCode?: number }).code === 'PLAN_HASH_MISMATCH',
      );

      // Merging with the fresh, verified post-edit plan_hash succeeds cleanly and audits plan_hash
      const merged = await h.engine.merge(s.id, null, afterEdit.plan_hash);
      assert.equal(merged.session.status, 'MERGED');
      const mergedEvt = merged.audit_events.find((e) => e.event_type === 'PR_MERGED');
      assert.equal(mergedEvt?.payload_json.plan_hash, afterEdit.plan_hash);
    } finally {
      await h.cleanup();
    }
  });
});
