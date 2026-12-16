import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../ledger.js';

describe('Ledger', () => {
  it('creates sessions, stages ops, records audit events, and retrieves them cleanly', () => {
    const ledger = new Ledger(':memory:');
    try {
      const session = ledger.createSession('Fix billing duplicate');
      assert.ok(session.id.startsWith('sess_'));
      assert.equal(session.status, 'OPEN');

      const op = ledger.appendStagedOp({
        session_id: session.id,
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: 'R1',
        input_json: { sql: 'UPDATE subscriptions SET status = $1 WHERE id = $2', params: ['active', 'sub_1'] },
        virtual_output_json: { rows_affected: 1 },
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: {
          kind: 'postgres',
          table: 'public.subscriptions',
          operation: 'update',
          rows: [{ pk: { id: 'sub_1' }, before: { status: 'past_due' }, after: { status: 'active' }, changed_columns: ['status'] }],
        },
        policy_result_json: [],
      });

      assert.ok(op.id.startsWith('op_'));
      assert.equal(op.commit_status, 'PENDING');
      assert.equal(ledger.getStagedOps(session.id).length, 1);

      ledger.appendAuditEvent(session.id, 'OP_STAGED', { op_id: op.id });
      const events = ledger.getAuditEvents(session.id);
      assert.equal(events.length, 1);
      assert.equal(events[0].event_type, 'OP_STAGED');
    } finally {
      ledger.close();
    }
  });

  it('enforces atomic transitionSessionStatus so concurrent merges cannot both win', () => {
    const ledger = new Ledger(':memory:');
    try {
      const s = ledger.createSession('Concurrent merge guard');
      assert.equal(ledger.transitionSessionStatus(s.id, ['OPEN'], 'READY_FOR_REVIEW', { policy_verdict: 'REQUIRE_APPROVAL' }), true);

      const firstMerge = ledger.transitionSessionStatus(s.id, ['READY_FOR_REVIEW', 'AUTO_APPROVED'], 'COMMITTING');
      const secondMerge = ledger.transitionSessionStatus(s.id, ['READY_FOR_REVIEW', 'AUTO_APPROVED'], 'COMMITTING');

      assert.equal(firstMerge, true);
      assert.equal(secondMerge, false);
      assert.equal(ledger.getSession(s.id)?.status, 'COMMITTING');
    } finally {
      ledger.close();
    }
  });

  it('preserves the original live pre-image when recording duplicate OCC fingerprints for the same PK', () => {
    const ledger = new Ledger(':memory:');
    try {
      const s = ledger.createSession('Repeat PK mutation');
      ledger.recordOccFingerprint({
        session_id: s.id,
        connector: 'postgres',
        resource_type: 'pg_row',
        resource_key: 'public.subscriptions:{"id":"sub_42"}',
        fingerprint_hash: 'hash_v1_live',
        snapshot_json: { id: 'sub_42', status: 'past_due', xmin: '101' },
      });

      ledger.recordOccFingerprint({
        session_id: s.id,
        connector: 'postgres',
        resource_type: 'pg_row',
        resource_key: 'public.subscriptions:{"id":"sub_42"}',
        fingerprint_hash: 'hash_v2_intermediate',
        snapshot_json: { id: 'sub_42', status: 'trialing', xmin: '102' },
      });

      const fps = ledger.getOccFingerprints(s.id);
      assert.equal(fps.length, 1);
      assert.equal(fps[0].fingerprint_hash, 'hash_v1_live');
      assert.equal(fps[0].snapshot_json.status, 'past_due');
    } finally {
      ledger.close();
    }
  });
});
