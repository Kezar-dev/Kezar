import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '@kezar/core';
import { PgliteExecutor } from '../pg-executor.js';
import { PostgresConnector } from '../postgres.js';

async function setupSeededDb(): Promise<PgliteExecutor> {
  const exec = new PgliteExecutor();
  await exec.exec(`
    CREATE TABLE customers (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      plan_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE refund_ledger (
      id SERIAL PRIMARY KEY,
      customer_id TEXT NOT NULL,
      stripe_refund_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL
    );
    CREATE TABLE no_pk_logs (
      msg TEXT NOT NULL
    );
    INSERT INTO customers (id, email, name) VALUES ('cust_1', 'alice@acme.io', 'Alice');
    INSERT INTO subscriptions (id, customer_id, plan_id, status) VALUES ('sub_42', 'cust_1', 'pro', 'past_due');
  `);
  return exec;
}

describe('PostgresConnector', () => {
  it('introspects primary keys and fails closed on writes to PK-less tables', async () => {
    const exec = await setupSeededDb();
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const schemaRes = await pg.invoke(
        { sessionId: 's1', seq: 1, priorOps: [], refPreviewLookup: {} },
        'pg_describe_schema',
        {},
      );
      const tables = schemaRes.virtualOutput.tables as Array<{ table: string; primary_keys: string[] }>;
      assert.ok(tables.some((t) => t.table === 'subscriptions' && t.primary_keys[0] === 'id'));

      await assert.rejects(
        () =>
          pg.invoke(
            { sessionId: 's1', seq: 2, priorOps: [], refPreviewLookup: {} },
            'pg_execute',
            { sql: "INSERT INTO no_pk_logs (msg) VALUES ('hi')" },
          ),
        /primary key/i,
      );
    } finally {
      await exec.close();
    }
  });

  it('supports zero-lock RYOW across INSERT, SELECT, and UPDATE while keeping live DB untouched until commitBatch', async () => {
    const exec = await setupSeededDb();
    const ledger = new Ledger(':memory:');
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const session = ledger.createSession('RYOW test');
      const refPreviewLookup: Record<string, unknown> = {};

      // Step 1: INSERT into refund_ledger (SERIAL PK)
      const insRes = await pg.invoke(
        { sessionId: session.id, seq: 1, priorOps: ledger.getStagedOps(session.id), refPreviewLookup },
        'pg_execute',
        {
          sql: 'INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ($1, $2, $3)',
          params: ['cust_1', 're_dummy', 14200],
        },
      );
      assert.ok(insRes.symbolicRefsProduced['$ref:pg.refund_ledger.step_1.id']);
      Object.assign(refPreviewLookup, insRes.symbolicRefsProduced);
      const op1 = ledger.appendStagedOp({
        session_id: session.id,
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: insRes.reversibilityTier,
        input_json: {
          sql: 'INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ($1, $2, $3)',
          params: ['cust_1', 're_dummy', 14200],
        },
        virtual_output_json: insRes.virtualOutput,
        symbolic_refs_produced_json: insRes.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: insRes.diff,
        policy_result_json: [],
      });

      // Step 2: SELECT sees staged insert via RYOW
      const selRes = await pg.invoke(
        { sessionId: session.id, seq: 2, priorOps: [op1], refPreviewLookup },
        'pg_query',
        { sql: 'SELECT id, amount_cents FROM refund_ledger WHERE id = $ref:pg.refund_ledger.step_1.id' },
      );
      const selRows = selRes.virtualOutput.rows as Array<Record<string, unknown>>;
      assert.equal(selRows.length, 1);
      assert.equal(selRows[0].amount_cents, 14200);

      // Live DB must still have 0 rows in refund_ledger!
      const liveCount = await exec.query('SELECT count(*)::int AS c FROM refund_ledger');
      assert.equal(liveCount.rows[0].c, 0);

      // Commit atomically via commitBatch
      const resolvedMap = new Map<string, Record<string, unknown>>();
      resolvedMap.set(op1.id, op1.input_json);
      const commitRes = await pg.commitBatch([op1], resolvedMap, session.id);
      assert.equal(commitRes.results.length, 1);

      const liveAfter = await exec.query('SELECT amount_cents FROM refund_ledger');
      assert.equal(liveAfter.rows.length, 1);
      assert.equal(liveAfter.rows[0].amount_cents, 14200);
    } finally {
      ledger.close();
      await exec.close();
    }
  });

  it('preserves original live pre-image on repeat UPDATE and detects out-of-band OCC conflict', async () => {
    const exec = await setupSeededDb();
    const ledger = new Ledger(':memory:');
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const session = ledger.createSession('OCC conflict test');
      const u1 = await pg.invoke(
        { sessionId: session.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'pg_execute',
        { sql: "UPDATE subscriptions SET status = 'trialing' WHERE id = 'sub_42'" },
      );
      for (const fp of u1.occSnapshots) {
        ledger.recordOccFingerprint({ session_id: session.id, connector: 'postgres', ...fp });
      }
      const op1 = ledger.appendStagedOp({
        session_id: session.id,
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: u1.reversibilityTier,
        input_json: { sql: "UPDATE subscriptions SET status = 'trialing' WHERE id = 'sub_42'" },
        virtual_output_json: u1.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: u1.diff,
        policy_result_json: [],
      });

      const u2 = await pg.invoke(
        { sessionId: session.id, seq: 2, priorOps: [op1], refPreviewLookup: {} },
        'pg_execute',
        { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'" },
      );
      for (const fp of u2.occSnapshots) {
        ledger.recordOccFingerprint({ session_id: session.id, connector: 'postgres', ...fp });
      }
      const fps = ledger.getOccFingerprints(session.id);
      assert.equal(fps.length, 1);
      assert.equal(fps[0].snapshot_json.status, 'past_due');

      // No conflict before drift
      assert.deepEqual(await pg.checkOcc(fps), []);

      // Out-of-band modification triggers OCC conflict
      await exec.query("UPDATE subscriptions SET plan_id = 'enterprise' WHERE id = 'sub_42'");
      const conflicts = await pg.checkOcc(fps);
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].actual?.plan_id, 'enterprise');
      assert.equal(conflicts[0].expected.plan_id, 'pro');
    } finally {
      ledger.close();
      await exec.close();
    }
  });

  it('snapshots R0 single-table SELECT rows for OCC while skipping aggregate queries, and supports Saga compensate()', async () => {
    const exec = await setupSeededDb();
    const ledger = new Ledger(':memory:');
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const s = ledger.createSession('R0 + compensate');
      const r0Single = await pg.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'pg_query',
        { sql: "SELECT id, email FROM customers WHERE id = 'cust_1'" },
      );
      assert.equal(r0Single.occSnapshots.length, 1);

      const r0Agg = await pg.invoke(
        { sessionId: s.id, seq: 2, priorOps: [], refPreviewLookup: {} },
        'pg_query',
        { sql: 'SELECT count(*)::int AS cnt FROM customers' },
      );
      assert.equal(r0Agg.occSnapshots.length, 0);

      // Commit an update then compensate it cleanly
      const upd = await pg.invoke(
        { sessionId: s.id, seq: 3, priorOps: [], refPreviewLookup: {} },
        'pg_execute',
        { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'" },
      );
      const opUpd = ledger.appendStagedOp({
        session_id: s.id,
        seq: 3,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: upd.reversibilityTier,
        input_json: { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'" },
        virtual_output_json: upd.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: upd.diff,
        policy_result_json: [],
      });
      await pg.commitBatch([opUpd], new Map([[opUpd.id, opUpd.input_json]]), s.id);
      assert.equal((await exec.query("SELECT status FROM subscriptions WHERE id = 'sub_42'")).rows[0].status, 'active');

      await pg.compensate(opUpd, s.id);
      assert.equal((await exec.query("SELECT status FROM subscriptions WHERE id = 'sub_42'")).rows[0].status, 'past_due');
    } finally {
      ledger.close();
      await exec.close();
    }
  });

  it('captures RETURNING diffs even with trailing -- comment, and does not poison OCC when INSERT is followed by UPDATE on same row', async () => {
    const exec = await setupSeededDb();
    const ledger = new Ledger(':memory:');
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const s = ledger.createSession('Insert then update + trailing comment');
      const ins = await pg.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'pg_execute',
        {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', 're_1', 1000) -- trailing note",
        },
      );
      assert.equal(ins.diff?.kind, 'postgres');
      assert.equal(ins.diff.rows.length, 1);

      const op1 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: ins.reversibilityTier,
        input_json: {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', 're_1', 1000) -- trailing note",
        },
        virtual_output_json: ins.virtualOutput,
        symbolic_refs_produced_json: ins.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: ins.diff,
        policy_result_json: [],
      });

      const upd = await pg.invoke(
        { sessionId: s.id, seq: 2, priorOps: [op1], refPreviewLookup: ins.symbolicRefsProduced },
        'pg_execute',
        {
          sql: 'UPDATE refund_ledger SET amount_cents = 2000 WHERE id = $ref:pg.refund_ledger.step_1.id -- another comment',
        },
      );
      assert.equal(upd.diff?.kind, 'postgres');
      assert.equal(upd.diff.rows.length, 1);
      // Staged-only row MUST NOT produce a live OCC fingerprint!
      assert.equal(upd.occSnapshots.length, 0);

      const op2 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 2,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: upd.reversibilityTier,
        input_json: {
          sql: 'UPDATE refund_ledger SET amount_cents = 2000 WHERE id = $ref:pg.refund_ledger.step_1.id -- another comment',
        },
        virtual_output_json: upd.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: ['$ref:pg.refund_ledger.step_1.id'],
        diff_json: upd.diff,
        policy_result_json: [],
      });

      assert.deepEqual(await pg.checkOcc(ledger.getOccFingerprints(s.id)), []);
      await pg.commitBatch(
        [op1, op2],
        new Map([
          [op1.id, op1.input_json],
          [op2.id, op2.input_json],
        ]),
        s.id,
      );
      const liveRows = await exec.query('SELECT amount_cents FROM refund_ledger');
      assert.equal(liveRows.rows.length, 1);
      assert.equal(liveRows.rows[0].amount_cents, 2000);
    } finally {
      ledger.close();
      await exec.close();
    }
  });

  it('substitutes nested JSONB $ref values in params[] and compensates multi-row updates by PK', async () => {
    const exec = await setupSeededDb();
    await exec.exec(`
      CREATE TABLE notes (id TEXT PRIMARY KEY, payload JSONB NOT NULL);
      INSERT INTO subscriptions (id, customer_id, plan_id, status) VALUES ('sub_43', 'cust_1', 'pro', 'trialing');
    `);
    const ledger = new Ledger(':memory:');
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const s = ledger.createSession('Nested JSONB ref + multi-row compensate');
      const ins = await pg.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'pg_execute',
        {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', 're_nested', 500)",
        },
      );
      const op1 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: ins.reversibilityTier,
        input_json: {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', 're_nested', 500)",
        },
        virtual_output_json: ins.virtualOutput,
        symbolic_refs_produced_json: ins.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: ins.diff,
        policy_result_json: [],
      });

      const noteSql = 'INSERT INTO notes (id, payload) VALUES ($1, $2::jsonb)';
      const noteParams = ['note_1', { ledger_id: '$ref:pg.refund_ledger.step_1.id', tag: 'vip' }];
      const insNote = await pg.invoke(
        { sessionId: s.id, seq: 2, priorOps: [op1], refPreviewLookup: ins.symbolicRefsProduced },
        'pg_execute',
        { sql: noteSql, params: noteParams },
      );
      const op2 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 2,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: insNote.reversibilityTier,
        input_json: { sql: noteSql, params: noteParams },
        virtual_output_json: insNote.virtualOutput,
        symbolic_refs_produced_json: insNote.symbolicRefsProduced,
        symbolic_refs_consumed_json: insNote.symbolicRefsConsumed ?? [],
        diff_json: insNote.diff,
        policy_result_json: [],
      });

      const multiUpd = await pg.invoke(
        { sessionId: s.id, seq: 3, priorOps: [op1, op2], refPreviewLookup: ins.symbolicRefsProduced },
        'pg_execute',
        { sql: "UPDATE subscriptions SET status = 'paused' WHERE customer_id = 'cust_1'" },
      );
      const op3 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 3,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: multiUpd.reversibilityTier,
        input_json: { sql: "UPDATE subscriptions SET status = 'paused' WHERE customer_id = 'cust_1'" },
        virtual_output_json: multiUpd.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: multiUpd.diff,
        policy_result_json: [],
      });

      const batchRes = await pg.commitBatch(
        [op1, op2, op3],
        new Map([
          [op1.id, op1.input_json],
          [op2.id, op2.input_json],
          [op3.id, op3.input_json],
        ]),
        s.id,
      );
      const noteRow = await exec.query("SELECT payload FROM notes WHERE id = 'note_1'");
      const expectedLiveId = Number(
        batchRes.results[0].producedRefs['$ref:pg.refund_ledger.step_1.id'],
      );
      assert.ok(expectedLiveId > 0);
      assert.equal(Number((noteRow.rows[0].payload as { ledger_id: unknown }).ledger_id), expectedLiveId);

      // Shuffle live_output_json pks/rows order to prove PK-based compensation still matches cleanly
      const op3Live = batchRes.results[2].liveOutput;
      const reversedOp3 = {
        ...op3,
        live_output_json: {
          ...op3Live,
          pks: [...(op3Live.pks as unknown[])].reverse(),
          rows: [...(op3Live.rows as unknown[])].reverse(),
        },
      };
      await pg.compensate(reversedOp3, s.id);
      const restored = await exec.query('SELECT id, status FROM subscriptions ORDER BY id');
      assert.deepEqual(restored.rows, [
        { id: 'sub_42', status: 'past_due' },
        { id: 'sub_43', status: 'trialing' },
      ]);
    } finally {
      ledger.close();
      await exec.close();
    }
  });

  it('captures pg_query OCC snapshots after prior writes (excluding staged inserts) and emits indexed multi-row INSERT $refs', async () => {
    const exec = await setupSeededDb();
    const ledger = new Ledger(':memory:');
    const pg = new PostgresConnector(exec);
    await pg.init();
    try {
      const s = ledger.createSession('Post-write OCC + multi-row insert refs');
      // 1. Multi-row INSERT into refund_ledger
      const multiIns = await pg.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'pg_execute',
        {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', 're_a', 100), ('cust_1', 're_b', 200)",
        },
      );
      assert.ok('$ref:pg.refund_ledger.step_1.id' in multiIns.symbolicRefsProduced);
      assert.ok('$ref:pg.refund_ledger.step_1.row_0_id' in multiIns.symbolicRefsProduced);
      assert.ok('$ref:pg.refund_ledger.step_1.row_1_id' in multiIns.symbolicRefsProduced);

      const op1 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: multiIns.reversibilityTier,
        input_json: {
          sql: "INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ('cust_1', 're_a', 100), ('cust_1', 're_b', 200)",
        },
        virtual_output_json: multiIns.virtualOutput,
        symbolic_refs_produced_json: multiIns.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: multiIns.diff,
        policy_result_json: [],
      });

      // 2. SELECT from untouched table subscriptions AFTER prior write -> MUST still capture OCC
      const readSub = await pg.invoke(
        { sessionId: s.id, seq: 2, priorOps: [op1], refPreviewLookup: multiIns.symbolicRefsProduced },
        'pg_query',
        { sql: "SELECT id, status FROM subscriptions WHERE id = 'sub_42'" },
      );
      assert.equal(readSub.occSnapshots.length, 1);
      assert.equal(readSub.occSnapshots[0].resource_key, 'public.subscriptions:{"id":"sub_42"}');

      // 3. SELECT from refund_ledger (which only has staged inserts) -> MUST NOT poison OCC
      const readInserted = await pg.invoke(
        { sessionId: s.id, seq: 3, priorOps: [op1], refPreviewLookup: multiIns.symbolicRefsProduced },
        'pg_query',
        { sql: 'SELECT id, amount_cents FROM refund_ledger' },
      );
      assert.equal((readInserted.virtualOutput.rows as unknown[]).length, 2);
      assert.equal(readInserted.occSnapshots.length, 0);

      // 4. Update row_1 using its indexed $ref token and commit both
      const updRow1 = await pg.invoke(
        { sessionId: s.id, seq: 4, priorOps: [op1], refPreviewLookup: multiIns.symbolicRefsProduced },
        'pg_execute',
        {
          sql: 'UPDATE refund_ledger SET amount_cents = 250 WHERE id = $ref:pg.refund_ledger.step_1.row_1_id',
        },
      );
      assert.equal(updRow1.diff?.kind, 'postgres');
      assert.equal(updRow1.diff.rows.length, 1);

      const op4 = ledger.appendStagedOp({
        session_id: s.id,
        seq: 4,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: updRow1.reversibilityTier,
        input_json: {
          sql: 'UPDATE refund_ledger SET amount_cents = 250 WHERE id = $ref:pg.refund_ledger.step_1.row_1_id',
        },
        virtual_output_json: updRow1.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: ['$ref:pg.refund_ledger.step_1.row_1_id'],
        diff_json: updRow1.diff,
        policy_result_json: [],
      });

      await pg.commitBatch(
        [op1, op4],
        new Map([
          [op1.id, op1.input_json],
          [op4.id, op4.input_json],
        ]),
        s.id,
      );
      const finalRows = await exec.query('SELECT stripe_refund_id, amount_cents FROM refund_ledger ORDER BY id');
      assert.deepEqual(finalRows.rows, [
        { stripe_refund_id: 're_a', amount_cents: 100 },
        { stripe_refund_id: 're_b', amount_cents: 250 },
      ]);
    } finally {
      ledger.close();
      await exec.close();
    }
  });
});
