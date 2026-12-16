import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '@kezar/core';
import { MockStripeBackend } from '../stripe-mock.js';
import { StripeConnector } from '../stripe.js';
import { EmailConnector } from '../email.js';

describe('StripeConnector & EmailConnector', () => {
  it('merges staged customer update and refund into RYOW reads, validates refund caps, and preserves selective R0 OCC', async () => {
    const backend = new MockStripeBackend();
    backend.seedCustomer({
      id: 'cus_1',
      email: 'alice@acme.io',
      name: 'Alice',
      metadata: { tier: 'pro' },
    });
    backend.seedCharge({
      id: 'ch_1',
      customer: 'cus_1',
      amount: 14200,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const ledger = new Ledger(':memory:');
    const stripe = new StripeConnector(backend);

    try {
      const s = ledger.createSession('Stripe RYOW');

      // Single-object R0 read captures OCC; list read does not
      const getCust = await stripe.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'stripe_get_customer',
        { customer_id: 'cus_1' },
      );
      assert.equal(getCust.occSnapshots.length, 1);
      for (const fp of getCust.occSnapshots) {
        ledger.recordOccFingerprint({ session_id: s.id, connector: 'stripe', ...fp });
      }

      const listCharges = await stripe.invoke(
        { sessionId: s.id, seq: 2, priorOps: [], refPreviewLookup: {} },
        'stripe_list_charges',
        { customer: 'cus_1' },
      );
      assert.equal(listCharges.occSnapshots.length, 0);

      // R1 update customer
      const updRes = await stripe.invoke(
        { sessionId: s.id, seq: 3, priorOps: [], refPreviewLookup: {} },
        'stripe_update_customer',
        { customer_id: 'cus_1', fields: { email: 'alice+vip@acme.io' } },
      );
      assert.equal(updRes.reversibilityTier, 'R1');
      const opUpd = ledger.appendStagedOp({
        session_id: s.id,
        seq: 3,
        connector: 'stripe',
        tool_name: 'stripe_update_customer',
        reversibility_tier: updRes.reversibilityTier,
        input_json: { customer_id: 'cus_1', fields: { email: 'alice+vip@acme.io' } },
        virtual_output_json: updRes.virtualOutput,
        symbolic_refs_produced_json: updRes.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: updRes.diff,
        policy_result_json: [],
      });

      // RYOW get_customer reflects staged email while live backend still has old email
      const ryowCust = await stripe.invoke(
        { sessionId: s.id, seq: 4, priorOps: [opUpd], refPreviewLookup: {} },
        'stripe_get_customer',
        { customer_id: 'cus_1' },
      );
      assert.equal(ryowCust.virtualOutput.email, 'alice+vip@acme.io');
      assert.equal((await backend.getCustomer('cus_1')).email, 'alice@acme.io');

      // R3 create refund ($100) then reject second refund ($50) that exceeds $142 charge
      const refRes = await stripe.invoke(
        { sessionId: s.id, seq: 5, priorOps: [opUpd], refPreviewLookup: {} },
        'stripe_create_refund',
        { charge: 'ch_1', amount: 10000, reason: 'duplicate' },
      );
      assert.equal(refRes.reversibilityTier, 'R3');
      assert.equal(refRes.symbolicRefsProduced['$ref:stripe.refund.step_5.id'], '$ref:stripe.refund.step_5.id');

      const opRef = ledger.appendStagedOp({
        session_id: s.id,
        seq: 5,
        connector: 'stripe',
        tool_name: 'stripe_create_refund',
        reversibility_tier: refRes.reversibilityTier,
        input_json: { charge: 'ch_1', amount: 10000, reason: 'duplicate' },
        virtual_output_json: refRes.virtualOutput,
        symbolic_refs_produced_json: refRes.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: refRes.diff,
        policy_result_json: [],
      });
      for (const fp of refRes.occSnapshots) {
        ledger.recordOccFingerprint({ session_id: s.id, connector: 'stripe', ...fp });
      }

      await assert.rejects(
        () =>
          stripe.invoke(
            { sessionId: s.id, seq: 6, priorOps: [opUpd, opRef], refPreviewLookup: {} },
            'stripe_create_refund',
            { charge: 'ch_1', amount: 5000 },
          ),
        /exceeds/i,
      );

      // Commit R1 and verify compensate() restores original email
      const commitUpd = await stripe.commitBatch([opUpd], new Map([[opUpd.id, opUpd.input_json]]), s.id);
      assert.equal((await backend.getCustomer('cus_1')).email, 'alice+vip@acme.io');
      assert.equal(commitUpd.results.length, 1);

      await stripe.compensate(opUpd, s.id);
      assert.equal((await backend.getCustomer('cus_1')).email, 'alice@acme.io');

      // Out-of-band drift on customer triggers OCC conflict
      backend.simulateCustomerDrift('cus_1', { email: 'hacked@acme.io' });
      const conflicts = await stripe.checkOcc(ledger.getOccFingerprints(s.id));
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].resource_key, 'cus_1');
    } finally {
      ledger.close();
    }
  });

  it('compensates null customer fields and deletes added metadata keys cleanly', async () => {
    const backend = new MockStripeBackend();
    backend.seedCustomer({
      id: 'cus_null',
      email: 'u@acme.io',
      name: null,
      description: null,
      metadata: { existing: '1' },
    });
    const ledger = new Ledger(':memory:');
    const stripe = new StripeConnector(backend);
    try {
      const s = ledger.createSession('Stripe null & metadata compensate');
      const upd = await stripe.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'stripe_update_customer',
        {
          customer_id: 'cus_null',
          fields: { name: 'Temporary Name', metadata: { temp_key: 'xyz' } },
        },
      );
      const op = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'stripe',
        tool_name: 'stripe_update_customer',
        reversibility_tier: 'R1',
        input_json: {
          customer_id: 'cus_null',
          fields: { name: 'Temporary Name', metadata: { temp_key: 'xyz' } },
        },
        virtual_output_json: upd.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: upd.diff,
        policy_result_json: [],
      });

      await stripe.commitBatch([op], new Map([[op.id, op.input_json]]), s.id);
      assert.equal((await backend.getCustomer('cus_null')).name, 'Temporary Name');
      assert.equal((await backend.getCustomer('cus_null')).metadata.temp_key, 'xyz');

      await stripe.compensate(op, s.id);
      const reverted = await backend.getCustomer('cus_null');
      assert.equal(reverted.name, null);
      assert.equal('temp_key' in reverted.metadata, false);
      assert.equal(reverted.metadata.existing, '1');
    } finally {
      ledger.close();
    }
  });

  it('stages email as R4 and writes to SQLite sink only on commitBatch', async () => {
    const ledger = new Ledger(':memory:');
    const email = new EmailConnector(ledger, { mode: 'sink' });
    try {
      const s = ledger.createSession('Email sink');
      const res = await email.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'email_send',
        {
          to: 'alice@acme.io',
          subject: 'Refund $142.00 confirmed',
          body_text: 'Your refund $ref:stripe.refund.step_2.id succeeded.',
        },
      );
      assert.equal(res.reversibilityTier, 'R4');
      assert.equal(ledger.getDeliveredEmails(s.id).length, 0);

      const op = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'email',
        tool_name: 'email_send',
        reversibility_tier: 'R4',
        input_json: {
          to: 'alice@acme.io',
          subject: 'Refund $142.00 confirmed',
          body_text: 'Your refund $ref:stripe.refund.step_2.id succeeded.',
        },
        virtual_output_json: res.virtualOutput,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: ['$ref:stripe.refund.step_2.id'],
        diff_json: res.diff,
        policy_result_json: [],
      });

      const resolvedInput = {
        to: 'alice@acme.io',
        subject: 'Refund $142.00 confirmed',
        body_text: 'Your refund re_live_123 succeeded.',
      };
      await email.commitBatch([op], new Map([[op.id, resolvedInput]]), s.id);

      const delivered = ledger.getDeliveredEmails(s.id);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].body_text, 'Your refund re_live_123 succeeded.');
    } finally {
      ledger.close();
    }
  });

  it('supports payment_intent refund lookup, omitted-amount full refund commit, subscription items overlay, and $ref email recipients', async () => {
    const backend = new MockStripeBackend();
    backend.seedCustomer({ id: 'cus_pi', email: 'pi@acme.io', name: 'Pi User', metadata: {} });
    backend.seedCharge({
      id: 'ch_pi_99',
      customer: 'cus_pi',
      payment_intent: 'pi_test_abc',
      amount: 8800,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    backend.seedSubscription({
      id: 'sub_pi',
      customer: 'cus_pi',
      status: 'active',
      cancel_at_period_end: false,
      metadata: {},
      items: [{ id: 'si_1', price: 'price_basic', quantity: 1 }],
    });

    const ledger = new Ledger(':memory:');
    const stripe = new StripeConnector(backend);
    const email = new EmailConnector(ledger, { mode: 'sink' });
    try {
      const s = ledger.createSession('Phase 2 Stripe & Email');
      const refRes = await stripe.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'stripe_create_refund',
        { payment_intent: 'pi_test_abc' },
      );
      assert.equal(refRes.diff?.kind, 'stripe');
      assert.equal(refRes.diff.resource_id, 'ch_pi_99');
      assert.equal(refRes.diff.amount_delta_cents, -8800);

      const opRef = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'stripe',
        tool_name: 'stripe_create_refund',
        reversibility_tier: 'R3',
        input_json: { payment_intent: 'pi_test_abc' },
        virtual_output_json: refRes.virtualOutput,
        symbolic_refs_produced_json: refRes.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: refRes.diff,
        policy_result_json: [],
      });

      const commitRes = await stripe.commitBatch([opRef], new Map([[opRef.id, opRef.input_json]]), s.id);
      assert.equal((commitRes.results[0].liveOutput as { amount: number }).amount, 8800);
      assert.equal((await backend.getCharge('ch_pi_99')).amount_refunded, 8800);

      const subUpd = await stripe.invoke(
        { sessionId: s.id, seq: 2, priorOps: [opRef], refPreviewLookup: {} },
        'stripe_update_subscription',
        {
          subscription_id: 'sub_pi',
          fields: { items: [{ id: 'si_1', price: 'price_pro', quantity: 3 }] },
        },
      );
      assert.equal((subUpd.virtualOutput as { items: Array<{ price: string }> }).items[0].price, 'price_pro');

      const emailStage = await email.invoke(
        {
          sessionId: s.id,
          seq: 3,
          priorOps: [],
          refPreviewLookup: { '$ref:pg.customers.step_1.email': 'pi@acme.io' },
        },
        'email_send',
        {
          to: '$ref:pg.customers.step_1.email',
          subject: 'Hello',
          body_text: 'Confirmed',
        },
      );
      assert.equal(emailStage.virtualOutput.preview_to, 'pi@acme.io');
    } finally {
      ledger.close();
    }
  });
});
