import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { StagedOpRecord } from '../types.js';
import {
  buildExecutionDag,
  extractRefs,
  substituteRefs,
  UnresolvedRefError,
} from '../refs.js';

function makeOp(partial: Partial<StagedOpRecord> & Pick<StagedOpRecord, 'seq' | 'connector' | 'tool_name' | 'reversibility_tier'>): StagedOpRecord {
  return {
    id: `op_${partial.seq}`,
    session_id: 'sess_1',
    input_json: {},
    virtual_output_json: null,
    symbolic_refs_produced_json: {},
    symbolic_refs_consumed_json: [],
    diff_json: null,
    policy_result_json: [],
    commit_status: 'PENDING',
    live_output_json: null,
    compensated_at: null,
    created_at: '2026-11-28T00:00:00.000Z',
    ...partial,
  };
}

describe('refs & execution DAG', () => {
  it('extracts deduplicated $ref tokens recursively from nested inputs', () => {
    const refs = extractRefs({
      sql: 'INSERT INTO ledger (pg_id, refund_id) VALUES ($1, $2)',
      params: ['$ref:pg.orders.step_1.id', '$ref:stripe.refund.step_2.id'],
      meta: { copy: 'Refund $ref:stripe.refund.step_2.id complete' },
    });
    assert.deepEqual(refs, [
      '$ref:pg.orders.step_1.id',
      '$ref:stripe.refund.step_2.id',
    ]);
  });

  it('substitutes exact typed refs and interpolated string refs, and throws on missing refs', () => {
    const lookup = {
      '$ref:pg.orders.step_1.id': 42,
      '$ref:stripe.refund.step_2.id': 're_live_999',
    };
    const out = substituteRefs(
      {
        orderId: '$ref:pg.orders.step_1.id',
        body: 'Confirmed refund $ref:stripe.refund.step_2.id for you.',
        nested: [{ id: '$ref:stripe.refund.step_2.id' }],
      },
      lookup,
    );
    assert.equal(out.orderId, 42);
    assert.equal(out.body, 'Confirmed refund re_live_999 for you.');
    assert.equal(out.nested[0].id, 're_live_999');

    assert.throws(
      () => substituteRefs({ id: '$ref:stripe.refund.step_9.id' }, lookup),
      UnresolvedRefError,
    );
  });

  it('orders ops by reversibility tier while respecting $ref dependencies (PG post-R3 runs after Stripe R3)', () => {
    const ops: StagedOpRecord[] = [
      makeOp({
        seq: 1,
        connector: 'email',
        tool_name: 'email_send',
        reversibility_tier: 'R4',
        symbolic_refs_consumed_json: ['$ref:stripe.refund.step_2.id'],
      }),
      makeOp({
        seq: 2,
        connector: 'stripe',
        tool_name: 'stripe_create_refund',
        reversibility_tier: 'R3',
        symbolic_refs_produced_json: { '$ref:stripe.refund.step_2.id': 're_virt' },
      }),
      makeOp({
        seq: 3,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: 'R1',
        symbolic_refs_consumed_json: ['$ref:stripe.refund.step_2.id'],
      }),
      makeOp({
        seq: 4,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: 'R1',
      }),
      makeOp({
        seq: 5,
        connector: 'stripe',
        tool_name: 'stripe_update_customer',
        reversibility_tier: 'R1',
      }),
    ];

    const dag = buildExecutionDag(ops);
    assert.equal(dag.hasCycle, false);
    const ordered = dag.tieredOrder();
    assert.deepEqual(
      ordered.map((o) => o.seq),
      [5, 4, 2, 3, 1],
    );
  });

  it('detects dependency cycles cleanly', () => {
    const ops: StagedOpRecord[] = [
      makeOp({
        seq: 1,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: 'R1',
        symbolic_refs_consumed_json: ['$ref:stripe.refund.step_2.id'],
      }),
      makeOp({
        seq: 2,
        connector: 'stripe',
        tool_name: 'stripe_create_refund',
        reversibility_tier: 'R3',
        symbolic_refs_consumed_json: ['$ref:pg.orders.step_1.id'],
      }),
    ];

    const dag = buildExecutionDag(ops);
    assert.equal(dag.hasCycle, true);
    assert.throws(() => dag.tieredOrder(), /cycle/i);
  });
});
