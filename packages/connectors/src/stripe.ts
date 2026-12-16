import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import {
  KezarError,
  type ConflictDetail,
  type Connector,
  type ConnectorCommitBatchResult,
  type ConnectorInvokeContext,
  type ConnectorInvokeResult,
  type OccFingerprintRecord,
  type StagedOpRecord,
  type StripeOpDiff,
  type ToolDescriptor,
} from '@kezar/core';
import type {
  StripeBackend,
  StripeChargeData,
  StripeCustomerData,
  StripeInvoiceData,
  StripeSubscriptionData,
} from './stripe-mock.js';
import { canonicalJson } from './postgres.js';

function hashSnapshot(snap: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(snap)).digest('hex');
}

function customerSnapshot(c: StripeCustomerData): Record<string, unknown> {
  return {
    id: c.id,
    email: c.email,
    name: c.name,
    description: c.description ?? null,
    metadata: c.metadata ?? {},
  };
}

function chargeSnapshot(ch: StripeChargeData): Record<string, unknown> {
  return {
    id: ch.id,
    amount: ch.amount,
    amount_refunded: ch.amount_refunded,
    refunded: ch.refunded,
    status: ch.status,
    currency: ch.currency,
  };
}

function subscriptionSnapshot(sub: StripeSubscriptionData): Record<string, unknown> {
  return {
    id: sub.id,
    status: sub.status,
    cancel_at_period_end: sub.cancel_at_period_end,
    metadata: sub.metadata ?? {},
    ...(sub.items ? { items: sub.items } : {}),
  };
}

export class LiveStripeBackend implements StripeBackend {
  private readonly stripe: Stripe;

  constructor(apiKey: string) {
    this.stripe = new Stripe(apiKey);
  }

  async getCustomer(id: string): Promise<StripeCustomerData> {
    const c = await this.stripe.customers.retrieve(id);
    if (c.deleted) throw new Error(`Customer ${id} is deleted`);
    return {
      id: c.id,
      email: c.email,
      name: c.name ?? null,
      description: c.description,
      metadata: c.metadata,
    };
  }

  async listCustomers(params?: { email?: string; limit?: number }): Promise<StripeCustomerData[]> {
    const res = await this.stripe.customers.list({
      email: params?.email,
      limit: params?.limit ?? 20,
    });
    return res.data.map((c) => ({
      id: c.id,
      email: c.email,
      name: c.name ?? null,
      description: c.description,
      metadata: c.metadata,
    }));
  }

  async getCharge(id: string): Promise<StripeChargeData> {
    const ch = await this.stripe.charges.retrieve(id);
    return {
      id: ch.id,
      customer: typeof ch.customer === 'string' ? ch.customer : (ch.customer?.id ?? null),
      payment_intent:
        typeof ch.payment_intent === 'string' ? ch.payment_intent : (ch.payment_intent?.id ?? null),
      amount: ch.amount,
      amount_refunded: ch.amount_refunded,
      refunded: ch.refunded,
      currency: ch.currency,
      status: ch.status,
    };
  }

  async listCharges(params?: {
    customer?: string;
    payment_intent?: string;
    limit?: number;
  }): Promise<StripeChargeData[]> {
    const res = await this.stripe.charges.list({
      customer: params?.customer,
      payment_intent: params?.payment_intent,
      limit: params?.limit ?? 20,
    });
    return res.data.map((ch) => ({
      id: ch.id,
      customer: typeof ch.customer === 'string' ? ch.customer : (ch.customer?.id ?? null),
      payment_intent:
        typeof ch.payment_intent === 'string' ? ch.payment_intent : (ch.payment_intent?.id ?? null),
      amount: ch.amount,
      amount_refunded: ch.amount_refunded,
      refunded: ch.refunded,
      currency: ch.currency,
      status: ch.status,
    }));
  }

  async getSubscription(id: string): Promise<StripeSubscriptionData> {
    const s = await this.stripe.subscriptions.retrieve(id);
    return {
      id: s.id,
      customer: typeof s.customer === 'string' ? s.customer : s.customer.id,
      status: s.status,
      cancel_at_period_end: s.cancel_at_period_end,
      metadata: s.metadata,
    };
  }

