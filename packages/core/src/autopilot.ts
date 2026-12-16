import type { KezarEngine } from './engine.js';
import {
  KezarError,
  type ActorIdentity,
  type AutopilotRunResult,
  type ConnectorName,
  type InboundTriggerInput,
  type RefundEligibilityAssessment,
  type RefundEligibilityCheck,
} from './types.js';

const AUTOPILOT_ACTOR: ActorIdentity = {
  type: 'agent',
  id: 'kezar_autopilot',
  label: 'Kezar Autopilot',
};

const REFUND_REQUEST_RE =
  /\b(refund|overcharg\w*|double[- ]?charg\w*|duplicate|credit back|sla\s+(?:downtime\s+)?credit)\b/i;

const AUTOPILOT_TOOLS = [
  {
    name: 'pg_describe_schema',
    connector: 'postgres' as ConnectorName,
    description: 'List Postgres tables, columns, and primary keys.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'pg_query',
    connector: 'postgres' as ConnectorName,
    description: 'Execute a read-only SELECT query.',
    parameters: {
      type: 'object',
      properties: { sql: { type: 'string' }, params: { type: 'array', items: {} } },
      required: ['sql'],
    },
  },
  {
    name: 'pg_execute',
    connector: 'postgres' as ConnectorName,
    description: 'Stage a Postgres INSERT, UPDATE, or DELETE (with WHERE).',
    parameters: {
      type: 'object',
      properties: { sql: { type: 'string' }, params: { type: 'array', items: {} } },
      required: ['sql'],
    },
  },
  {
    name: 'stripe_list_customers',
    connector: 'stripe' as ConnectorName,
    description: 'List Stripe customers, optionally filtered by email.',
    parameters: {
      type: 'object',
      properties: { email: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  {
    name: 'stripe_list_charges',
    connector: 'stripe' as ConnectorName,
    description: 'List Stripe charges for a customer.',
    parameters: {
      type: 'object',
      properties: { customer: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  {
    name: 'stripe_create_refund',
    connector: 'stripe' as ConnectorName,
    description: 'Stage a Stripe refund (amount in cents). Produces $ref:stripe.refund.step_<seq>.id.',
    parameters: {
      type: 'object',
      properties: {
        charge: { type: 'string' },
        amount: { type: 'integer' },
        reason: { type: 'string' },
      },
      required: ['charge'],
    },
  },
  {
    name: 'stripe_cancel_subscription',
    connector: 'stripe' as ConnectorName,
    description: 'Stage a Stripe subscription cancellation.',
    parameters: {
      type: 'object',
      properties: {
        subscription_id: { type: 'string' },
        cancel_at_period_end: { type: 'boolean' },
      },
      required: ['subscription_id'],
    },
  },
  {
    name: 'email_send',
    connector: 'email' as ConnectorName,
    description: 'Stage an outbound customer email (held until PR merge).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        subject: { type: 'string' },
        body_text: { type: 'string' },
      },
      required: ['to', 'subject', 'body_text'],
    },
  },
  {
    name: 'http_call',
    connector: 'http' as ConnectorName,
    description: 'Call or stage a configured HTTP/CRM endpoint.',
    parameters: {
      type: 'object',
      properties: {
        endpoint: { type: 'string' },
        path_params: { type: 'object' },
        body: { type: 'object' },
      },
      required: ['endpoint'],
    },
  },
  {
    name: 'kezar_submit_pr',
    connector: null,
    description: 'Submit the staged mutations as an Action PR for human review.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['title', 'summary'],
    },
  },
] as const;

const TOOL_CONNECTOR_MAP = new Map<string, ConnectorName | null>(
  AUTOPILOT_TOOLS.map((t) => [t.name, t.connector]),
);

const SYSTEM_PROMPT = `You are Kezar Autopilot, an autonomous support & billing operations agent.
An inbound customer email, Slack message, or support ticket has arrived.

When a VERIFIED ELIGIBILITY & MERIT AUDIT block is included in the user prompt, Kezar has ALREADY queried Postgres (customers, subscriptions, plans, sla_incidents, refund_ledger) and Stripe and computed a deterministic code-enforced verdict. You MUST follow that verdict strictly — the tool runtime enforces it in code:

1. If the verdict is DENY:
   - Do NOT call stripe_create_refund or insert into refund_ledger (they are hard-blocked).
   - Stage exactly ONE polite, factual email_send explaining the exact verified reasons (citing charge IDs, plan price, and prior refunds).
   - Call kezar_submit_pr with "[DENIED — No Refund]" in the title and a concise summary.

2. If the verdict is APPROVE:
   - Step A: Call stripe_create_refund using the EXACT verified target charge ID and verified amount in cents. NEVER call email_send in the same batch as stripe_create_refund.
   - Step B: Once stripe_create_refund succeeds, insert the matching entry into refund_ledger using pg_execute with the returned $ref token (e.g. $ref:stripe.refund.step_N.id).
   - Step C: If a Ticket ID was provided and update_ticket is available, optionally resolve the CRM ticket.
   - Step D: Stage exactly ONE clear customer email_send confirming the exact refund amount and charge ID (referencing the $ref token or charge ID).
   - Step E: Call kezar_submit_pr with a crisp title (e.g. "Refund $55.00 for Alice Vance") and concise evidence summary.

3. If no pre-audit block is present (non-refund inquiry):
   - Investigate using read tools as needed, stage the minimal safe actions, and call kezar_submit_pr.

Every refund Action PR MUST end with a customer email_send and kezar_submit_pr.`;

export interface AutopilotOptions {
  provider?: 'auto' | 'gemini' | 'anthropic' | 'openai' | 'local_rules';
  geminiApiKey?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  model?: string;
  fetchFn?: typeof fetch;
}

interface VerifiedCustomer {
  id: string;
  email: string;
  name: string;
  tier?: string;
}

interface VerifiedPlan {
  id: string;
  name: string;
  price_cents: number;
  billing_interval?: string;
}

interface RefundClaimVerdict {
  steps: number;
  customer: VerifiedCustomer | null;
  subscription: { id: string; plan_id: string; status: string } | null;
  plan: VerifiedPlan | null;
  requested_cents: number;
  approved_cents: number | null;
  target_charge_id: string | null;
  reason_code: 'duplicate' | 'requested_by_customer';
  eligibility: RefundEligibilityAssessment;
}

interface AutopilotGuardState {
  refundStaged: boolean;
  ledgerStaged: boolean;
  emailedRecipients: Set<string>;
}

function parseDollarCents(text: string): number | null {
  const m1 = /\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text);
  if (m1) {
    return Math.round(Number(m1[1].replace(/,/g, '')) * 100);
  }
  const m2 = /(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:dollars|usd|bucks)\b/i.exec(text);
  if (m2) {
    return Math.round(Number(m2[1].replace(/,/g, '')) * 100);
  }
  return null;
}

function extractEmailAddress(text: string): string | null {
  const m = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text);
  return m ? m[0].toLowerCase() : null;
}

function extractTicketId(input: InboundTriggerInput): string | null {
  if (input.ticket_id?.trim()) return input.ticket_id.trim();
  const m = /\b(tkt_[A-Za-z0-9_]+)\b/i.exec(`${input.subject ?? ''} ${input.body}`);
  return m ? m[1] : null;
}

function fmtUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Deterministic Eligibility + Merit evaluator shared across ALL providers
 * (Gemini, Anthropic, OpenAI, and local_rules).
 *
 * Order of evaluation:
 *   1. Eligibility ("Can we refund?"): customer identity, matching charge balance,
 *      prior-refund guard on target charge, refund velocity limit.
 *   2. Merit ("Should we refund?"): duplicate-charge proof, SLA outage credit proof,
 *      or plan-price overcharge math (Stripe charge vs. contracted `plans.price_cents`).
 */
async function evaluateRefundClaim(
  engine: KezarEngine,
  sessionId: string,
  input: InboundTriggerInput,
): Promise<RefundClaimVerdict> {
  const fullText = `${input.from ?? ''} ${input.subject ?? ''} ${input.body}`;
  const lower = fullText.toLowerCase();
  const cfg = engine.getConfigSummary();
  const refundPolicy = cfg.connectors.stripe.refund_policy ?? {
    max_refunds_per_customer: 2,
    require_matching_charge: true,
    require_duplicate_proof_for_duplicate_claims: true,
  };

  let steps = 0;
  const checks: RefundEligibilityCheck[] = [];
  const requestedCents = parseDollarCents(fullText) ?? 5000;
  const claimsDuplicate = /\b(double[- ]?charg\w*|duplicate|charged twice)\b/i.test(lower);
  const claimsSla = /\b(sla|outage|downtime)\b/i.test(lower);
  const explicitEmail = extractEmailAddress(fullText);

  // Discover available tables so we gracefully support both full sandbox schemas
  // (with plans + sla_incidents) and minimal Postgres schemas.
  const tableNames = new Set<string>();
  if (cfg.connectors.postgres.enabled) {
    try {
      const schemaRes = await engine.invoke(
        sessionId,
        'postgres',
        'pg_describe_schema',
        {},
        AUTOPILOT_ACTOR,
      );
      steps++;
      const tables = Array.isArray(schemaRes.virtual_output.tables)
        ? (schemaRes.virtual_output.tables as Array<{ table?: string; name?: string }>)
        : [];
      for (const t of tables) {
        const raw = String(t.table ?? t.name ?? '').replace(/^public\./, '').toLowerCase();
        if (raw) tableNames.add(raw);
      }
    } catch {
      // ignore schema introspection failures
    }
  }

  // 1. Eligibility: Customer identity in Postgres
  let customer: VerifiedCustomer | null = null;
  if (cfg.connectors.postgres.enabled) {
    const allCustRes = await engine.invoke(
      sessionId,
      'postgres',
      'pg_query',
      { sql: 'SELECT * FROM customers' },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const rows = (allCustRes.virtual_output.rows ?? []) as Array<Record<string, unknown>>;
    const matched =
      rows.find((r) => explicitEmail && String(r.email ?? '').toLowerCase() === explicitEmail) ??
      rows.find((r) => {
        const firstName = String(r.name ?? '').split(/\s+/)[0]?.toLowerCase() ?? '';
        return firstName.length >= 2 && lower.includes(firstName);
      });
    if (matched) {
      customer = {
        id: String(matched.id),
        email: String(matched.email),
        name: String(matched.name),
        tier: typeof matched.tier === 'string' ? matched.tier : undefined,
      };
    }
  }

  if (!customer) {
    checks.push({
      check: 'customer_identity',
      passed: false,
      detail: `No customer account matched "${explicitEmail ?? input.from ?? 'unknown sender'}" in Postgres.`,
    });
  } else {
    checks.push({
      check: 'customer_identity',
      passed: true,
      detail: `Verified customer ${customer.name} (${customer.email}, id=${customer.id}${customer.tier ? `, tier=${customer.tier}` : ''}).`,
    });
  }

  // Lookup subscription + contracted plan (if `plans` table exists)
  let subscription: { id: string; plan_id: string; status: string } | null = null;
  let plan: VerifiedPlan | null = null;
  if (cfg.connectors.postgres.enabled && customer && tableNames.has('subscriptions')) {
    const subRes = await engine.invoke(
      sessionId,
      'postgres',
      'pg_query',
      { sql: 'SELECT id, status, plan_id FROM subscriptions WHERE customer_id = $1', params: [customer.id] },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const subs = (subRes.virtual_output.rows ?? []) as Array<{
      id: string;
      status: string;
      plan_id: string;
    }>;
    subscription = subs[0] ?? null;

    if (subscription && tableNames.has('plans')) {
      const planRes = await engine.invoke(
        sessionId,
        'postgres',
        'pg_query',
        {
          sql: 'SELECT id, name, price_cents, billing_interval FROM plans WHERE id = $1',
          params: [subscription.plan_id],
        },
        AUTOPILOT_ACTOR,
      );
      steps++;
      const plans = (planRes.virtual_output.rows ?? []) as Array<Record<string, unknown>>;
      if (plans[0]) {
        plan = {
          id: String(plans[0].id),
          name: String(plans[0].name),
          price_cents: Number(plans[0].price_cents),
          billing_interval:
            typeof plans[0].billing_interval === 'string' ? plans[0].billing_interval : undefined,
        };
      }
    }
  }

  // 2. Eligibility: Stripe customer & charges
  type ChargeRow = { id: string; amount: number; amount_refunded: number };
  let chargeList: ChargeRow[] = [];
  if (customer && cfg.connectors.stripe.enabled) {
    const stCusts = await engine.invoke(
      sessionId,
      'stripe',
      'stripe_list_customers',
      { email: customer.email },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const scList = (stCusts.virtual_output.data ?? []) as Array<{ id: string }>;
    if (scList[0]?.id) {
      const stCharges = await engine.invoke(
        sessionId,
        'stripe',
        'stripe_list_charges',
        { customer: scList[0].id },
        AUTOPILOT_ACTOR,
      );
      steps++;
      chargeList = (stCharges.virtual_output.data ?? []) as ChargeRow[];
    }
  }

  // Prefer completely un-refunded charges first (so a fresh clean charge is selected
  // over an older partially-refunded charge). For duplicate claims, prefer one of the
  // duplicated-amount un-refunded charges.
  const unrefundedByAmount = new Map<number, ChargeRow[]>();
  for (const c of chargeList) {
    if (c.amount - c.amount_refunded > 0 && c.amount_refunded === 0) {
      const list = unrefundedByAmount.get(c.amount) ?? [];
      list.push(c);
      unrefundedByAmount.set(c.amount, list);
    }
  }

  let targetCharge: ChargeRow | undefined;
  if (claimsDuplicate) {
    const dupBucket = [...unrefundedByAmount.values()].find(
      (list) => list.length >= 2 && list[0].amount >= requestedCents,
    );
    targetCharge = dupBucket?.[0];
  }
  if (!targetCharge) {
    targetCharge =
      chargeList.find((c) => c.amount_refunded === 0 && c.amount >= requestedCents) ??
      chargeList.find((c) => c.amount - c.amount_refunded >= requestedCents);
  }

  if (refundPolicy.require_matching_charge) {
    if (targetCharge) {
      checks.push({
        check: 'matching_charge_balance',
        passed: true,
        detail: `Found charge ${targetCharge.id} (${fmtUsd(targetCharge.amount)} charged, ${fmtUsd(targetCharge.amount - targetCharge.amount_refunded)} refundable).`,
      });
    } else {
      const summaryCharges =
        chargeList.length === 0
          ? 'no Stripe charges on file'
          : chargeList
              .map(
                (c) =>
                  `${c.id} (${fmtUsd(c.amount)}, ${fmtUsd(c.amount - c.amount_refunded)} remaining)`,
              )
              .join(', ');
      checks.push({
        check: 'matching_charge_balance',
        passed: false,
        detail: `Requested ${fmtUsd(requestedCents)} exceeds available refundable balance (${summaryCharges}).`,
      });
    }
  }

  // 3. Eligibility: Prior-refund guard on the target charge (when contracted plans exist)
  if (plan && targetCharge && targetCharge.amount_refunded > 0) {
    const netBilled = targetCharge.amount - targetCharge.amount_refunded;
    if (!claimsSla && netBilled <= plan.price_cents) {
      checks.push({
        check: 'charge_prior_refund_guard',
        passed: false,
        detail: `Charge ${targetCharge.id} already had ${fmtUsd(targetCharge.amount_refunded)} refunded (net billed ${fmtUsd(netBilled)} vs. ${fmtUsd(plan.price_cents)} ${plan.name} plan). Repeat refunds require documentation.`,
      });
    }
  }

  // 4. Eligibility: Prior refund velocity in Postgres refund_ledger
  if (cfg.connectors.postgres.enabled && customer && tableNames.has('refund_ledger')) {
    const ledgerRes = await engine.invoke(
      sessionId,
      'postgres',
      'pg_query',
      {
        sql: 'SELECT id, stripe_refund_id, amount_cents FROM refund_ledger WHERE customer_id = $1',
        params: [customer.id],
      },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const priorRefunds = (ledgerRes.virtual_output.rows ?? []) as Array<{
      id: number;
      stripe_refund_id: string;
      amount_cents: number;
    }>;
    if (priorRefunds.length >= refundPolicy.max_refunds_per_customer) {
      checks.push({
        check: 'refund_velocity_limit',
        passed: false,
        detail: `Customer already has ${priorRefunds.length} prior refund(s) in refund_ledger (limit: ${refundPolicy.max_refunds_per_customer}).`,
      });
    } else {
      checks.push({
        check: 'refund_velocity_limit',
        passed: true,
        detail: `${priorRefunds.length}/${refundPolicy.max_refunds_per_customer} prior refunds on file.`,
      });
    }
  }

  // 5. MERIT CHECKS ("Should we refund? Did an actual overcharge, duplicate, or SLA incident occur?")
  const exceedsPolicyCap = requestedCents > cfg.connectors.stripe.max_total_refund_cents;

  if (claimsDuplicate && refundPolicy.require_duplicate_proof_for_duplicate_claims) {
    const hasUnrefundedDuplicate = [...unrefundedByAmount.values()].some(
      (list) => list.length >= 2 && list[0].amount >= requestedCents,
    );
    if (hasUnrefundedDuplicate) {
      const dupList = [...unrefundedByAmount.values()].find(
        (list) => list.length >= 2 && list[0].amount >= requestedCents,
      )!;
      checks.push({
        check: 'duplicate_charge_proof',
        passed: true,
        detail: `Merit verified: ${dupList.length} identical un-refunded ${fmtUsd(dupList[0].amount)} charges found in Stripe (${dupList.map((c) => c.id).join(', ')}).`,
      });
    } else {
      checks.push({
        check: 'duplicate_charge_proof',
        passed: false,
        detail: `No duplicate charge found: Stripe shows ${chargeList.length} total charge(s) with no 2+ un-refunded charges of identical amount${plan ? ` (contracted ${plan.name} plan is ${fmtUsd(plan.price_cents)})` : ''}.`,
      });
    }
  } else if (claimsSla && tableNames.has('sla_incidents') && customer) {
    const slaRes = await engine.invoke(
      sessionId,
      'postgres',
      'pg_query',
      { sql: 'SELECT id, title, eligible_tiers, credit_cents FROM sla_incidents WHERE active = TRUE' },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const incidents = (slaRes.virtual_output.rows ?? []) as Array<{
      id: string;
      title: string;
      eligible_tiers: string;
      credit_cents: number;
    }>;
    const customerTier = (customer.tier ?? '').toLowerCase();
    const matchedInc = incidents.find((inc) => {
      const tiers = inc.eligible_tiers
        .toLowerCase()
        .split(',')
        .map((s) => s.trim());
      return tiers.includes('all') || (customerTier && tiers.includes(customerTier));
    });
    if (matchedInc && requestedCents <= matchedInc.credit_cents) {
      checks.push({
        check: 'sla_credit_merit',
        passed: true,
        detail: `Merit verified: active incident ${matchedInc.id} ("${matchedInc.title}") entitles ${customer.tier ?? 'account'} tier to up to ${fmtUsd(matchedInc.credit_cents)} SLA credit.`,
      });
    } else if (matchedInc) {
      checks.push({
        check: 'sla_credit_merit',
        passed: false,
        detail: `Requested ${fmtUsd(requestedCents)} exceeds verified SLA credit cap of ${fmtUsd(matchedInc.credit_cents)} for incident ${matchedInc.id}.`,
      });
    } else {
      checks.push({
        check: 'sla_credit_merit',
        passed: false,
        detail: `No active SLA outage credit applies to ${customer.tier ?? 'this'} tier.`,
      });
    }
  } else if (plan && targetCharge && !exceedsPolicyCap) {
    // Compare actual net Stripe charge against contracted plan price
    const netBilled = targetCharge.amount - targetCharge.amount_refunded;
    const overchargeCents = netBilled - plan.price_cents;
    if (overchargeCents >= requestedCents) {
      checks.push({
        check: 'plan_price_merit',
        passed: true,
        detail: `Merit verified: billed ${fmtUsd(targetCharge.amount)} vs. contracted ${plan.name} plan (${fmtUsd(plan.price_cents)}) — proven ${fmtUsd(overchargeCents)} overcharge.`,
      });
    } else if (overchargeCents > 0) {
      checks.push({
        check: 'plan_price_merit',
        passed: false,
        detail: `Requested ${fmtUsd(requestedCents)}, but net charge (${fmtUsd(netBilled)}) only exceeds contracted ${plan.name} plan (${fmtUsd(plan.price_cents)}) by ${fmtUsd(overchargeCents)}.`,
      });
    } else {
      checks.push({
        check: 'plan_price_merit',
        passed: false,
        detail: `No overcharge detected: net charge (${fmtUsd(netBilled)}) matches or is below contracted ${plan.name} plan price (${fmtUsd(plan.price_cents)}).`,
      });
    }
  }

  const failedCheck = checks.find((c) => !c.passed);
  const eligibility: RefundEligibilityAssessment = failedCheck
    ? {
        decision: 'DENY',
        reason: failedCheck.detail,
        checks,
      }
    : {
        decision: 'APPROVE',
        reason: `Verified eligible & merited for ${fmtUsd(requestedCents)} refund on ${targetCharge?.id ?? 'charge'}.`,
        checks,
      };

  return {
    steps,
    customer,
    subscription,
    plan,
    requested_cents: requestedCents,
    approved_cents: failedCheck ? null : requestedCents,
    target_charge_id: failedCheck ? null : (targetCharge?.id ?? null),
    reason_code: claimsDuplicate ? 'duplicate' : 'requested_by_customer',
    eligibility,
  };
}

function formatVerdictBrief(verdict: RefundClaimVerdict): string {
  const lines: string[] = [
    '=== VERIFIED ELIGIBILITY & MERIT AUDIT (CODE-ENFORCED) ===',
    `Decision: ${verdict.eligibility.decision}`,
    `Reason: ${verdict.eligibility.reason}`,
  ];
  if (verdict.customer) {
    lines.push(
      `Customer: ${verdict.customer.name} (${verdict.customer.email}, pg_id=${verdict.customer.id}${verdict.customer.tier ? `, tier=${verdict.customer.tier}` : ''})`,
    );
  }
  if (verdict.subscription) {
    lines.push(
      `Subscription: ${verdict.subscription.id} (plan_id=${verdict.subscription.plan_id}, status=${verdict.subscription.status})`,
    );
  }
  if (verdict.plan) {
    lines.push(
      `Contracted Plan: ${verdict.plan.name} (${fmtUsd(verdict.plan.price_cents)}${verdict.plan.billing_interval ? `/${verdict.plan.billing_interval}` : ''})`,
    );
  }
  if (verdict.eligibility.decision === 'APPROVE' && verdict.target_charge_id && verdict.approved_cents !== null) {
    lines.push(`Verified Target Charge: ${verdict.target_charge_id}`);
    lines.push(`Verified Refund Amount: ${verdict.approved_cents} cents (${fmtUsd(verdict.approved_cents)})`);
    lines.push(`Verified Stripe Reason: ${verdict.reason_code}`);
  }
  lines.push('Checks:');
  for (const c of verdict.eligibility.checks) {
    lines.push(`  - [${c.passed ? 'PASS' : 'FAIL'}] ${c.check}: ${c.detail}`);
  }
  lines.push('=== END VERIFIED AUDIT ===');
  return lines.join('\n');
}

/**
 * Hard code-level tool execution gate shared by Gemini, Anthropic, and OpenAI loops.
 * Prevents LLMs from ignoring the Eligibility & Merit verdict, picking the wrong charge,
 * refunding an unauthorized amount, batching premature emails, or sending duplicate emails.
 */
async function executeGuardedToolCall(
  engine: KezarEngine,
  sessionId: string,
  tName: string,
  tArgs: Record<string, unknown>,
  triggerMeta: Record<string, unknown>,
  verdict: RefundClaimVerdict | undefined,
  guard: AutopilotGuardState,
): Promise<{ submitted: boolean; summary?: string; response: Record<string, unknown> }> {
  if (tName === 'stripe_create_refund') {
    if (verdict?.eligibility.decision === 'DENY') {
      throw new Error(
        `HARD_GATE_BLOCKED: Refund DENIED by Kezar Eligibility & Merit Gate (${verdict.eligibility.reason}). Do NOT call stripe_create_refund or insert into refund_ledger. Stage ONLY a polite denial email_send and call kezar_submit_pr with "[DENIED — No Refund]" in the title.`,
      );
    }
    if (guard.refundStaged) {
      throw new Error(
        'HARD_GATE_BLOCKED: A Stripe refund is already staged in this PR. Proceed to refund_ledger, email_send, and kezar_submit_pr.',
      );
    }
    if (verdict?.target_charge_id && String(tArgs.charge ?? '') !== verdict.target_charge_id) {
      throw new Error(
        `HARD_GATE_BLOCKED: Must refund verified target charge "${verdict.target_charge_id}" (not "${String(tArgs.charge ?? '')}").`,
      );
    }
    if (
      verdict?.approved_cents !== null &&
      verdict?.approved_cents !== undefined &&
      Number(tArgs.amount) !== verdict.approved_cents
    ) {
      throw new Error(
        `HARD_GATE_BLOCKED: Must refund exact verified amount ${verdict.approved_cents} cents (${fmtUsd(verdict.approved_cents)}).`,
      );
    }
  }

  if (tName === 'pg_execute') {
    const sql = String(tArgs.sql ?? '').toLowerCase();
    if (sql.includes('refund_ledger')) {
      if (verdict?.eligibility.decision === 'DENY') {
        throw new Error(
          'HARD_GATE_BLOCKED: Refund was DENIED — do NOT insert into refund_ledger. Stage ONLY the denial email_send and call kezar_submit_pr.',
        );
      }
      if (verdict?.eligibility.decision === 'APPROVE' && !guard.refundStaged) {
        throw new Error(
          'HARD_GATE_BLOCKED: Call stripe_create_refund first and wait for its $ref token before inserting into refund_ledger.',
        );
      }
    }
  }

  if (tName === 'email_send') {
    const to = String(tArgs.to ?? '').trim().toLowerCase();
    if (verdict?.eligibility.decision === 'APPROVE' && !guard.refundStaged) {
      throw new Error(
        'HARD_GATE_BLOCKED: Stage stripe_create_refund (and refund_ledger) first before calling email_send.',
      );
    }
    if (to && guard.emailedRecipients.has(to)) {
      throw new Error(
        `HARD_GATE_BLOCKED: An email to ${to} is already staged in this PR. Call kezar_submit_pr now.`,
      );
    }
  }

  if (tName === 'kezar_submit_pr') {
    if (verdict?.eligibility.decision === 'APPROVE' && !guard.refundStaged) {
      throw new Error(
        `HARD_GATE_BLOCKED: Verified refund (${verdict.approved_cents} cents on ${verdict.target_charge_id}) has not been staged yet. Call stripe_create_refund first.`,
      );
    }
    if (verdict && guard.emailedRecipients.size === 0 && verdict.customer?.email) {
      throw new Error(
        `HARD_GATE_BLOCKED: Stage one customer email_send to ${verdict.customer.email} before calling kezar_submit_pr.`,
      );
    }
    let title = String(tArgs.title ?? 'Autopilot Action PR').trim();
    if (verdict?.eligibility.decision === 'DENY' && !/^\[DENI(ED|Y)/i.test(title)) {
      title = `[DENIED — No Refund] ${title}`;
    }
    const summaryText = String(tArgs.summary ?? '');
    const res = await engine.submit(sessionId, title, summaryText, AUTOPILOT_ACTOR, triggerMeta);
    return {
      submitted: true,
      summary: summaryText || res.session.title,
      response: { status: res.session.status, submitted: true },
    };
  }

  const connector = TOOL_CONNECTOR_MAP.get(tName);
  if (!connector) throw new Error(`Unknown tool ${tName}`);
  const res = await engine.invoke(sessionId, connector, tName, tArgs, AUTOPILOT_ACTOR);

  if (tName === 'stripe_create_refund') {
    guard.refundStaged = true;
  } else if (tName === 'pg_execute' && String(tArgs.sql ?? '').toLowerCase().includes('refund_ledger')) {
    guard.ledgerStaged = true;
  } else if (tName === 'email_send') {
    const to = String(tArgs.to ?? '').trim().toLowerCase();
    if (to) guard.emailedRecipients.add(to);
  }

  return {
    submitted: false,
    response: {
      seq: res.op.seq,
      virtual_output: res.virtual_output,
      policy_results: res.policy_results,
    },
  };
}

async function runGeminiLoop(
  engine: KezarEngine,
  sessionId: string,
  userMessage: string,
  triggerMeta: Record<string, unknown>,
  verdict: RefundClaimVerdict | undefined,
  apiKey: string,
  model: string,
  fetchFn: typeof fetch,
): Promise<{ submitted: boolean; steps: number; summary: string }> {
  const contents: Array<Record<string, unknown>> = [
    { role: 'user', parts: [{ text: userMessage }] },
  ];
  let steps = 0;
  let submitted = false;
  let summary = '';
  const guard: AutopilotGuardState = {
    refundStaged: false,
    ledgerStaged: false,
    emailedRecipients: new Set(),
  };

  const functionDeclarations = AUTOPILOT_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let nudgedToFinish = false;

  for (let turn = 0; turn < 12; turn++) {
    let resp!: Response;
    for (let attempt = 0; attempt < 4; attempt++) {
      resp = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          tools: [{ functionDeclarations }],
          contents,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (resp.status !== 429) break;
      const retryAfterSec = Number(resp.headers.get('retry-after') ?? 0);
      const waitMs =
        retryAfterSec > 0 && retryAfterSec <= 20 ? retryAfterSec * 1000 : 2000 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, waitMs));
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new KezarError(
        'AUTOPILOT_LLM_ERROR',
        `Gemini API returned ${resp.status}: ${errText.slice(0, 200)}`,
        502,
      );
    }
    const data = (await resp.json()) as {
      candidates?: Array<{
        content?: {
          role?: string;
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };
    const modelContent = data.candidates?.[0]?.content;
    const parts = modelContent?.parts ?? [];
    if (parts.length === 0) break;
    contents.push({ role: 'model', parts });

    const fnCalls = parts.filter((p) => p.functionCall);
    if (fnCalls.length === 0) {
      if (!submitted && !nudgedToFinish && turn < 10) {
        nudgedToFinish = true;
        contents.push({
          role: 'user',
          parts: [
            {
              text: 'Please finish the workflow: stage any remaining required tool call (including customer email_send) and call kezar_submit_pr now.',
            },
          ],
        });
        continue;
      }
      break;
    }

    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCalls) {
      const fc = part.functionCall!;
      const tName = fc.name;
      const tArgs = fc.args ?? {};
      steps++;
      try {
        const res = await executeGuardedToolCall(
          engine,
          sessionId,
          tName,
          tArgs,
          triggerMeta,
          verdict,
          guard,
        );
        if (res.submitted) {
          submitted = true;
          summary = res.summary ?? summary;
        }
        responseParts.push({
          functionResponse: {
            name: tName,
            response: res.response,
          },
        });
      } catch (err) {
        responseParts.push({
          functionResponse: {
            name: tName,
            response: { error: (err as Error).message },
          },
        });
      }
    }
    contents.push({ role: 'user', parts: responseParts });
    if (submitted) break;
  }

  return { submitted, steps, summary };
}

async function runAnthropicLoop(
  engine: KezarEngine,
  sessionId: string,
  userMessage: string,
  triggerMeta: Record<string, unknown>,
  verdict: RefundClaimVerdict | undefined,
  apiKey: string,
  model: string,
  fetchFn: typeof fetch,
): Promise<{ submitted: boolean; steps: number; summary: string }> {
  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: userMessage }];
  let steps = 0;
  let submitted = false;
  let summary = '';
  const guard: AutopilotGuardState = {
    refundStaged: false,
    ledgerStaged: false,
    emailedRecipients: new Set(),
  };

  const tools = AUTOPILOT_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  for (let turn = 0; turn < 12; turn++) {
    const resp = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      throw new KezarError('AUTOPILOT_LLM_ERROR', `Anthropic API returned ${resp.status}`, 502);
    }
    const data = (await resp.json()) as {
      content: Array<{ type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string }>;
    };
    messages.push({ role: 'assistant', content: data.content });

    const toolUses = data.content.filter((b) => b.type === 'tool_use');
    if (toolUses.length === 0) break;

    const toolResults: Array<Record<string, unknown>> = [];
    for (const tu of toolUses) {
      const tName = tu.name ?? '';
      const tArgs = tu.input ?? {};
      steps++;
      try {
        const res = await executeGuardedToolCall(
          engine,
          sessionId,
          tName,
          tArgs,
          triggerMeta,
          verdict,
          guard,
        );
        if (res.submitted) {
          submitted = true;
          summary = res.summary ?? summary;
        }
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: JSON.stringify(res.response),
        });
      } catch (err) {
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          is_error: true,
          content: (err as Error).message,
        });
      }
    }
    messages.push({ role: 'user', content: toolResults });
    if (submitted) break;
  }

  return { submitted, steps, summary };
}

