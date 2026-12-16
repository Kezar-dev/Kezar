import React from 'react';
import { Globe } from 'lucide-react';
import type { StagedOpRecord } from '@kezar/core';
import { renderWithRefBadges, tierBadgeClass } from './shared.js';

export const HttpDiffView: React.FC<{ ops: StagedOpRecord[] }> = ({ ops }) => {
  const httpOps = ops.filter((o) => o.connector === 'http' && o.diff_json?.kind === 'http');
  if (httpOps.length === 0) return null;

  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Globe size={15} />
          4. Declarative HTTP / Webhook Calls
        </span>
        <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {httpOps.length} request(s)
        </span>
      </div>
      <div className="card-body">
        {httpOps.map((op) => {
          if (op.diff_json?.kind !== 'http') return null;
          const d = op.diff_json;
          const liveStatus =
            op.live_output_json && typeof op.live_output_json.status === 'number'
              ? op.live_output_json.status
              : null;

          return (
            <div key={op.id} className="pg-op-block">
              <div className="pg-op-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="chip pill-ready">{d.method}</span>
                  <strong style={{ fontFamily: 'var(--mono)' }}>{d.endpoint}</strong>
                  <span className={`chip ${tierBadgeClass(op.reversibility_tier)}`}>
                    step #{op.seq} · {op.reversibility_tier}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {liveStatus !== null && (
                    <span className="chip pill-merged">HTTP {liveStatus}</span>
                  )}
                  <span className="chip">{op.commit_status}</span>
                </div>
              </div>

              <div className="pg-row-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text-muted)' }}>
                  <strong>URL:</strong> {renderWithRefBadges(d.url)}
                </div>
                {Object.keys(d.headers_redacted).length > 0 && (
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text-dim)' }}>
                    <strong>Headers:</strong> {JSON.stringify(d.headers_redacted)}
                  </div>
                )}
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Before Snapshot (Live GET)</th>
                      <th>Staged Request Payload</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="val-before">
                        {d.before ? JSON.stringify(d.before, null, 2) : 'No pre-image GET configured'}
                      </td>
                      <td className="val-after">
                        {d.request_body
                          ? renderWithRefBadges(JSON.stringify(d.request_body, null, 2))
                          : 'Empty body'}
                      </td>
                    </tr>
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
