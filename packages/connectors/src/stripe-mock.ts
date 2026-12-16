import { randomUUID } from 'node:crypto';

export interface StripeCustomerData {
  id: string;
  email: string | null;
  name: string | null;
  description?: string | null;
  metadata: Record<string, string>;
}

export interface StripeChargeData {
  id: string;
  customer: string | null;
  payment_intent?: string | null;
  amount: number;
  amount_refunded: number;
  refunded: boolean;
  currency: string;
  status: string;
}

export interface StripeSubscriptionData {
  id: string;
  customer: string;
  status: string;
  cancel_at_period_end: boolean;
  metadata: Record<string, string>;
  items?: Array<{ id: string; price: string; quantity?: number }>;
}

export interface StripeInvoiceData {
  id: string;
  customer: string;
  subscription: string | null;
  amount_paid: number;
  currency: string;
  status: string;
}

export interface StripeRefundData {
  id: string;
  object: 'refund';
  charge: string;
  amount: number;
  currency: string;
  status: string;
  reason: string | null;
  metadata: Record<string, string>;
}

export interface StripeBackend {
  getCustomer(id: string): Promise<StripeCustomerData>;
  listCustomers(params?: { email?: string; limit?: number }): Promise<StripeCustomerData[]>;
  getCharge(id: string): Promise<StripeChargeData>;
  listCharges(params?: {
    customer?: string;
    payment_intent?: string;
    limit?: number;
  }): Promise<StripeChargeData[]>;
  getSubscription(id: string): Promise<StripeSubscriptionData>;
  listSubscriptions(params?: {
    customer?: string;
    status?: string;
    limit?: number;
  }): Promise<StripeSubscriptionData[]>;
  listInvoices(params?: {
    customer?: string;
    subscription?: string;
    limit?: number;
  }): Promise<StripeInvoiceData[]>;
  createRefund(
    params: {
      charge?: string;
      payment_intent?: string;
      amount?: number;
      reason?: string;
      metadata?: Record<string, string>;
    },
    idempotencyKey: string,
  ): Promise<StripeRefundData>;
  updateCustomer(
    id: string,
    fields: {
      email?: string;
      name?: string;
      description?: string;
      metadata?: Record<string, string>;
    },
    idempotencyKey: string,
  ): Promise<StripeCustomerData>;
  updateSubscription(
    id: string,
    fields: {
      cancel_at_period_end?: boolean;
      metadata?: Record<string, string>;
      proration_behavior?: string;
      items?: Array<{ id?: string; price?: string; quantity?: number }>;
    },
    idempotencyKey: string,
  ): Promise<StripeSubscriptionData>;
  cancelSubscription(
    id: string,
    cancelAtPeriodEnd: boolean,
    idempotencyKey: string,
  ): Promise<StripeSubscriptionData>;
}

export class MockStripeBackend implements StripeBackend {
  private readonly customers = new Map<string, StripeCustomerData>();
  private readonly charges = new Map<string, StripeChargeData>();
  private readonly subscriptions = new Map<string, StripeSubscriptionData>();
  private readonly invoices = new Map<string, StripeInvoiceData>();
  private readonly refunds = new Map<string, StripeRefundData>();
  private readonly idempotencyCache = new Map<string, unknown>();

  seedCustomer(c: StripeCustomerData): void {
    this.customers.set(c.id, structuredClone(c));
  }

  seedCharge(ch: StripeChargeData): void {
    this.charges.set(ch.id, structuredClone(ch));
  }

  seedSubscription(sub: StripeSubscriptionData): void {
    this.subscriptions.set(sub.id, structuredClone(sub));
  }

  seedInvoice(inv: StripeInvoiceData): void {
    this.invoices.set(inv.id, structuredClone(inv));
  }

  simulateCustomerDrift(id: string, patch: Partial<StripeCustomerData>): void {
    const existing = this.customers.get(id);
    if (!existing) throw new Error(`Mock customer ${id} not found`);
    this.customers.set(id, { ...existing, ...patch });
  }

  simulateChargeDrift(id: string, patch: Partial<StripeChargeData>): void {
    const existing = this.charges.get(id);
    if (!existing) throw new Error(`Mock charge ${id} not found`);
    this.charges.set(id, { ...existing, ...patch });
  }

  simulateSubscriptionDrift(id: string, patch: Partial<StripeSubscriptionData>): void {
    const existing = this.subscriptions.get(id);
    if (!existing) throw new Error(`Mock subscription ${id} not found`);
    this.subscriptions.set(id, { ...existing, ...patch });
  }

  async getCustomer(id: string): Promise<StripeCustomerData> {
    const c = this.customers.get(id);
    if (!c) throw new Error(`No such customer: ${id}`);
    return structuredClone(c);
  }

  async listCustomers(params?: { email?: string; limit?: number }): Promise<StripeCustomerData[]> {
    let list = [...this.customers.values()];
    if (params?.email) {
      list = list.filter((c) => c.email === params.email);
    }
    return structuredClone(list.slice(0, params?.limit ?? 20));
  }

  async getCharge(id: string): Promise<StripeChargeData> {
    const ch = this.charges.get(id);
    if (!ch) throw new Error(`No such charge: ${id}`);
    return structuredClone(ch);
  }

  async listCharges(params?: {
    customer?: string;
    payment_intent?: string;
    limit?: number;
  }): Promise<StripeChargeData[]> {
    let list = [...this.charges.values()];
    if (params?.customer) {
      list = list.filter((ch) => ch.customer === params.customer);
    }
    if (params?.payment_intent) {
      list = list.filter((ch) => ch.payment_intent === params.payment_intent);
    }
    return structuredClone(list.slice(0, params?.limit ?? 20));
  }

