import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { evaluateSessionPolicy } from '../policy.js';
import type { StagedOpRecord } from '../types.js';

function baseConfig() {
  return loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
}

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

describe('policy engine', () => {
  it('blocks Postgres DELETE when forbid_delete is true and blocks > max_rows_affected', () => {
    const cfg = baseConfig();
    const delOp = makeOp({
      seq: 1,
      connector: 'postgres',
      tool_name: 'pg_execute',
      reversibility_tier: 'R2',
      diff_json: {
        kind: 'postgres',
        table: 'public.customers',
        operation: 'delete',
        rows: [{ pk: { id: 'c_1' }, before: { id: 'c_1' }, after: null, changed_columns: [] }],
      },
    });
    const resDel = evaluateSessionPolicy([delOp], cfg);
    assert.equal(resDel.verdict, 'BLOCK');
    assert.equal(resDel.autoMergeEligible, false);

    const bigRows = Array.from({ length: 51 }, (_, i) => ({
      pk: { id: i + 1 },
      before: { status: 'a' },
      after: { status: 'b' },
      changed_columns: ['status'],
    }));
    const bigOp = makeOp({
      seq: 1,
      connector: 'postgres',
      tool_name: 'pg_execute',
      reversibility_tier: 'R1',
      diff_json: {
        kind: 'postgres',
        table: 'public.subscriptions',
        operation: 'update',
        rows: bigRows,
      },
    });
    const resBig = evaluateSessionPolicy([bigOp], cfg);
    assert.equal(resBig.verdict, 'BLOCK');
  });

  it('tracks cumulative Stripe refunds across multiple ops against max_total_refund_cents', () => {
    const cfg = baseConfig();
    const r1 = makeOp({
      seq: 1,
      connector: 'stripe',
      tool_name: 'stripe_create_refund',
      reversibility_tier: 'R3',
      diff_json: {
        kind: 'stripe',
        action: 'refund',
        resource_id: 'ch_1',
        amount_delta_cents: -30000,
        before: { amount_refunded: 0 },
        after: { amount_refunded: 30000 },
      },
    });
    const r2 = makeOp({
      seq: 2,
      connector: 'stripe',
      tool_name: 'stripe_create_refund',
      reversibility_tier: 'R3',
      diff_json: {
        kind: 'stripe',
        action: 'refund',
        resource_id: 'ch_2',
        amount_delta_cents: -25000,
        before: { amount_refunded: 0 },
        after: { amount_refunded: 25000 },
      },
    });

    const evalRes = evaluateSessionPolicy([r1, r2], cfg);
    assert.equal(evalRes.verdict, 'BLOCK');
    assert.ok(evalRes.results.some((r) => r.rule_id === 'stripe.max_total_refund_cents' && r.status === 'BLOCK'));
  });

  it('blocks email containing secret pattern or disallowed domain', () => {
    const cfg = baseConfig();
    cfg.connectors.email.allowed_domains = ['acme.io'];

    const badSecret = makeOp({
      seq: 1,
      connector: 'email',
      tool_name: 'email_send',
      reversibility_tier: 'R4',
      diff_json: {
        kind: 'email',
        to: 'alice@acme.io',
        subject: 'Key',
        body_text: 'Here is sk_live_123456789',
      },
    });
    assert.equal(evaluateSessionPolicy([badSecret], cfg).verdict, 'BLOCK');

    const badDomain = makeOp({
      seq: 2,
      connector: 'email',
      tool_name: 'email_send',
      reversibility_tier: 'R4',
      diff_json: {
        kind: 'email',
        to: 'bob@evil.com',
        subject: 'Hello',
        body_text: 'Clean message',
      },
    });
    assert.equal(evaluateSessionPolicy([badDomain], cfg).verdict, 'BLOCK');
  });

  it('allows autoMergeEligible ONLY in auto_merge_safe mode when all rules PASS and max tier <= R2', () => {
    const smallPg = makeOp({
      seq: 1,
      connector: 'postgres',
      tool_name: 'pg_execute',
      reversibility_tier: 'R1',
      diff_json: {
        kind: 'postgres',
        table: 'public.subscriptions',
        operation: 'update',
        rows: [{ pk: { id: 'sub_1' }, before: { status: 'past_due' }, after: { status: 'active' }, changed_columns: ['status'] }],
      },
    });

    const reviewCfg = baseConfig();
    const reviewRes = evaluateSessionPolicy([smallPg], reviewCfg);
    assert.equal(reviewRes.verdict, 'REQUIRE_APPROVAL');
    assert.equal(reviewRes.autoMergeEligible, false);

    const autoCfg = baseConfig();
    autoCfg.mode = 'auto_merge_safe';
    const autoRes = evaluateSessionPolicy([smallPg], autoCfg);
    assert.equal(autoRes.verdict, 'PASS');
    assert.equal(autoRes.autoMergeEligible, true);

    // An R3 Stripe refund under auto_merge_max_refund_cents still blocks auto-merge because max tier > R2
    const smallRefund = makeOp({
      seq: 2,
      connector: 'stripe',
      tool_name: 'stripe_create_refund',
      reversibility_tier: 'R3',
      diff_json: {
        kind: 'stripe',
        action: 'refund',
        resource_id: 'ch_1',
        amount_delta_cents: -1000,
        before: { amount_refunded: 0 },
        after: { amount_refunded: 1000 },
      },
    });
    const autoWithR3 = evaluateSessionPolicy([smallPg, smallRefund], autoCfg);
    assert.equal(autoWithR3.autoMergeEligible, false);
  });

  it('blocks unknown write tools cleanly', () => {
    const cfg = baseConfig();
    const unknownOp = makeOp({
      seq: 1,
      connector: 'stripe',
      tool_name: 'stripe_delete_everything',
      reversibility_tier: 'R3',
    });
    assert.equal(evaluateSessionPolicy([unknownOp], cfg).verdict, 'BLOCK');
  });

  it('enforces cumulative Postgres row limits across multiple ops in one session', () => {
    const cfg = baseConfig();
    cfg.mode = 'auto_merge_safe';
    const makeSmallUpdate = (seq: number) =>
      makeOp({
        seq,
        connector: 'postgres',
        tool_name: 'pg_execute',
        reversibility_tier: 'R1',
        diff_json: {
          kind: 'postgres',
          table: 'public.subscriptions',
          operation: 'update',
          rows: Array.from({ length: 4 }, (_, i) => ({
            pk: { id: `sub_${seq}_${i}` },
            before: { status: 'a' },
            after: { status: 'b' },
            changed_columns: ['status'],
          })),
        },
      });

    // Two 4-row updates = 8 cumulative rows > auto_merge_max_rows (5)
    const twoSmall = evaluateSessionPolicy([makeSmallUpdate(1), makeSmallUpdate(2)], cfg);
    assert.equal(twoSmall.autoMergeEligible, false);
    assert.equal(twoSmall.verdict, 'REQUIRE_APPROVAL');

    // Thirteen 4-row updates = 52 cumulative rows > max_rows_affected (50) -> BLOCK
    const thirteen = Array.from({ length: 13 }, (_, idx) => makeSmallUpdate(idx + 1));
    assert.equal(evaluateSessionPolicy(thirteen, cfg).verdict, 'BLOCK');
  });

  it('blocks R0 read-only tools when their connector is disabled', () => {
    const cfg = baseConfig();
    cfg.connectors.postgres.enabled = false;
    const roPg = makeOp({
      seq: 1,
      connector: 'postgres',
      tool_name: 'pg_query',
      reversibility_tier: 'R0',
    });
    const res = evaluateSessionPolicy([roPg], cfg);
    assert.equal(res.verdict, 'BLOCK');
    assert.ok(res.results.some((r) => r.rule_id === 'postgres.enabled' && r.status === 'BLOCK'));
  });

  it('evaluates HTTP connector endpoints, call limits, and $ref email recipients', () => {
    const cfg = baseConfig();
    cfg.connectors.http = {
      enabled: true,
      allow_loopback: true,
      max_calls_per_session: 1,
      endpoints: [
        {
          name: 'update_ticket',
          description: 'Update ticket',
          method: 'PATCH',
          url: 'http://127.0.0.1:9999/tickets/{{id}}',
          reversibility_tier: 'R2',
          headers: {},
          occ_fields: [],
          require_approval: false,
        },
      ],
    };
    cfg.connectors.email.allowed_domains = ['acme.io'];
    cfg.connectors.email.require_approval = false;

    const http1 = makeOp({
      seq: 1,
      connector: 'http',
      tool_name: 'http_call',
      reversibility_tier: 'R2',
      input_json: { endpoint: 'update_ticket' },
    });
    const http2 = makeOp({
      seq: 2,
      connector: 'http',
      tool_name: 'http_call',
      reversibility_tier: 'R2',
      input_json: { endpoint: 'update_ticket' },
    });
    const unknownEp = makeOp({
      seq: 1,
      connector: 'http',
      tool_name: 'http_call',
      reversibility_tier: 'R2',
      input_json: { endpoint: 'undeclared_endpoint' },
    });

    assert.equal(evaluateSessionPolicy([http1], cfg).verdict, 'REQUIRE_APPROVAL');
    assert.equal(evaluateSessionPolicy([http1, http2], cfg).verdict, 'BLOCK');
    assert.equal(evaluateSessionPolicy([unknownEp], cfg).verdict, 'BLOCK');

    // $ref email recipient skips domain block during staging; validated after $ref resolution
    const refEmail = makeOp({
      seq: 1,
      connector: 'email',
      tool_name: 'email_send',
      reversibility_tier: 'R4',
      diff_json: {
        kind: 'email',
        to: '$ref:pg.customers.step_1.email',
        subject: 'Receipt',
        body_text: 'Hello',
      },
    });
    assert.equal(evaluateSessionPolicy([refEmail], cfg).verdict, 'REQUIRE_APPROVAL');
  });
});