  async listSubscriptions(params?: {
    customer?: string;
    status?: string;
    limit?: number;
  }): Promise<StripeSubscriptionData[]> {
    const res = await this.stripe.subscriptions.list({
      customer: params?.customer,
      status: params?.status as Stripe.SubscriptionListParams.Status | undefined,
      limit: params?.limit ?? 20,
    });
    return res.data.map((s) => ({
      id: s.id,
      customer: typeof s.customer === 'string' ? s.customer : s.customer.id,
      status: s.status,
      cancel_at_period_end: s.cancel_at_period_end,
      metadata: s.metadata,
    }));
  }

  async listInvoices(params?: {
    customer?: string;
    subscription?: string;
    limit?: number;
  }): Promise<StripeInvoiceData[]> {
    const res = await this.stripe.invoices.list({
      customer: params?.customer,
      subscription: params?.subscription,
      limit: params?.limit ?? 20,
    });
    return res.data.map((inv) => {
      const subRaw = (inv as unknown as { subscription?: string | { id: string } | null }).subscription;
      return {
        id: inv.id,
        customer: typeof inv.customer === 'string' ? inv.customer : (inv.customer?.id ?? ''),
        subscription: typeof subRaw === 'string' ? subRaw : (subRaw?.id ?? null),
        amount_paid: inv.amount_paid,
        currency: inv.currency,
        status: inv.status ?? 'unknown',
      };
    });
  }

  async createRefund(
    params: {
      charge?: string;
      payment_intent?: string;
      amount?: number;
      reason?: string;
      metadata?: Record<string, string>;
    },
    idempotencyKey: string,
  ) {
    const ref = await this.stripe.refunds.create(
      {
        charge: params.charge,
        payment_intent: params.payment_intent,
        amount: params.amount,
        reason: params.reason as Stripe.RefundCreateParams.Reason | undefined,
        metadata: params.metadata,
      },
      { idempotencyKey },
    );
    return {
      id: ref.id,
      object: 'refund' as const,
      charge: typeof ref.charge === 'string' ? ref.charge : (ref.charge?.id ?? ''),
      amount: ref.amount,
      currency: ref.currency,
      status: ref.status ?? 'succeeded',
      reason: ref.reason ?? null,
      metadata: ref.metadata ?? {},
    };
  }

  async updateCustomer(
    id: string,
    fields: {
      email?: string;
      name?: string;
      description?: string;
      metadata?: Record<string, string>;
    },
    idempotencyKey: string,
  ): Promise<StripeCustomerData> {
    const c = await this.stripe.customers.update(id, fields, { idempotencyKey });
    return {
      id: c.id,
      email: c.email,
      name: c.name ?? null,
      description: c.description,
      metadata: c.metadata,
    };
  }

  async updateSubscription(
    id: string,
    fields: {
      cancel_at_period_end?: boolean;
      metadata?: Record<string, string>;
      proration_behavior?: string;
      items?: Array<{ id?: string; price?: string; quantity?: number }>;
    },
    idempotencyKey: string,
  ): Promise<StripeSubscriptionData> {
    const s = await this.stripe.subscriptions.update(
      id,
      {
        cancel_at_period_end: fields.cancel_at_period_end,
        metadata: fields.metadata,
        proration_behavior: fields.proration_behavior as Stripe.SubscriptionUpdateParams.ProrationBehavior | undefined,
        items: fields.items as Stripe.SubscriptionUpdateParams.Item[] | undefined,
      },
      { idempotencyKey },
    );
    return {
      id: s.id,
      customer: typeof s.customer === 'string' ? s.customer : s.customer.id,
      status: s.status,
      cancel_at_period_end: s.cancel_at_period_end,
      metadata: s.metadata,
    };
  }

