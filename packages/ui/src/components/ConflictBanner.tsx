import React from 'react';
import { AlertTriangle, XOctagon } from 'lucide-react';
import type { ConflictDetail, StagedOpRecord } from '@kezar/core';

export const ConflictBanner: React.FC<{
  conflicts: ConflictDetail[];
  variant?: 'conflict' | 'live_preview';
  onRebase?: () => void;
  busy?: boolean;
}> = ({ conflicts, variant = 'conflict', onRebase, busy }) => {
  if (conflicts.length === 0) return null;
  const isPreview = variant === 'live_preview';

  return (
    <div className="banner-conflict" role="alert">
      <div
        className="banner-title"
        style={{ color: 'var(--amber-text)', justifyContent: 'space-between', width: '100%' }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <AlertTriangle size={16} />
          {isPreview
            ? `PRE-FLIGHT DRIFT WARNING — ${conflicts.length} RESOURCE(S) CHANGED LIVE`
            : 'OCC MERGE CONFLICT DETECTED — 0 WRITES COMMITTED'}
        </span>
        {!isPreview && onRebase && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={onRebase}
          >
            {busy ? 'Rebasing...' : 'Rebase on Live State'}
          </button>
        )}
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
        {isPreview
          ? 'Live state drifted since staging. Merging now will abort safely with zero writes committed.'
          : 'Live production state drifted while this Action PR was waiting. Rebase to re-stage against fresh live state, or reject.'}
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Connector / Resource</th>
            <th>Expected (At Staging)</th>
            <th>Live Production Value</th>
          </tr>
        </thead>
        <tbody>
          {conflicts.map((c, idx) => (
            <tr key={idx}>
              <td>
                <div>
                  <strong>{c.connector}</strong>:{c.resource_type}
                </div>
                <div style={{ color: 'var(--text-dim)', fontSize: 11 }}>{c.resource_key}</div>
                <div style={{ color: 'var(--amber-text)', fontSize: 11, marginTop: 2 }}>{c.reason}</div>
              </td>
              <td className="val-before" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {JSON.stringify(c.expected, null, 2)}
              </td>
              <td className="val-after" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {c.actual ? JSON.stringify(c.actual, null, 2) : 'DELETED / MISSING'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

function summarizeLiveOutput(op: StagedOpRecord): string | null {
  const out = op.live_output_json;
  if (!out) return null;
  if (op.commit_status === 'FAILED' && typeof out.error === 'string') {
    return `Error: ${out.error}`;
  }
  if (op.connector === 'stripe' && typeof out.id === 'string') {
    return `Live Stripe ID: ${out.id}`;
  }
  if (op.connector === 'postgres' && typeof out.rows_affected === 'number') {
    return `${out.rows_affected} row(s) committed`;
  }
  if (op.connector === 'email' && typeof out.email_id === 'string') {
    return `Email ID: ${out.email_id}`;
  }
  if (op.connector === 'http' && typeof out.status === 'number') {
    return `HTTP ${out.status}`;
  }
  return null;
}

export const PartialFailureBanner: React.FC<{ ops: StagedOpRecord[] }> = ({ ops }) => {
  const mutating = ops.filter((o) => o.reversibility_tier !== 'R0');
  return (
    <div className="banner-partial" role="alert">
      <div className="banner-title" style={{ color: 'var(--red-text)' }}>
        <XOctagon size={16} />
        PARTIAL FAILURE — SAGA STOPPED AT IRREVERSIBLE BOUNDARY
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
        An irreversible (R3/R4) step committed before a downstream failure. Pre-R3 steps were preserved for consistency; post-R3 R1/R2 steps were compensated.
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Step</th>
            <th>Tool</th>
            <th>Status</th>
            <th>Outcome / Error</th>
          </tr>
        </thead>
        <tbody>
          {mutating.map((op) => {
            const note = summarizeLiveOutput(op);
            return (
              <tr key={op.id}>
                <td>#{op.seq} [{op.reversibility_tier}]</td>
                <td>{op.connector}.{op.tool_name}</td>
                <td>
                  <span
                    className={`chip ${
                      op.commit_status === 'COMMITTED'
                        ? 'pill-merged'
                        : op.commit_status === 'FAILED'
                          ? 'pill-blocked'
                          : 'pill-conflict'
                    }`}
                  >
                    {op.commit_status}
                  </span>
                </td>
                <td style={{ color: op.commit_status === 'FAILED' ? 'var(--red-text)' : 'var(--text-muted)' }}>
                  {note ?? '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
