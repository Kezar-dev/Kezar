import React, { useEffect, useState } from 'react';
import { Download, Shield, X } from 'lucide-react';
import type { ConfigSummary, GovernanceStats } from '@kezar/core';
import { downloadComplianceAudit, fetchGovernanceStats } from '../api.js';
import { formatMoney } from './shared.js';

interface GovernanceModalProps {
  configSummary: ConfigSummary | null;
  onClose: () => void;
}

export const GovernanceModal: React.FC<GovernanceModalProps> = ({ configSummary, onClose }) => {
  const [stats, setStats] = useState<GovernanceStats | null>(null);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
  const [lastDigest, setLastDigest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void fetchGovernanceStats()
      .then(setStats)
      .catch((err) => setError((err as Error).message));
  }, []);

  const handleExport = async (format: 'json' | 'csv') => {
    setExporting(format);
    setError(null);
    try {
      const { filename, bundleSha256 } = await downloadComplianceAudit(format);
      setLastDigest(`${filename}${bundleSha256 ? ` · ${bundleSha256.slice(0, 23)}…` : ''}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="gov-modal-title">
      <div className="modal-card" style={{ maxWidth: 620 }}>
        <div className="modal-header">
          <span id="gov-modal-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Shield size={15} />
            Governance, Policy &amp; Compliance Export
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="Close">
            <X size={13} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {stats && (
            <div className="context-facts">
              <div className="context-fact">
                <span className="context-fact-label">Total Action PRs</span>
                <span className="context-fact-val tabular">
                  {stats.total_sessions} ({stats.merged_count} approved, {stats.ready_for_review_count} pending)
                </span>
              </div>
              <div className="context-fact">
                <span className="context-fact-label">Graduated Autonomy</span>
                <span className="context-fact-val tabular">
                  {stats.auto_merged_count} auto-executed · {stats.human_merged_count} human-approved
                </span>
              </div>
              <div className="context-fact">
                <span className="context-fact-label">Guardrails Triggered</span>
                <span className="context-fact-val tabular">
                  {stats.blocked_count} policy blocks · {stats.conflict_count} OCC conflicts · {stats.rejected_count} declined
                </span>
              </div>
              <div className="context-fact">
                <span className="context-fact-label">Refund Volume</span>
                <span className="context-fact-val tabular">
                  {formatMoney(stats.approved_refund_cents)} approved · {formatMoney(stats.blocked_or_denied_refund_cents)} blocked/declined
                </span>
              </div>
            </div>
          )}

          {configSummary && (
            <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
              <table className="data-table">
                <tbody>
                  <tr>
                    <td>Autonomy Mode</td>
                    <td><code>{configSummary.mode}</code></td>
                  </tr>
                  <tr>
                    <td>Stripe Refund Caps</td>
                    <td className="tabular">
                      Hard cap {formatMoney(configSummary.connectors.stripe.max_total_refund_cents)} · Auto-merge cap{' '}
                      {formatMoney(configSummary.connectors.stripe.auto_merge_max_refund_cents)}
                      {configSummary.connectors.stripe.refund_policy?.allow_auto_merge_verified_refunds
                        ? ' (Merit R3 auto-merge ON)'
                        : ' (Human review required)'}
                    </td>
                  </tr>
                  <tr>
                    <td>Postgres Limits</td>
                    <td className="tabular">
                      Max {configSummary.connectors.postgres.max_rows_affected} rows · Auto-merge max{' '}
                      {configSummary.connectors.postgres.auto_merge_max_rows} rows · DELETE{' '}
                      {configSummary.connectors.postgres.forbid_delete ? 'forbidden' : 'allowed'}
                    </td>
                  </tr>
                  <tr>
                    <td>Email Safety</td>
                    <td>
                      Mode <code>{configSummary.connectors.email.mode}</code> ·{' '}
                      {configSummary.connectors.email.auto_merge_with_verified_merit
                        ? 'Auto-send on verified merit'
                        : configSummary.connectors.email.require_approval
                          ? 'Human approval required'
                          : 'Auto-send allowed'}
                    </td>
                  </tr>
                  <tr>
                    <td>Team RBAC &amp; Slack</td>
                    <td>
                      {configSummary.team?.enabled
                        ? `RBAC ON (${configSummary.team.min_approvals} approval(s), admin for R3/R4: ${configSummary.team.require_admin_for_r3_r4 ? 'yes' : 'no'})`
                        : 'Solo operator mode'}{' '}
                      · Slack {configSummary.notifications_enabled ? 'connected' : 'not configured'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          <div
            style={{
              background: 'var(--bg-subtle)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>
              Compliance Audit Export (SOC 2 / EU AI Act)
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Export a secret-scrubbed ledger containing every Action PR, actor attribution, SHA-256
              approval-binding digest (<code>plan_hash</code>), OCC count, and policy verdict, sealed
              with a bundle <code>SHA-256</code> integrity checksum.
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={exporting !== null}
                onClick={() => void handleExport('json')}
              >
                <Download size={13} />
                {exporting === 'json' ? 'Exporting JSON...' : 'Download Audit JSON'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={exporting !== null}
                onClick={() => void handleExport('csv')}
              >
                <Download size={13} />
                {exporting === 'csv' ? 'Exporting CSV...' : 'Download Audit CSV'}
              </button>
            </div>
            {lastDigest && (
              <div style={{ fontSize: 11, color: 'var(--green-text)' }}>
                Exported: <code>{lastDigest}</code>
              </div>
            )}
            {error && (
              <div style={{ fontSize: 11.5, color: 'var(--red-text)' }}>{error}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
