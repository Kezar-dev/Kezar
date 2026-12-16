import React from 'react';
import { CreditCard } from 'lucide-react';
import type { StagedOpRecord } from '@kezar/core';
import { formatCellValue, formatCents, renderWithRefBadges, tierBadgeClass } from './shared.js';

export const StripeDiffView: React.FC<{ ops: StagedOpRecord[] }> = ({ ops }) => {
  const stripeOps = ops.filter((o) => o.connector === 'stripe' && o.diff_json?.kind === 'stripe');
  if (stripeOps.length === 0) return null;

  const netCents = stripeOps.reduce(
    (sum, o) => sum + (o.diff_json?.kind === 'stripe' ? o.diff_json.amount_delta_cents : 0),
    0,
  );

  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <CreditCard size={15} />
          2. Stripe Financial Diff
        </span>
        <span
          className={`tabular chip ${netCents < 0 ? 'pill-conflict' : 'pill-ready'}`}
        >
          Net: {formatCents(netCents)} USD
        </span>
      </div>
      <div className="card-body">
        {stripeOps.map((op) => {
          if (op.diff_json?.kind !== 'stripe') return null;
          const d = op.diff_json;
          const allFields = new Set<string>([
            ...Object.keys(d.before ?? {}),
            ...Object.keys(d.after ?? {}),
          ]);
          const liveId =
            op.live_output_json && typeof op.live_output_json.id === 'string'
              ? op.live_output_json.id
              : null;

          return (
            <div key={op.id} className="pg-op-block">
              <div className="pg-op-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className={`chip ${tierBadgeClass(op.reversibility_tier)}`}>
                    {op.reversibility_tier}
                  </span>
                  <strong style={{ fontFamily: 'var(--mono)' }}>{op.tool_name}</strong>
                  <span className="chip">{d.resource_id}</span>
                  <span style={{ fontSize: 11, color: 'var(--text-dim)', fontFamily: 'var(--mono)' }}>
                    step #{op.seq}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {d.amount_delta_cents !== 0 && (
                    <span className="chip pill-conflict tabular">
                      {formatCents(d.amount_delta_cents, d.currency)}
                    </span>
                  )}
                  {liveId && <span className="chip pill-merged">{liveId}</span>}
                  <span className="chip">{op.commit_status}</span>
                </div>
              </div>

              <div className="pg-row-card">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Before (Live)</th>
                      <th>After (Staged)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...allFields].map((field) => {
                      const beforeVal = d.before ? formatCellValue(d.before[field]) : '—';
                      const afterVal = formatCellValue(d.after[field]);
                      const changed = beforeVal !== afterVal;
                      return (
                        <tr key={field} className={changed ? 'cell-changed' : undefined}>
                          <td>
                            <strong>{field}</strong>
                          </td>
                          <td className="val-before">{beforeVal}</td>
                          <td className="val-after">{renderWithRefBadges(afterVal)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
