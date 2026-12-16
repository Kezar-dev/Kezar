import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Lock } from 'lucide-react';
import type { OccCheckResult, OccFingerprintRecord } from '@kezar/core';
import { formatRelativeTime } from './shared.js';

export const OccSnapshotsView: React.FC<{
  fingerprints: OccFingerprintRecord[];
  liveCheck: OccCheckResult | null;
}> = ({ fingerprints, liveCheck }) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const driftedKeys = new Set(
    (liveCheck?.conflicts ?? []).map((c) => `${c.connector}:${c.resource_type}:${c.resource_key}`),
  );

  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Lock size={15} />
          Captured Optimistic Concurrency Fingerprints
        </span>
        <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {fingerprints.length} resource(s) guarded
        </span>
      </div>
      <div className="card-body">
        {fingerprints.length === 0 ? (
          <div style={{ color: 'var(--text-dim)', fontSize: 12 }}>
            No OCC pre-images captured in this session (e.g., insert-only or read-only operations).
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Connector / Resource</th>
                <th>Fingerprint Hash</th>
                <th>Captured</th>
                <th>Live Status</th>
              </tr>
            </thead>
            <tbody>
              {fingerprints.map((fp) => {
                const keyId = `${fp.connector}:${fp.resource_type}:${fp.resource_key}`;
                const isDrifted = driftedKeys.has(keyId);
                const isOpen = Boolean(expanded[fp.id]);
                return (
                  <React.Fragment key={fp.id}>
                    <tr>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          style={{ marginRight: 6 }}
                          onClick={() => setExpanded((p) => ({ ...p, [fp.id]: !isOpen }))}
                        >
                          {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        </button>
                        <strong>{fp.connector}</strong>:{fp.resource_type}
                        <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>
                          {fp.resource_key}
                        </div>
                      </td>
                      <td>
                        <code>{fp.fingerprint_hash.slice(0, 18)}…</code>
                      </td>
                      <td>{formatRelativeTime(fp.captured_at)}</td>
                      <td>
                        {liveCheck ? (
                          <span className={`chip ${isDrifted ? 'pill-conflict' : 'pill-merged'}`}>
                            {isDrifted ? 'DRIFTED LIVE' : 'FRESH'}
                          </span>
                        ) : (
                          <span className="chip">STAGED PRE-IMAGE</span>
                        )}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={4} className="sql-drawer">
                          {JSON.stringify(fp.snapshot_json, null, 2)}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
