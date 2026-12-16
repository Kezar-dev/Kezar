import React from 'react';
import type { ReversibilityTier, SessionDetail, SessionStatus } from '@kezar/core';

export function humanStatusLabel(status: SessionStatus): string {
  switch (status) {
    case 'READY_FOR_REVIEW':
      return 'Needs approval';
    case 'AUTO_APPROVED':
      return 'Auto-approved';
    case 'MERGED':
      return 'Approved';
    case 'CONFLICT':
      return 'Data changed';
    case 'BLOCKED_BY_POLICY':
      return 'Blocked';
    case 'REJECTED':
      return 'Declined';
    case 'PARTIAL_FAILURE':
      return 'Needs attention';
    case 'ROLLED_BACK':
      return 'Rolled back';
    case 'COMMITTING':
      return 'Applying...';
    case 'OPEN':
      return 'Drafting';
  }
}

export function renderHumanText(text: string): React.ReactNode {
  const parts = text.split(/(\$ref:[a-z0-9_]+\.[a-z0-9_]+\.step_\d+\.[a-z0-9_]+)/gi);
  return parts.map((part, idx) =>
    part.startsWith('$ref:') ? (
      <span key={idx} className="ref-badge" title={`Auto-filled at approval time (${part})`}>
        live refund ID
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}

export function statusPillClass(status: SessionStatus): string {
  switch (status) {
    case 'READY_FOR_REVIEW':
    case 'AUTO_APPROVED':
      return 'pill-ready';
    case 'MERGED':
      return 'pill-merged';
    case 'CONFLICT':
      return 'pill-conflict';
    case 'PARTIAL_FAILURE':
      return 'pill-partial';
    case 'BLOCKED_BY_POLICY':
    case 'REJECTED':
      return 'pill-blocked';
    default:
      return 'pill-open';
  }
}

export function tierBadgeClass(tier: ReversibilityTier): string {
  switch (tier) {
    case 'R0':
      return 'tier-r0';
    case 'R1':
    case 'R2':
      return 'tier-rev';
    case 'R3':
    case 'R4':
      return 'tier-irrev';
  }
}

export function formatCents(cents: number, currency = 'usd'): string {
  const sign = cents < 0 ? '-' : cents > 0 ? '+' : '';
  const abs = (Math.abs(cents) / 100).toFixed(2);
  const symbol = currency.toUpperCase() === 'EUR' ? '€' : '$';
  return `${sign}${symbol}${abs}`;
}

export function formatMoney(cents: number, currency = 'usd'): string {
  const sign = cents < 0 ? '-' : '';
  const abs = (Math.abs(cents) / 100).toFixed(2);
  const symbol = currency.toUpperCase() === 'EUR' ? '€' : '$';
  return `${sign}${symbol}${abs}`;
}

export function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatCellValue(val: unknown): string {
  if (val === null) return 'NULL';
  if (val === undefined) return '—';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return JSON.stringify(val);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function buildExecutiveSummary(detail: SessionDetail): string {
  const parts: string[] = [];
  let pgRows = 0;
  let pgTables = new Set<string>();
  let stripeNet = 0;
  let stripeOps = 0;
  let emails = 0;
  let httpOps = 0;

  for (const op of detail.ops) {
    if (!op.diff_json) continue;
    if (op.diff_json.kind === 'postgres') {
      pgRows += op.diff_json.rows.length;
      pgTables.add(op.diff_json.table.replace(/^public\./, ''));
    } else if (op.diff_json.kind === 'stripe') {
      stripeOps += 1;
      stripeNet += op.diff_json.amount_delta_cents;
    } else if (op.diff_json.kind === 'email') {
      emails += 1;
    } else if (op.diff_json.kind === 'http') {
      httpOps += 1;
    }
  }

  if (pgRows > 0) {
    parts.push(`${pgRows} Postgres row${pgRows === 1 ? '' : 's'} (${[...pgTables].join(', ')})`);
  }
  if (stripeOps > 0) {
    parts.push(
      stripeNet !== 0
        ? `Stripe net ${formatCents(stripeNet)}`
        : `${stripeOps} Stripe update${stripeOps === 1 ? '' : 's'}`,
    );
  }
  if (httpOps > 0) {
    parts.push(`${httpOps} external API webhook${httpOps === 1 ? '' : 's'}`);
  }
  if (emails > 0) {
    parts.push(`${emails} customer email${emails === 1 ? '' : 's'}`);
  }

  if (parts.length === 0) {
    return `${detail.ops.length} read-only inspection step(s) — zero mutations staged.`;
  }
  return `Staged atomic plan: ${parts.join(' + ')}.`;
}

export function renderWithRefBadges(text: string): React.ReactNode {
  const parts = text.split(/(\$ref:[a-z0-9_]+\.[a-z0-9_]+\.step_\d+\.[a-z0-9_]+)/gi);
  return parts.map((part, idx) =>
    part.startsWith('$ref:') ? (
      <span key={idx} className="ref-badge" title="Resolved dynamically from live upstream step output during merge">
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}
