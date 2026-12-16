import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  CreditCard,
  Database,
  Edit3,
  Globe,
  Inbox,
  Mail,
  ShieldAlert,
  User,
  XCircle,
} from 'lucide-react';
import type {
  RefundEligibilityAssessment,
  SessionDetail,
  StagedOpRecord,
} from '@kezar/core';
import { formatCellValue, formatMoney, renderHumanText } from './shared.js';

interface OverviewTabProps {
  detail: SessionDetail;
  canEditEmail: boolean;
  onEditEmail: (opId: string, patch: { to: string; subject: string; body_text: string }) => Promise<void>;
}

interface ExtractedContext {
  trigger?: { source: string; from?: string | null; subject?: string | null; body: string };
  eligibility?: RefundEligibilityAssessment;
  customerName?: string;
  customerEmail?: string;
  subscriptionInfo?: string;
  planInfo?: string;
  chargeSummary?: string;
  priorRefundCount?: number;
  priorStripeRefundedCents?: number;
}

function extractDecisionContext(detail: SessionDetail): ExtractedContext {
  const ctx: ExtractedContext = {};

  // 1. Pull Autopilot inbound trigger + eligibility assessment from PR_SUBMITTED audit event
  const subEvt = [...detail.audit_events]
    .reverse()
    .find((e) => e.event_type === 'PR_SUBMITTED');
  if (subEvt?.payload_json) {
    if (subEvt.payload_json.trigger && typeof subEvt.payload_json.trigger === 'object') {
      ctx.trigger = subEvt.payload_json.trigger as ExtractedContext['trigger'];
    }
    if (subEvt.payload_json.eligibility && typeof subEvt.payload_json.eligibility === 'object') {
      ctx.eligibility = subEvt.payload_json.eligibility as RefundEligibilityAssessment;
    }
  }

  // 2. Extract verified customer, subscription, charge, and refund history from R0 reads & OCC snapshots
  for (const op of detail.ops) {
    const out = op.virtual_output_json;
    if (!out) continue;
    if (op.connector === 'postgres' && op.tool_name === 'pg_query') {
      const sql = String(op.input_json.sql ?? '').toLowerCase();
      const rows = Array.isArray(out.rows) ? (out.rows as Array<Record<string, unknown>>) : [];
      if (sql.includes('from customers') && rows.length > 0 && !ctx.customerEmail) {
        const triggerFrom = ctx.trigger?.from?.toLowerCase();
        const row =
          rows.length === 1
            ? rows[0]
            : triggerFrom
              ? rows.find((r) => String(r.email ?? '').toLowerCase() === triggerFrom)
              : undefined;
        if (row) {
          ctx.customerName = typeof row.name === 'string' ? row.name : undefined;
          ctx.customerEmail = typeof row.email === 'string' ? row.email : undefined;
        }
      } else if (sql.includes('from subscriptions') && rows.length > 0 && !ctx.subscriptionInfo) {
        const s = rows[0];
        ctx.subscriptionInfo = `${String(s.id ?? 'sub')} (${String(s.status ?? 'unknown')}${s.plan_id ? `, ${String(s.plan_id)}` : ''})`;
      } else if (sql.includes('from plans') && rows.length > 0 && !ctx.planInfo) {
        const p = rows[0];
        const price = Number(p.price_cents ?? 0);
        const interval = typeof p.billing_interval === 'string' ? `/${p.billing_interval}` : '';
        ctx.planInfo = `${String(p.name ?? p.id ?? 'Plan')} (${formatMoney(price)}${interval})`;
      } else if (sql.includes('from refund_ledger') && ctx.priorRefundCount === undefined) {
        ctx.priorRefundCount = rows.length;
      }
    }
    if (op.connector === 'stripe' && op.tool_name === 'stripe_list_customers') {
      const list = Array.isArray(out.data) ? (out.data as Array<Record<string, unknown>>) : [];
      if (list.length > 0 && !ctx.customerEmail) {
        ctx.customerName = typeof list[0].name === 'string' ? list[0].name : ctx.customerName;
        ctx.customerEmail = typeof list[0].email === 'string' ? list[0].email : ctx.customerEmail;
      }
    }
    if (op.connector === 'stripe' && op.tool_name === 'stripe_list_charges' && !ctx.chargeSummary) {
      const list = Array.isArray(out.data) ? (out.data as Array<Record<string, unknown>>) : [];
      if (list.length > 0) {
        const preview = list
          .slice(0, 3)
          .map((c) => `${String(c.id ?? 'ch')} (${formatMoney(Number(c.amount ?? 0))})`)
          .join(', ');
        ctx.chargeSummary = `${list.length} charge${list.length === 1 ? '' : 's'}: ${preview}`;
        const totalRefunded = list.reduce((sum, c) => sum + Number(c.amount_refunded ?? 0), 0);
        if (totalRefunded > 0) {
          ctx.priorStripeRefundedCents = totalRefunded;
        }
      }
    }
    if (op.connector === 'stripe' && op.tool_name === 'stripe_create_refund' && op.diff_json?.kind === 'stripe') {
      const chId = op.diff_json.resource_id;
      const fp = detail.occ_fingerprints.find(
        (f) => f.connector === 'stripe' && f.resource_key === chId,
      );
      if (fp) {
        const amt = Number(fp.snapshot_json.amount ?? 0);
        const refAmt = Number(fp.snapshot_json.amount_refunded ?? 0);
        ctx.chargeSummary = `${chId}: ${formatMoney(amt)} charged, ${formatMoney(amt - refAmt)} refundable`;
        ctx.priorStripeRefundedCents = refAmt;
      }
    }
  }

  // Fallback customer email from staged email op
  if (!ctx.customerEmail) {
    const emailOp = detail.ops.find((o) => o.diff_json?.kind === 'email');
    if (emailOp?.diff_json?.kind === 'email') {
      ctx.customerEmail = emailOp.diff_json.to;
    }
  }

  return ctx;
}