  async cancelSubscription(
    id: string,
    cancelAtPeriodEnd: boolean,
    idempotencyKey: string,
  ): Promise<StripeSubscriptionData> {
    const s = cancelAtPeriodEnd
      ? await this.stripe.subscriptions.update(id, { cancel_at_period_end: true }, { idempotencyKey })
      : await this.stripe.subscriptions.cancel(id, {}, { idempotencyKey });
    return {
      id: s.id,
      customer: typeof s.customer === 'string' ? s.customer : s.customer.id,
      status: s.status,
      cancel_at_period_end: s.cancel_at_period_end,
      metadata: s.metadata,
    };
  }
}

export class StripeConnector implements Connector {
  readonly name = 'stripe' as const;
  private readonly backend: StripeBackend;

  constructor(backend: StripeBackend) {
    this.backend = backend;
  }

  listTools(): ToolDescriptor[] {
    return [
      { name: 'stripe_get_customer', connector: 'stripe', description: 'Get Stripe customer by ID (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_list_customers', connector: 'stripe', description: 'List Stripe customers (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_get_charge', connector: 'stripe', description: 'Get Stripe charge by ID (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_list_charges', connector: 'stripe', description: 'List Stripe charges (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_get_subscription', connector: 'stripe', description: 'Get Stripe subscription by ID (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_list_subscriptions', connector: 'stripe', description: 'List Stripe subscriptions (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_list_invoices', connector: 'stripe', description: 'List Stripe invoices (R0).', reversibility_tier: 'R0' },
      { name: 'stripe_create_refund', connector: 'stripe', description: 'Stage a Stripe refund (R3).', reversibility_tier: 'R3' },
      { name: 'stripe_update_customer', connector: 'stripe', description: 'Stage a Stripe customer update (R1).', reversibility_tier: 'R1' },
      { name: 'stripe_update_subscription', connector: 'stripe', description: 'Stage a Stripe subscription update (R2).', reversibility_tier: 'R2' },
      { name: 'stripe_cancel_subscription', connector: 'stripe', description: 'Stage a Stripe subscription cancellation (R2/R3).', reversibility_tier: 'R3' },
    ];
  }

  private applyCustomerOverlay(c: StripeCustomerData, priorOps: StagedOpRecord[]): StripeCustomerData {
    const out = structuredClone(c);
    for (const op of priorOps) {
      if (op.connector !== 'stripe' || op.tool_name !== 'stripe_update_customer') continue;
      if (op.input_json.customer_id !== out.id) continue;
      const fields = (op.input_json.fields ?? {}) as Record<string, unknown>;
      if (typeof fields.email === 'string') out.email = fields.email;
      if (typeof fields.name === 'string') out.name = fields.name;
      if (typeof fields.description === 'string') out.description = fields.description;
      if (fields.metadata && typeof fields.metadata === 'object') {
        out.metadata = { ...out.metadata, ...(fields.metadata as Record<string, string>) };
      }
    }
    return out;
  }

  private applyChargeOverlay(ch: StripeChargeData, priorOps: StagedOpRecord[]): StripeChargeData {
    const out = structuredClone(ch);
    for (const op of priorOps) {
      if (op.connector !== 'stripe' || op.tool_name !== 'stripe_create_refund') continue;
      if (op.diff_json?.kind === 'stripe' && op.diff_json.resource_id === out.id) {
        out.amount_refunded += Math.abs(op.diff_json.amount_delta_cents);
        out.refunded = out.amount_refunded >= out.amount;
      }
    }
    return out;
  }

  private applySubscriptionOverlay(
    sub: StripeSubscriptionData,
    priorOps: StagedOpRecord[],
  ): StripeSubscriptionData {
    const out = structuredClone(sub);
    for (const op of priorOps) {
      if (op.connector !== 'stripe') continue;
      if (op.tool_name === 'stripe_update_subscription' && op.input_json.subscription_id === out.id) {
        const fields = (op.input_json.fields ?? {}) as Record<string, unknown>;
        if (typeof fields.cancel_at_period_end === 'boolean') {
          out.cancel_at_period_end = fields.cancel_at_period_end;
        }
        if (fields.metadata && typeof fields.metadata === 'object') {
          out.metadata = { ...out.metadata, ...(fields.metadata as Record<string, string>) };
        }
        if (Array.isArray(fields.items)) {
          out.items = (fields.items as Array<{ id?: string; price?: string; quantity?: number }>).map(
            (it, idx) => ({
              id: it.id ?? `si_staged_${idx}`,
              price: it.price ?? 'price_custom',
              quantity: it.quantity ?? 1,
            }),
          );
        }
      } else if (op.tool_name === 'stripe_cancel_subscription' && op.input_json.subscription_id === out.id) {
        if (op.input_json.cancel_at_period_end === true) {
          out.cancel_at_period_end = true;
        } else {
          out.status = 'canceled';
        }
      }
    }
    return out;
  }