async function runOpenAiLoop(
  engine: KezarEngine,
  sessionId: string,
  userMessage: string,
  triggerMeta: Record<string, unknown>,
  verdict: RefundClaimVerdict | undefined,
  apiKey: string,
  model: string,
  fetchFn: typeof fetch,
): Promise<{ submitted: boolean; steps: number; summary: string }> {
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userMessage },
  ];
  let steps = 0;
  let submitted = false;
  let summary = '';
  const guard: AutopilotGuardState = {
    refundStaged: false,
    ledgerStaged: false,
    emailedRecipients: new Set(),
  };

  const tools = AUTOPILOT_TOOLS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  for (let turn = 0; turn < 12; turn++) {
    const resp = await fetchFn('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, messages, tools }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      throw new KezarError('AUTOPILOT_LLM_ERROR', `OpenAI API returned ${resp.status}`, 502);
    }
    const data = (await resp.json()) as {
      choices: Array<{
        message: {
          role: string;
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    const msg = data.choices[0]?.message;
    if (!msg) break;
    messages.push(msg);

    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) break;

    for (const tc of calls) {
      const tName = tc.function.name;
      const tArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      steps++;
      try {
        const res = await executeGuardedToolCall(
          engine,
          sessionId,
          tName,
          tArgs,
          triggerMeta,
          verdict,
          guard,
        );
        if (res.submitted) {
          submitted = true;
          summary = res.summary ?? summary;
        }
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(res.response),
        });
      } catch (err) {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify({ error: (err as Error).message }),
        });
      }
    }
    if (submitted) break;
  }

  return { submitted, steps, summary };
}