function summarizePgOp(op: StagedOpRecord): { headline: string; sub: string } {
  const diff = op.diff_json;
  if (!diff || diff.kind !== 'postgres') {
    return { headline: 'Update database', sub: op.tool_name };
  }
  const table = diff.table.replace(/^public\./, '');
  const count = diff.rows.length;
  if (diff.operation === 'update' && count === 1) {
    const r = diff.rows[0];
    const pkVal = Object.values(r.pk).join(', ');
    const changes = r.changed_columns
      .map((col) => `${col}: ${formatCellValue(r.before?.[col])} → ${formatCellValue(r.after?.[col])}`)
      .join(', ');
    return {
      headline: `Update ${table} (${pkVal})`,
      sub: changes || '1 record updated',
    };
  }
  if (diff.operation === 'insert') {
    return {
      headline: `Record ${count} new entr${count === 1 ? 'y' : 'ies'} in ${table}`,
      sub:
        table === 'refund_ledger' && diff.rows[0]?.after?.amount_cents
          ? `Logs ${formatMoney(Number(diff.rows[0].after.amount_cents))} in internal accounting ledger`
          : `${count} new row${count === 1 ? '' : 's'} added`,
    };
  }
  return {
    headline: `${diff.operation.toUpperCase()} ${count} row${count === 1 ? '' : 's'} in ${table}`,
    sub: `Affects ${count} database record${count === 1 ? '' : 's'}`,
  };
}