  async invoke(
    ctx: ConnectorInvokeContext,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ConnectorInvokeResult> {
    if (toolName === 'stripe_get_customer') {
      const live = await this.backend.getCustomer(String(input.customer_id));
      const snap = customerSnapshot(live);
      return {
        reversibilityTier: 'R0',
        virtualOutput: this.applyCustomerOverlay(live, ctx.priorOps) as unknown as Record<string, unknown>,
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [
          {
            resource_type: 'stripe_customer',
            resource_key: live.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_list_customers') {
      const list = await this.backend.listCustomers({
        email: typeof input.email === 'string' ? input.email : undefined,
        limit: typeof input.limit === 'number' ? input.limit : undefined,
      });
      return {
        reversibilityTier: 'R0',
        virtualOutput: { data: list.map((c) => this.applyCustomerOverlay(c, ctx.priorOps)) },
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_get_charge') {
      const live = await this.backend.getCharge(String(input.charge_id));
      const snap = chargeSnapshot(live);
      return {
        reversibilityTier: 'R0',
        virtualOutput: this.applyChargeOverlay(live, ctx.priorOps) as unknown as Record<string, unknown>,
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [
          {
            resource_type: 'stripe_charge',
            resource_key: live.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_list_charges') {
      const list = await this.backend.listCharges({
        customer: typeof input.customer === 'string' ? input.customer : undefined,
        limit: typeof input.limit === 'number' ? input.limit : undefined,
      });
      return {
        reversibilityTier: 'R0',
        virtualOutput: { data: list.map((ch) => this.applyChargeOverlay(ch, ctx.priorOps)) },
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_get_subscription') {
      const live = await this.backend.getSubscription(String(input.subscription_id));
      const snap = subscriptionSnapshot(live);
      return {
        reversibilityTier: 'R0',
        virtualOutput: this.applySubscriptionOverlay(live, ctx.priorOps) as unknown as Record<string, unknown>,
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [
          {
            resource_type: 'stripe_subscription',
            resource_key: live.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_list_subscriptions') {
      const list = await this.backend.listSubscriptions({
        customer: typeof input.customer === 'string' ? input.customer : undefined,
        status: typeof input.status === 'string' ? input.status : undefined,
        limit: typeof input.limit === 'number' ? input.limit : undefined,
      });
      return {
        reversibilityTier: 'R0',
        virtualOutput: { data: list.map((s) => this.applySubscriptionOverlay(s, ctx.priorOps)) },
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_list_invoices') {
      const list = await this.backend.listInvoices({
        customer: typeof input.customer === 'string' ? input.customer : undefined,
        subscription: typeof input.subscription === 'string' ? input.subscription : undefined,
        limit: typeof input.limit === 'number' ? input.limit : undefined,
      });
      return {
        reversibilityTier: 'R0',
        virtualOutput: { data: list },
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [],
        isReadOnly: true,
      };
    }

    if (toolName === 'stripe_create_refund') {
      let chargeId = typeof input.charge === 'string' ? input.charge : undefined;
      if (!chargeId && typeof input.payment_intent === 'string') {
        const charges = await this.backend.listCharges({
          payment_intent: input.payment_intent,
          limit: 10,
        });
        const matched = charges.find((c) => c.payment_intent === input.payment_intent);
        if (!matched) {
          throw new KezarError('STRIPE_NOT_FOUND', `No charge found for payment_intent ${input.payment_intent}`, 404);
        }
        chargeId = matched.id;
      }
      if (!chargeId) {
        throw new KezarError('INVALID_INPUT', 'stripe_create_refund requires charge or payment_intent', 400);
      }

      const liveCharge = await this.backend.getCharge(chargeId);
      const overlayCharge = this.applyChargeOverlay(liveCharge, ctx.priorOps);
      const remaining = overlayCharge.amount - overlayCharge.amount_refunded;
      const requestedAmount = typeof input.amount === 'number' ? input.amount : remaining;

      if (!Number.isInteger(requestedAmount) || requestedAmount <= 0) {
        throw new KezarError('INVALID_INPUT', 'Refund amount must be a positive integer in cents', 400);
      }
      if (requestedAmount > remaining) {
        throw new KezarError(
          'STRIPE_REFUND_EXCEEDS_CHARGE',
          `Requested refund (${requestedAmount} cents) exceeds remaining refundable balance (${remaining} cents).`,
          400,
        );
      }

      const refIdToken = `$ref:stripe.refund.step_${ctx.seq}.id`;
      const snap = chargeSnapshot(liveCharge);
      const virtualRefund = {
        id: refIdToken,
        object: 'refund',
        charge: chargeId,
        amount: requestedAmount,
        currency: liveCharge.currency,
        status: 'staged_succeeded',
        reason: typeof input.reason === 'string' ? input.reason : null,
        metadata: (input.metadata as Record<string, string> | undefined) ?? {},
      };

      const diff: StripeOpDiff = {
        kind: 'stripe',
        action: 'refund',
        resource_id: chargeId,
        amount_delta_cents: -requestedAmount,
        currency: liveCharge.currency,
        before: { amount_refunded: overlayCharge.amount_refunded, refunded: overlayCharge.refunded },
        after: {
          amount_refunded: overlayCharge.amount_refunded + requestedAmount,
          refunded: overlayCharge.amount_refunded + requestedAmount >= overlayCharge.amount,
          refund_id: refIdToken,
        },
      };

      return {
        reversibilityTier: 'R3',
        virtualOutput: virtualRefund,
        symbolicRefsProduced: { [refIdToken]: refIdToken },
        diff,
        occSnapshots: [
          {
            resource_type: 'stripe_charge',
            resource_key: liveCharge.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: false,
      };
    }

    if (toolName === 'stripe_update_customer') {
      const customerId = String(input.customer_id ?? '');
      if (!customerId) throw new KezarError('INVALID_INPUT', 'customer_id is required', 400);
      const fields = (input.fields ?? {}) as Record<string, unknown>;
      const live = await this.backend.getCustomer(customerId);
      const before = this.applyCustomerOverlay(live, ctx.priorOps);
      const after = this.applyCustomerOverlay(live, [
        ...ctx.priorOps,
        {
          id: 'tmp',
          session_id: ctx.sessionId,
          seq: ctx.seq,
          connector: 'stripe',
          tool_name: 'stripe_update_customer',
          reversibility_tier: 'R1',
          input_json: input,
          virtual_output_json: null,
          symbolic_refs_produced_json: {},
          symbolic_refs_consumed_json: [],
          diff_json: null,
          policy_result_json: [],
          commit_status: 'PENDING',
          live_output_json: null,
          compensated_at: null,
          created_at: '',
        },
      ]);

      const snap = customerSnapshot(live);
      const diff: StripeOpDiff = {
        kind: 'stripe',
        action: 'update_customer',
        resource_id: customerId,
        amount_delta_cents: 0,
        before: customerSnapshot(before),
        after: { ...customerSnapshot(after), updated_fields: Object.keys(fields) },
      };

      return {
        reversibilityTier: 'R1',
        virtualOutput: after as unknown as Record<string, unknown>,
        symbolicRefsProduced: {},
        diff,
        occSnapshots: [
          {
            resource_type: 'stripe_customer',
            resource_key: live.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: false,
      };
    }

    if (toolName === 'stripe_update_subscription') {
      const subscriptionId = String(input.subscription_id ?? '');
      if (!subscriptionId) throw new KezarError('INVALID_INPUT', 'subscription_id is required', 400);
      const live = await this.backend.getSubscription(subscriptionId);
      const before = this.applySubscriptionOverlay(live, ctx.priorOps);
      const after = this.applySubscriptionOverlay(live, [
        ...ctx.priorOps,
        {
          id: 'tmp',
          session_id: ctx.sessionId,
          seq: ctx.seq,
          connector: 'stripe',
          tool_name: 'stripe_update_subscription',
          reversibility_tier: 'R2',
          input_json: input,
          virtual_output_json: null,
          symbolic_refs_produced_json: {},
          symbolic_refs_consumed_json: [],
          diff_json: null,
          policy_result_json: [],
          commit_status: 'PENDING',
          live_output_json: null,
          compensated_at: null,
          created_at: '',
        },
      ]);

      const snap = subscriptionSnapshot(live);
      const diff: StripeOpDiff = {
        kind: 'stripe',
        action: 'update_subscription',
        resource_id: subscriptionId,
        amount_delta_cents: 0,
        before: subscriptionSnapshot(before),
        after: subscriptionSnapshot(after),
      };

      return {
        reversibilityTier: 'R2',
        virtualOutput: after as unknown as Record<string, unknown>,
        symbolicRefsProduced: {},
        diff,
        occSnapshots: [
          {
            resource_type: 'stripe_subscription',
            resource_key: live.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: false,
      };
    }

    if (toolName === 'stripe_cancel_subscription') {
      const subscriptionId = String(input.subscription_id ?? '');
      if (!subscriptionId) throw new KezarError('INVALID_INPUT', 'subscription_id is required', 400);
      const cancelAtPeriodEnd = input.cancel_at_period_end === true;
      const live = await this.backend.getSubscription(subscriptionId);
      const before = this.applySubscriptionOverlay(live, ctx.priorOps);
      const after = {
        ...before,
        cancel_at_period_end: cancelAtPeriodEnd ? true : before.cancel_at_period_end,
        status: cancelAtPeriodEnd ? before.status : 'canceled',
      };
      const snap = subscriptionSnapshot(live);
      const diff: StripeOpDiff = {
        kind: 'stripe',
        action: 'cancel_subscription',
        resource_id: subscriptionId,
        amount_delta_cents: 0,
        before: subscriptionSnapshot(before),
        after: subscriptionSnapshot(after),
      };

      return {
        reversibilityTier: cancelAtPeriodEnd ? 'R2' : 'R3',
        virtualOutput: after as unknown as Record<string, unknown>,
        symbolicRefsProduced: {},
        diff,
        occSnapshots: [
          {
            resource_type: 'stripe_subscription',
            resource_key: live.id,
            fingerprint_hash: hashSnapshot(snap),
            snapshot_json: snap,
          },
        ],
        isReadOnly: false,
      };
    }

    throw new KezarError('UNKNOWN_TOOL_BLOCKED', `Unknown Stripe tool: ${toolName}`, 400);
  }

  async checkOcc(fingerprints: OccFingerprintRecord[]): Promise<ConflictDetail[]> {
    const stripeFps = fingerprints.filter((f) => f.connector === 'stripe');
    const conflicts: ConflictDetail[] = [];

    for (const fp of stripeFps) {
      let liveSnap: Record<string, unknown>;
      if (fp.resource_type === 'stripe_customer') {
        liveSnap = customerSnapshot(await this.backend.getCustomer(fp.resource_key));
      } else if (fp.resource_type === 'stripe_charge') {
        liveSnap = chargeSnapshot(await this.backend.getCharge(fp.resource_key));
      } else if (fp.resource_type === 'stripe_subscription') {
        liveSnap = subscriptionSnapshot(await this.backend.getSubscription(fp.resource_key));
      } else {
        continue;
      }

      if (hashSnapshot(liveSnap) !== fp.fingerprint_hash) {
        conflicts.push({
          connector: 'stripe',
          resource_type: fp.resource_type,
          resource_key: fp.resource_key,
          expected: fp.snapshot_json,
          actual: liveSnap,
          reason: `Stripe ${fp.resource_type} ${fp.resource_key} drifted out-of-band before merge.`,
        });
      }
    }
    return conflicts;
  }

  async commitBatch(
    ops: StagedOpRecord[],
    resolvedInputsByOpId: Map<string, Record<string, unknown>>,
    sessionId: string,
  ): Promise<ConnectorCommitBatchResult> {
    const results: ConnectorCommitBatchResult['results'] = [];

    for (const op of ops) {
      const input = resolvedInputsByOpId.get(op.id) ?? op.input_json;
      const idempotencyKey = `kezar_${sessionId}_${op.id}`;

      if (op.tool_name === 'stripe_create_refund') {
        const stagedAmount =
          typeof input.amount === 'number'
            ? input.amount
            : op.diff_json?.kind === 'stripe'
              ? Math.abs(op.diff_json.amount_delta_cents)
              : undefined;
        const refund = await this.backend.createRefund(
          {
            charge: typeof input.charge === 'string' ? input.charge : undefined,
            payment_intent:
              typeof input.payment_intent === 'string' ? input.payment_intent : undefined,
            amount: stagedAmount,
            reason: typeof input.reason === 'string' ? input.reason : undefined,
            metadata: input.metadata as Record<string, string> | undefined,
          },
          idempotencyKey,
        );
        const refKey = `$ref:stripe.refund.step_${op.seq}.id`;
        results.push({
          opId: op.id,
          liveOutput: refund as unknown as Record<string, unknown>,
          producedRefs: { [refKey]: refund.id },
        });
      } else if (op.tool_name === 'stripe_update_customer') {
        const updated = await this.backend.updateCustomer(
          String(input.customer_id),
          (input.fields ?? {}) as Record<string, unknown>,
          idempotencyKey,
        );
        results.push({
          opId: op.id,
          liveOutput: updated as unknown as Record<string, unknown>,
          producedRefs: {},
        });
      } else if (op.tool_name === 'stripe_update_subscription') {
        const updated = await this.backend.updateSubscription(
          String(input.subscription_id),
          (input.fields ?? {}) as Record<string, unknown>,
          idempotencyKey,
        );
        results.push({
          opId: op.id,
          liveOutput: updated as unknown as Record<string, unknown>,
          producedRefs: {},
        });
      } else if (op.tool_name === 'stripe_cancel_subscription') {
        const updated = await this.backend.cancelSubscription(
          String(input.subscription_id),
          input.cancel_at_period_end === true,
          idempotencyKey,
        );
        results.push({
          opId: op.id,
          liveOutput: updated as unknown as Record<string, unknown>,
          producedRefs: {},
        });
      }
    }

    return { results };
  }

  async compensate(op: StagedOpRecord, sessionId: string): Promise<void> {
    if (op.connector !== 'stripe' || op.diff_json?.kind !== 'stripe') return;
    if (op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4') return;

    const before = op.diff_json.before;
    const after = op.diff_json.after;
    if (!before) return;
    const compKey = `kezar_comp_${sessionId}_${op.id}`;

    const buildMetadataRestore = (): Record<string, string> | undefined => {
      const prevMeta = (before.metadata as Record<string, string> | undefined) ?? {};
      const nextMeta = (after.metadata as Record<string, string> | undefined) ?? {};
      const restored: Record<string, string> = { ...prevMeta };
      for (const k of Object.keys(nextMeta)) {
        if (!(k in prevMeta)) {
          restored[k] = '';
        }
      }
      return Object.keys(restored).length > 0 ? restored : undefined;
    };

    if (op.tool_name === 'stripe_update_customer') {
      await this.backend.updateCustomer(
        op.diff_json.resource_id,
        {
          email: before.email === null ? '' : (before.email as string | undefined),
          name: before.name === null ? '' : (before.name as string | undefined),
          description:
            before.description === null ? '' : (before.description as string | undefined),
          metadata: buildMetadataRestore(),
        },
        compKey,
      );
    } else if (
      op.tool_name === 'stripe_update_subscription' ||
      (op.tool_name === 'stripe_cancel_subscription' && op.reversibility_tier === 'R2')
    ) {
      await this.backend.updateSubscription(
        op.diff_json.resource_id,
        {
          cancel_at_period_end: Boolean(before.cancel_at_period_end),
          metadata: buildMetadataRestore(),
        },
        compKey,
      );
    }
  }
}
