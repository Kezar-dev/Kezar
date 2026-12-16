import React from 'react';
import { AlertTriangle, Check, X } from 'lucide-react';
import type { SessionDetail } from '@kezar/core';
import { formatCents } from './shared.js';

interface MergeConfirmModalProps {
  detail: SessionDetail;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const MergeConfirmModal: React.FC<MergeConfirmModalProps> = ({
  detail,
  busy,
  onCancel,
  onConfirm,
}) => {
  const irrevOps = detail.ops.filter(
    (op) => op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4',
  );

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="merge-modal-title">
      <div className="modal-card">
        <div className="modal-header">
          <span id="merge-modal-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--amber-text)' }}>
            <AlertTriangle size={16} />
            Confirm Irreversible Production Commit
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel} aria-label="Close modal">
            <X size={13} />
          </button>
        </div>
        <div className="modal-body">
          <div style={{ fontSize: 13 }}>
            Merging <strong>{detail.session.title}</strong> will first run a live OCC check, commit Postgres atomically, and then execute these <strong>irreversible (R3/R4)</strong> operations:
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
            {irrevOps.map((op) => {
              let summary = `${op.connector}.${op.tool_name}`;
              if (op.diff_json?.kind === 'stripe') {
                summary = `Stripe ${op.diff_json.action} on ${op.diff_json.resource_id} (${formatCents(op.diff_json.amount_delta_cents, op.diff_json.currency)})`;
              } else if (op.diff_json?.kind === 'email') {
                summary = `Send Email to ${op.diff_json.to} ("${op.diff_json.subject}")`;
              } else if (op.diff_json?.kind === 'http') {
                summary = `HTTP ${op.diff_json.method} ${op.diff_json.endpoint} (${op.diff_json.url})`;
              }
              return (
                <li key={op.id}>
                  <span className="chip tier-irrev" style={{ marginRight: 6 }}>
                    {op.reversibility_tier}
                  </span>
                  {summary}
                </li>
              );
            })}
          </ul>
          {detail.plan_hash && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
              Approval-binding digest:{' '}
              <code title={detail.plan_hash}>{detail.plan_hash.slice(0, 23)}…</code> (verified at commit)
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>
            Cancel (Esc)
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onConfirm}>
            <Check size={14} />
            {busy ? 'Merging...' : 'Confirm & Commit PR'}
          </button>
        </div>
      </div>
    </div>
  );
};