export const OverviewTab: React.FC<OverviewTabProps> = ({ detail, canEditEmail, onEditEmail }) => {
  const [editingEmailId, setEditingEmailId] = useState<string | null>(null);
  const [editTo, setEditTo] = useState('');
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [saving, setSaving] = useState(false);

  const ctx = extractDecisionContext(detail);
  const actionOrderRank = (op: StagedOpRecord): number => {
    const kind = op.diff_json?.kind ?? op.connector;
    if (kind === 'stripe') return 1;
    if (kind === 'postgres') return 2;
    if (kind === 'http') return 3;
    if (kind === 'email') return 4;
    return 5;
  };
  const mutatingOps = detail.ops
    .filter((o) => o.reversibility_tier !== 'R0')
    .sort((a, b) => actionOrderRank(a) - actionOrderRank(b) || a.seq - b.seq);
  const blockedRules = detail.policy_results.filter((r) => r.status === 'BLOCK');
  const isMerged = detail.session.status === 'MERGED';
  const isBlocked = detail.session.status === 'BLOCKED_BY_POLICY';
  const isDeclined = detail.session.status === 'REJECTED';
  const isConflict = detail.session.status === 'CONFLICT';
  const hasStripeRefund = mutatingOps.some((o) => o.tool_name === 'stripe_create_refund');
  const isDenyRec =
    ctx.eligibility?.decision === 'DENY' ||
    (!hasStripeRefund && /^\[DENI(ED|Y)/i.test(detail.session.title ?? ''));

  const emailRecipientCounts = new Map<string, number>();
  for (const op of mutatingOps) {
    if (op.diff_json?.kind === 'email') {
      const to = op.diff_json.to.toLowerCase();
      emailRecipientCounts.set(to, (emailRecipientCounts.get(to) ?? 0) + 1);
    }
  }
  const duplicateEmailEntry = [...emailRecipientCounts.entries()].find(([, n]) => n > 1);
  const hasPriorRefundRisk =
    hasStripeRefund &&
    ((ctx.priorStripeRefundedCents ?? 0) > 0 || (ctx.priorRefundCount ?? 0) > 0);

  const startEdit = (op: StagedOpRecord) => {
    if (op.diff_json?.kind !== 'email') return;
    setEditingEmailId(op.id);
    setEditTo(op.diff_json.to);
    setEditSubject(op.diff_json.subject);
    setEditBody(op.diff_json.body_text);
  };

  const saveEdit = async (opId: string) => {
    setSaving(true);
    try {
      await onEditEmail(opId, { to: editTo, subject: editSubject, body_text: editBody });
      setEditingEmailId(null);
    } finally {
      setSaving(false);
    }
  };

  const hasContextFacts = Boolean(
    ctx.customerEmail || ctx.subscriptionInfo || ctx.chargeSummary || ctx.priorRefundCount !== undefined,
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 1. Recommendation & Decision Verdict */}
      {isBlocked && (
        <div className="overview-verdict overview-verdict-red">
          <XCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>Recommendation: Do not approve (Blocked by policy)</strong>
            <div style={{ marginTop: 2 }}>
              {blockedRules.map((r) => r.message).join(' ')} Nothing has been changed in production.
            </div>
          </div>
        </div>
      )}

      {!isBlocked && !isConflict && detail.session.status === 'READY_FOR_REVIEW' && (
        <div
          className={`overview-verdict ${isDenyRec || duplicateEmailEntry || hasPriorRefundRisk ? 'overview-verdict-amber' : 'overview-verdict-blue'}`}
        >
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>
              {duplicateEmailEntry
                ? `Recommendation: Review carefully (${duplicateEmailEntry[1]} emails staged to ${duplicateEmailEntry[0]})`
                : isDenyRec
                  ? 'Recommendation: Deny refund & send explanation email'
                  : hasPriorRefundRisk
                    ? `Recommendation: Review carefully (${(ctx.priorStripeRefundedCents ?? 0) > 0 ? `${formatMoney(ctx.priorStripeRefundedCents!)} already refunded on this charge` : `${ctx.priorRefundCount} prior refund(s) on file`})`
                    : 'Recommendation: Safe to approve'}
            </strong>
            <div style={{ marginTop: 2 }}>
              {duplicateEmailEntry
                ? 'The agent staged multiple outbound emails to the same recipient (often after retrying a capped refund). Decline or edit before approving.'
                : hasPriorRefundRisk
                  ? 'This customer or charge already has prior refund history. Verify this is not a repeat refund before approving.'
                  : ctx.eligibility
                    ? ctx.eligibility.reason
                    : isDenyRec
                      ? 'No refund or billing change staged — approving will only send the explanation email below.'
                      : `Within your policy limits (${mutatingOps.length} action${mutatingOps.length === 1 ? '' : 's'} staged, 0 live changes yet).`}
            </div>
          </div>
        </div>
      )}

      {isMerged && (
        <div className="overview-verdict overview-verdict-green">
          <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>
              {detail.session.resolved_by?.id === 'auto_merge_safe' ||
              detail.session.resolved_by?.id === 'graduated_autonomy_merit'
                ? 'Auto-approved & executed'
                : 'Approved & completed'}
            </strong>
            <div style={{ marginTop: 2 }}>
              All {mutatingOps.length} action{mutatingOps.length === 1 ? '' : 's'} below were
              applied live
              {detail.session.resolved_by ? ` by ${detail.session.resolved_by.label}` : ''}.
            </div>
          </div>
        </div>
      )}

      {isDeclined && (
        <div className="overview-verdict overview-verdict-neutral">
          <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>Declined — no changes made</strong>
            <div style={{ marginTop: 2 }}>
              This proposal was rejected and nothing was modified in Stripe, Postgres, or Email.
            </div>
          </div>
        </div>
      )}

      {/* 2. Context & Evidence Brief (Incoming Message + Verified Account Facts) */}
      {(ctx.trigger || hasContextFacts || (ctx.eligibility?.checks.length ?? 0) > 0) && (
        <div className="card">
          <div className="card-header">
            <span>Context &amp; verified evidence</span>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {ctx.trigger && (
              <div className="context-quote">
                <div className="context-quote-meta">
                  <Inbox size={12} />
                  <span>
                    Incoming {ctx.trigger.source}
                    {ctx.trigger.from ? ` from ${ctx.trigger.from}` : ''}
                    {ctx.trigger.subject ? ` — "${ctx.trigger.subject}"` : ''}
                  </span>
                </div>
                <div className="context-quote-body">{ctx.trigger.body}</div>
              </div>
            )}

            {hasContextFacts && (
              <div className="context-facts">
                {ctx.customerEmail && (
                  <div className="context-fact">
                    <span className="context-fact-label">
                      <User size={12} /> Customer
                    </span>
                    <span className="context-fact-val">
                      {ctx.customerName ? `${ctx.customerName} (${ctx.customerEmail})` : ctx.customerEmail}
                    </span>
                  </div>
                )}
                {ctx.chargeSummary && (
                  <div className="context-fact">
                    <span className="context-fact-label">
                      <CreditCard size={12} /> Charge on file
                    </span>
                    <span className="context-fact-val tabular">{ctx.chargeSummary}</span>
                  </div>
                )}
                {ctx.planInfo && (
                  <div className="context-fact">
                    <span className="context-fact-label">Contracted plan</span>
                    <span className="context-fact-val tabular">{ctx.planInfo}</span>
                  </div>
                )}
                {ctx.subscriptionInfo && (
                  <div className="context-fact">
                    <span className="context-fact-label">
                      <Database size={12} /> Subscription
                    </span>
                    <span className="context-fact-val">{ctx.subscriptionInfo}</span>
                  </div>
                )}
                {(ctx.priorRefundCount !== undefined || (ctx.priorStripeRefundedCents ?? 0) > 0) && (
                  <div className="context-fact">
                    <span className="context-fact-label">Prior refunds</span>
                    <span className="context-fact-val tabular">
                      {(ctx.priorStripeRefundedCents ?? 0) > 0
                        ? `${formatMoney(ctx.priorStripeRefundedCents!)} already refunded on Stripe`
                        : ctx.priorRefundCount === 0
                          ? 'None on file'
                          : `${ctx.priorRefundCount} previous refund${ctx.priorRefundCount === 1 ? '' : 's'}`}
                    </span>
                  </div>
                )}
              </div>
            )}

            {ctx.eligibility && ctx.eligibility.checks.length > 0 && (
              <div className="evidence-checks">
                {ctx.eligibility.checks.map((c, idx) => (
                  <div key={idx} className="evidence-check-row">
                    {c.passed ? (
                      <CheckCircle2 size={13} className="policy-icon-PASS" />
                    ) : (
                      <XCircle size={13} className="policy-icon-BLOCK" />
                    )}
                    <span>{c.detail}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 3. Plain-English Action List */}
      <div className="card">
        <div className="card-header">
          <span>{isMerged ? 'What was executed' : 'What will happen when you approve'}</span>
          <span className="tabular" style={{ color: 'var(--text-muted)', fontWeight: 500, fontSize: 12 }}>
            {mutatingOps.length} action{mutatingOps.length === 1 ? '' : 's'}
          </span>
        </div>

        {mutatingOps.length === 0 ? (
          <div className="card-body" style={{ color: 'var(--text-muted)', fontSize: 13 }}>
            No changes staged — the agent only inspected records.
          </div>
        ) : (
          <div className="overview-actions">
            {mutatingOps.map((op) => {
              const diff = op.diff_json;

              if (diff?.kind === 'stripe') {
                const isRefund = diff.action === 'refund';
                return (
                  <div key={op.id} className="overview-row">
                    <div className="overview-icon overview-icon-amber">
                      <CreditCard size={15} />
                    </div>
                    <div className="overview-content">
                      <div className="overview-headline">
                        {isRefund ? (
                          <>
                            Refund{' '}
                            <strong style={{ color: 'var(--amber-text)' }}>
                              {formatMoney(Math.abs(diff.amount_delta_cents), diff.currency)}
                            </strong>{' '}
                            to customer card
                          </>
                        ) : (
                          <>Update Stripe ({diff.action.replace(/_/g, ' ')})</>
                        )}
                      </div>
                      <div className="overview-sub">
                        Charge <code>{diff.resource_id}</code>
                        {isRefund ? ' · Irreversible once approved' : ''}
                      </div>
                    </div>
                  </div>
                );
              }

              if (diff?.kind === 'postgres') {
                const pgSum = summarizePgOp(op);
                return (
                  <div key={op.id} className="overview-row">
                    <div className="overview-icon">
                      <Database size={15} />
                    </div>
                    <div className="overview-content">
                      <div className="overview-headline">{pgSum.headline}</div>
                      <div className="overview-sub">{pgSum.sub}</div>
                    </div>
                  </div>
                );
              }

              if (diff?.kind === 'http') {
                return (
                  <div key={op.id} className="overview-row">
                    <div className="overview-icon">
                      <Globe size={15} />
                    </div>
                    <div className="overview-content">
                      <div className="overview-headline">
                        Update external tool: <strong>{diff.endpoint.replace(/_/g, ' ')}</strong>
                      </div>
                      <div className="overview-sub">
                        {diff.request_body
                          ? Object.entries(diff.request_body)
                              .map(([k, v]) => `${k}: ${String(v).startsWith('$ref:') ? 'live refund ID' : String(v)}`)
                              .join(' · ')
                          : `${diff.method} ${diff.url}`}
                      </div>
                    </div>
                  </div>
                );
              }

              if (diff?.kind === 'email') {
                const isEditing = editingEmailId === op.id;
                return (
                  <div key={op.id} className="overview-row" style={{ alignItems: 'flex-start' }}>
                    <div className="overview-icon overview-icon-blue">
                      <Mail size={15} />
                    </div>
                    <div className="overview-content" style={{ width: '100%' }}>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <div className="overview-headline">
                          Send email to <strong>{diff.to}</strong>
                        </div>
                        {canEditEmail && !isEditing && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => startEdit(op)}
                          >
                            <Edit3 size={11} />
                            Edit email
                          </button>
                        )}
                      </div>

                      {isEditing ? (
                        <div className="inline-form" style={{ marginTop: 8, borderRadius: 6, border: '1px solid var(--border)' }}>
                          <label className="form-label">
                            To
                            <input
                              className="form-input"
                              value={editTo}
                              onChange={(e) => setEditTo(e.target.value)}
                            />
                          </label>
                          <label className="form-label">
                            Subject
                            <input
                              className="form-input"
                              value={editSubject}
                              onChange={(e) => setEditSubject(e.target.value)}
                            />
                          </label>
                          <label className="form-label">
                            Message
                            <textarea
                              className="form-textarea"
                              value={editBody}
                              onChange={(e) => setEditBody(e.target.value)}
                            />
                          </label>
                          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setEditingEmailId(null)}
                              disabled={saving}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => void saveEdit(op.id)}
                              disabled={saving}
                            >
                              {saving ? 'Saving...' : 'Save email'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="overview-email-preview">
                          <div className="overview-email-subject">{renderHumanText(diff.subject)}</div>
                          <div className="overview-email-body">{renderHumanText(diff.body_text)}</div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              }

              return (
                <div key={op.id} className="overview-row">
                  <div className="overview-icon">
                    <Globe size={15} />
                  </div>
                  <div className="overview-content">
                    <div className="overview-headline">
                      {op.connector}: {op.tool_name}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