/**
 * Deterministic $0 local triage runner for testing inbound emails / Slack tickets
 * without requiring an external LLM API key. Uses the exact same shared
 * Eligibility + Merit evaluator as LLM providers.
 */
async function runLocalRulesTriage(
  engine: KezarEngine,
  sessionId: string,
  input: InboundTriggerInput,
  preVerdict?: RefundClaimVerdict,
): Promise<{
  steps: number;
  summary: string;
  title: string;
  eligibility?: RefundEligibilityAssessment;
}> {
  const fullText = `${input.from ?? ''} ${input.subject ?? ''} ${input.body}`;
  const lower = fullText.toLowerCase();
  const cfg = engine.getConfigSummary();
  const explicitEmail = extractEmailAddress(fullText);
  let steps = preVerdict?.steps ?? 0;

  // 1. Identify customer (reuse preVerdict if refund audit already ran)
  let customer: VerifiedCustomer | null = preVerdict?.customer ?? null;
  if (!preVerdict && cfg.connectors.postgres.enabled) {
    const allCustRes = await engine.invoke(
      sessionId,
      'postgres',
      'pg_query',
      { sql: 'SELECT * FROM customers' },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const rows = (allCustRes.virtual_output.rows ?? []) as Array<Record<string, unknown>>;
    const matched =
      rows.find((r) => explicitEmail && String(r.email ?? '').toLowerCase() === explicitEmail) ??
      rows.find((r) => {
        const firstName = String(r.name ?? '').split(/\s+/)[0]?.toLowerCase() ?? '';
        return firstName.length >= 2 && lower.includes(firstName);
      });
    if (matched) {
      customer = {
        id: String(matched.id),
        email: String(matched.email),
        name: String(matched.name),
        tier: typeof matched.tier === 'string' ? matched.tier : undefined,
      };
    }
  }

  const actionsTaken: string[] = [];
  let refundRefToken: string | null = null;
  let refundCents: number | null = null;
  const eligibility = preVerdict?.eligibility;

  // 2. Reactivate / fix subscription if requested
  if (
    cfg.connectors.postgres.enabled &&
    customer &&
    /\b(reactivate|past_due|past due|stuck|restore|activate)\b/i.test(lower)
  ) {
    const subRes = await engine.invoke(
      sessionId,
      'postgres',
      'pg_query',
      { sql: 'SELECT id, status, plan_id FROM subscriptions WHERE customer_id = $1', params: [customer.id] },
      AUTOPILOT_ACTOR,
    );
    steps++;
    const subs = (subRes.virtual_output.rows ?? []) as Array<{ id: string; status: string }>;
    const targetSub = subs.find((s) => s.status !== 'active') ?? subs[0];
    if (targetSub) {
      await engine.invoke(
        sessionId,
        'postgres',
        'pg_execute',
        { sql: "UPDATE subscriptions SET status = 'active' WHERE id = $1", params: [targetSub.id] },
        AUTOPILOT_ACTOR,
      );
      steps++;
      actionsTaken.push(`reactivated ${targetSub.id}`);
    }
  }

  // 3. Stage refund if verified eligible & merited
  if (preVerdict) {
    if (preVerdict.eligibility.decision === 'DENY') {
      actionsTaken.push(`DENIED refund: ${preVerdict.eligibility.reason}`);
    } else if (preVerdict.target_charge_id && preVerdict.approved_cents !== null) {
      const refRes = await engine.invoke(
        sessionId,
        'stripe',
        'stripe_create_refund',
        {
          charge: preVerdict.target_charge_id,
          amount: preVerdict.approved_cents,
          reason: preVerdict.reason_code,
        },
        AUTOPILOT_ACTOR,
      );
      steps++;
      refundCents = preVerdict.approved_cents;
      refundRefToken = `$ref:stripe.refund.step_${refRes.op.seq}.id`;
      actionsTaken.push(`refunded ${fmtUsd(refundCents)} on ${preVerdict.target_charge_id}`);

      if (cfg.connectors.postgres.enabled && customer) {
        await engine.invoke(
          sessionId,
          'postgres',
          'pg_execute',
          {
            sql: `INSERT INTO refund_ledger (customer_id, stripe_refund_id, amount_cents) VALUES ($1, ${refundRefToken}, $2)`,
            params: [customer.id, refundCents],
          },
          AUTOPILOT_ACTOR,
        );
        steps++;
        actionsTaken.push('logged refund_ledger entry');
      }
    }
  }

  // 4. Patch CRM ticket if ticket_id present and HTTP connector enabled (only if not denied)
  const ticketId = extractTicketId(input);
  if (
    ticketId &&
    eligibility?.decision !== 'DENY' &&
    cfg.connectors.http.enabled &&
    cfg.connectors.http.endpoints.some((e) => e.name === 'update_ticket')
  ) {
    await engine.invoke(
      sessionId,
      'http',
      'http_call',
      {
        endpoint: 'update_ticket',
        path_params: { id: ticketId },
        body: {
          status: 'resolved',
          ...(refundRefToken ? { refund_id: refundRefToken } : {}),
        },
      },
      AUTOPILOT_ACTOR,
    );
    steps++;
    actionsTaken.push(`resolved CRM ${ticketId}`);
  }

  // 5. Draft outbound email (confirmation if approved, polite evidence-backed explanation if denied)
  const recipient = customer?.email ?? explicitEmail;
  if (cfg.connectors.email.enabled && recipient) {
    const firstName = customer?.name.split(/\s+/)[0] ?? 'there';
    if (eligibility?.decision === 'DENY') {
      await engine.invoke(
        sessionId,
        'email',
        'email_send',
        {
          to: recipient,
          subject: input.subject ? `Re: ${input.subject}` : 'Update on your refund request',
          body_text: [
            `Hi ${firstName},`,
            '',
            'We reviewed your billing history in Stripe, your contracted plan, and our account ledger regarding your refund request, and we were unable to approve an automatic refund at this time:',
            '',
            `• ${eligibility.reason}`,
            '',
            'If you have a receipt or transaction ID that differs from what we see on file, please reply with those details and our team will take another look.',
            '',
            'Best,',
            'Support Team',
          ].join('\n'),
        },
        AUTOPILOT_ACTOR,
      );
      steps++;
      actionsTaken.push(`drafted denial explanation email to ${recipient}`);
    } else {
      const refundLine =
        refundCents !== null && refundRefToken
          ? `We have issued a ${fmtUsd(refundCents)} refund to your original payment method (reference: ${refundRefToken}).`
          : 'We have updated your account as requested.';
      await engine.invoke(
        sessionId,
        'email',
        'email_send',
        {
          to: recipient,
          subject: input.subject
            ? `Re: ${input.subject}`
            : refundCents !== null
              ? `Your ${fmtUsd(refundCents)} refund is confirmed`
              : 'Update on your support request',
          body_text: `Hi ${firstName},\n\n${refundLine}\n\nLet us know if you need anything else.\n\nBest,\nSupport Team`,
        },
        AUTOPILOT_ACTOR,
      );
      steps++;
      actionsTaken.push(`drafted email to ${recipient}`);
    }
  }

  const sourceTag =
    input.source === 'email'
      ? 'Inbound Email'
      : input.source === 'slack'
        ? `Slack ${input.channel ?? '#support'}`
        : 'Inbound Ticket';
  const who = customer?.name ?? input.from ?? 'customer';
  const title =
    eligibility?.decision === 'DENY'
      ? `[DENIED — No Refund] ${who}: ${input.subject?.trim() || 'Refund request unsupported'}`
      : refundCents !== null
        ? `[${sourceTag}] Refund ${who} ${fmtUsd(refundCents)}`
        : `[${sourceTag}] ${input.subject?.trim() || `Triage request from ${who}`}`;
  const summary =
    actionsTaken.length > 0
      ? `Autopilot triaged ${sourceTag.toLowerCase()} from ${input.from ?? who}: ${actionsTaken.join(', ')}.`
      : `Autopilot inspected ${sourceTag.toLowerCase()} from ${input.from ?? who}.`;

  await engine.submit(sessionId, title, summary, AUTOPILOT_ACTOR, {
    trigger: {
      source: input.source,
      from: input.from ?? null,
      subject: input.subject ?? null,
      body: input.body,
    },
    ...(eligibility ? { eligibility } : {}),
  });
  return { steps, summary, title, eligibility };
}

export async function runAutopilotTriage(
  engine: KezarEngine,
  input: InboundTriggerInput,
  uiUrl: string,
  options: AutopilotOptions = {},
): Promise<AutopilotRunResult> {
  if (!input.body || !input.body.trim()) {
    throw new KezarError('INVALID_INPUT', 'Inbound trigger requires a non-empty body.', 400);
  }

  const fetchFn = options.fetchFn ?? fetch;
  const geminiKey =
    options.geminiApiKey ??
    process.env.GEMINI_API_KEY?.trim() ??
    process.env.GOOGLE_API_KEY?.trim();
  const anthropicKey = options.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY?.trim();
  const openaiKey = options.openaiApiKey ?? process.env.OPENAI_API_KEY?.trim();

  let provider: 'gemini' | 'anthropic' | 'openai' | 'local_rules';
  if (options.provider && options.provider !== 'auto') {
    provider = options.provider;
  } else if (geminiKey) {
    provider = 'gemini';
  } else if (anthropicKey) {
    provider = 'anthropic';
  } else if (openaiKey) {
    provider = 'openai';
  } else {
    provider = 'local_rules';
  }

  const initialTitle =
    input.subject?.trim() ||
    `[${input.source.toUpperCase()}] ${input.body.trim().slice(0, 60)}`;
  const session = engine.createSession(initialTitle, AUTOPILOT_ACTOR);

  // Run deterministic Eligibility + Merit audit FIRST for any refund/overcharge/credit request.
  // Shared across ALL providers so LLMs can never ignore eligibility or merit rules.
  const fullText = `${input.from ?? ''} ${input.subject ?? ''} ${input.body}`;
  const isRefundRequest =
    engine.getConfigSummary().connectors.stripe.enabled && REFUND_REQUEST_RE.test(fullText);
  const verdict = isRefundRequest
    ? await evaluateRefundClaim(engine, session.id, input)
    : undefined;

  const triggerMeta: Record<string, unknown> = {
    trigger: {
      source: input.source,
      from: input.from ?? null,
      subject: input.subject ?? null,
      body: input.body,
    },
    ...(verdict ? { eligibility: verdict.eligibility } : {}),
  };

  const formattedPrompt = [
    `Source: ${input.source}${input.channel ? ` (${input.channel})` : ''}`,
    input.from ? `From: ${input.from}` : null,
    input.subject ? `Subject: ${input.subject}` : null,
    input.ticket_id ? `Ticket ID: ${input.ticket_id}` : null,
    '',
    'Message:',
    input.body.trim(),
    verdict ? `\n${formatVerdictBrief(verdict)}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');

  let steps = verdict?.steps ?? 0;
  let summary = '';
  let eligibility: RefundEligibilityAssessment | undefined = verdict?.eligibility;

  if (provider === 'gemini' && geminiKey) {
    const model = options.model ?? process.env.KEZAR_AUTOPILOT_MODEL ?? 'gemini-3.5-flash-lite';
    const res = await runGeminiLoop(
      engine,
      session.id,
      formattedPrompt,
      triggerMeta,
      verdict,
      geminiKey,
      model,
      fetchFn,
    );
    steps += res.steps;
    summary = res.summary;
    if (!res.submitted) {
      const fallbackTitle =
        verdict?.eligibility.decision === 'DENY'
          ? `[DENIED — No Refund] ${verdict.customer?.name ?? input.from ?? 'Customer'}: ${initialTitle}`
          : initialTitle;
      await engine.submit(
        session.id,
        fallbackTitle,
        summary || verdict?.eligibility.reason || 'Autopilot triage completed.',
        AUTOPILOT_ACTOR,
        triggerMeta,
      );
    }
  } else if (provider === 'anthropic' && anthropicKey) {
    const model = options.model ?? process.env.KEZAR_AUTOPILOT_MODEL ?? 'claude-sonnet-4-20250514';
    const res = await runAnthropicLoop(
      engine,
      session.id,
      formattedPrompt,
      triggerMeta,
      verdict,
      anthropicKey,
      model,
      fetchFn,
    );
    steps += res.steps;
    summary = res.summary;
    if (!res.submitted) {
      const fallbackTitle =
        verdict?.eligibility.decision === 'DENY'
          ? `[DENIED — No Refund] ${verdict.customer?.name ?? input.from ?? 'Customer'}: ${initialTitle}`
          : initialTitle;
      await engine.submit(
        session.id,
        fallbackTitle,
        summary || verdict?.eligibility.reason || 'Autopilot triage completed.',
        AUTOPILOT_ACTOR,
        triggerMeta,
      );
    }
  } else if (provider === 'openai' && openaiKey) {
    const model = options.model ?? process.env.KEZAR_AUTOPILOT_MODEL ?? 'gpt-4o-mini';
    const res = await runOpenAiLoop(
      engine,
      session.id,
      formattedPrompt,
      triggerMeta,
      verdict,
      openaiKey,
      model,
      fetchFn,
    );
    steps += res.steps;
    summary = res.summary;
    if (!res.submitted) {
      const fallbackTitle =
        verdict?.eligibility.decision === 'DENY'
          ? `[DENIED — No Refund] ${verdict.customer?.name ?? input.from ?? 'Customer'}: ${initialTitle}`
          : initialTitle;
      await engine.submit(
        session.id,
        fallbackTitle,
        summary || verdict?.eligibility.reason || 'Autopilot triage completed.',
        AUTOPILOT_ACTOR,
        triggerMeta,
      );
    }
  } else {
    provider = 'local_rules';
    const res = await runLocalRulesTriage(engine, session.id, input, verdict);
    steps = res.steps;
    summary = res.summary;
    eligibility = res.eligibility;
  }

  const finalDetail = engine.getSessionDetail(session.id);
  return {
    session_id: session.id,
    review_url: `${uiUrl}/prs/${encodeURIComponent(session.id)}`,
    status: finalDetail.session.status,
    provider,
    steps_executed: steps,
    summary,
    ...(eligibility ? { eligibility } : {}),
  };
}