  async getSubscription(id: string): Promise<StripeSubscriptionData> {
    const sub = this.subscriptions.get(id);
    if (!sub) throw new Error(`No such subscription: ${id}`);
    return structuredClone(sub);
  }

  async listSubscriptions(params?: {
    customer?: string;
    status?: string;
    limit?: number;
  }): Promise<StripeSubscriptionData[]> {
    let list = [...this.subscriptions.values()];
    if (params?.customer) list = list.filter((s) => s.customer === params.customer);
    if (params?.status) list = list.filter((s) => s.status === params.status);
    return structuredClone(list.slice(0, params?.limit ?? 20));
  }

  async listInvoices(params?: {
    customer?: string;
    subscription?: string;
    limit?: number;
  }): Promise<StripeInvoiceData[]> {
    let list = [...this.invoices.values()];
    if (params?.customer) list = list.filter((inv) => inv.customer === params.customer);
    if (params?.subscription) list = list.filter((inv) => inv.subscription === params.subscription);
    return structuredClone(list.slice(0, params?.limit ?? 20));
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
  ): Promise<StripeRefundData> {
    if (this.idempotencyCache.has(idempotencyKey)) {
      return structuredClone(this.idempotencyCache.get(idempotencyKey) as StripeRefundData);
    }

    let charge: StripeChargeData | undefined;
    if (params.charge) {
      charge = this.charges.get(params.charge);
    } else if (params.payment_intent) {
      charge = [...this.charges.values()].find((c) => c.payment_intent === params.payment_intent);
    }
    if (!charge) {
      throw new Error(`No matching charge for refund`);
    }

    const remaining = charge.amount - charge.amount_refunded;
    const refundAmount = params.amount ?? remaining;
    if (refundAmount <= 0 || refundAmount > remaining) {
      throw new Error(
        `Refund amount ${refundAmount} exceeds remaining refundable amount ${remaining}`,
      );
    }

    charge.amount_refunded += refundAmount;
    charge.refunded = charge.amount_refunded >= charge.amount;

    const refund: StripeRefundData = {
      id: `re_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      object: 'refund',
      charge: charge.id,
      amount: refundAmount,
      currency: charge.currency,
      status: 'succeeded',
      reason: params.reason ?? null,
      metadata: params.metadata ?? {},
    };
    this.refunds.set(refund.id, refund);
    this.idempotencyCache.set(idempotencyKey, refund);
    return structuredClone(refund);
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
    if (this.idempotencyCache.has(idempotencyKey)) {
      return structuredClone(this.idempotencyCache.get(idempotencyKey) as StripeCustomerData);
    }
    const existing = this.customers.get(id);
    if (!existing) throw new Error(`No such customer: ${id}`);
    if (fields.email !== undefined) existing.email = fields.email === '' ? null : fields.email;
    if (fields.name !== undefined) existing.name = fields.name === '' ? null : fields.name;
    if (fields.description !== undefined) {
      existing.description = fields.description === '' ? null : fields.description;
    }
    if (fields.metadata !== undefined) {
      const nextMeta = { ...existing.metadata };
      for (const [k, v] of Object.entries(fields.metadata)) {
        if (v === '' || v === null) {
          delete nextMeta[k];
        } else {
          nextMeta[k] = v;
        }
      }
      existing.metadata = nextMeta;
    }
    this.idempotencyCache.set(idempotencyKey, existing);
    return structuredClone(existing);
  }

  async updateSubscription(
    id: string,
    fields: {
      cancel_at_period_end?: boolean;
      metadata?: Record<string, string>;
      items?: Array<{ id?: string; price?: string; quantity?: number }>;
    },
    idempotencyKey: string,
  ): Promise<StripeSubscriptionData> {
    if (this.idempotencyCache.has(idempotencyKey)) {
      return structuredClone(this.idempotencyCache.get(idempotencyKey) as StripeSubscriptionData);
    }
    const existing = this.subscriptions.get(id);
    if (!existing) throw new Error(`No such subscription: ${id}`);
    if (fields.cancel_at_period_end !== undefined) {
      existing.cancel_at_period_end = fields.cancel_at_period_end;
    }
    if (fields.metadata !== undefined) {
      const nextMeta = { ...existing.metadata };
      for (const [k, v] of Object.entries(fields.metadata)) {
        if (v === '' || v === null) {
          delete nextMeta[k];
        } else {
          nextMeta[k] = v;
        }
      }
      existing.metadata = nextMeta;
    }
    if (fields.items !== undefined) {
      existing.items = fields.items.map((it, idx) => ({
        id: it.id ?? `si_${idx}`,
        price: it.price ?? 'price_custom',
        quantity: it.quantity ?? 1,
      }));
    }
    this.idempotencyCache.set(idempotencyKey, existing);
    return structuredClone(existing);
  }

  async cancelSubscription(
    id: string,
    cancelAtPeriodEnd: boolean,
    idempotencyKey: string,
  ): Promise<StripeSubscriptionData> {
    if (this.idempotencyCache.has(idempotencyKey)) {
      return structuredClone(this.idempotencyCache.get(idempotencyKey) as StripeSubscriptionData);
    }
    const existing = this.subscriptions.get(id);
    if (!existing) throw new Error(`No such subscription: ${id}`);
    if (cancelAtPeriodEnd) {
      existing.cancel_at_period_end = true;
    } else {
      existing.status = 'canceled';
      existing.cancel_at_period_end = false;
    }
    this.idempotencyCache.set(idempotencyKey, existing);
    return structuredClone(existing);
  }
}
