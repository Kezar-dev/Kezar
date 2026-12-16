import React, { useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, XCircle } from 'lucide-react';
import type { PolicyRuleResult } from '@kezar/core';

export const PolicyBar: React.FC<{ results: PolicyRuleResult[]; defaultCollapsed?: boolean }> = ({
  results,
  defaultCollapsed = false,
}) => {
  const [expanded, setExpanded] = useState(!defaultCollapsed);
  const [showReadOnly, setShowReadOnly] = useState(false);
  if (results.length === 0) return null;

  const readOnlyPass = results.filter((r) => r.rule_id.endsWith('.read_only') && r.status === 'PASS');
  const significant = results.filter((r) => !(r.rule_id.endsWith('.read_only') && r.status === 'PASS'));

  const blockedCount = results.filter((r) => r.status === 'BLOCK').length;
  const approvalCount = results.filter((r) => r.status === 'REQUIRE_APPROVAL').length;
  const passCount = results.filter((r) => r.status === 'PASS').length;

  return (
    <div className="card">
      <button
        type="button"
        className="card-header"
        style={{ width: '100%', border: 'none', borderBottom: expanded ? '1px solid var(--border)' : 'none', textAlign: 'left' }}
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          Safety checks
          <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: 12 }}>
            — {blockedCount > 0 ? `${blockedCount} blocked` : `${passCount} passed`}
            {approvalCount > 0 ? `, ${approvalCount} need approval` : ''}
          </span>
        </span>
        <span style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 11.5 }}>
          {blockedCount > 0 && <span className="chip pill-blocked">{blockedCount} blocked</span>}
          {approvalCount > 0 && <span className="chip pill-conflict">{approvalCount} approval</span>}
          <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>
            {expanded ? 'Hide' : 'Details'}
          </span>
        </span>
      </button>
      {expanded && (
        <div className="policy-list">
          {significant.map((r, idx) => (
            <div key={`${r.rule_id}-${idx}`} className="policy-row">
              {r.status === 'PASS' && <CheckCircle2 size={14} className="policy-icon-PASS" />}
              {r.status === 'REQUIRE_APPROVAL' && (
                <AlertCircle size={14} className="policy-icon-REQUIRE_APPROVAL" />
              )}
              {r.status === 'BLOCK' && <XCircle size={14} className="policy-icon-BLOCK" />}
              <span className="policy-rule-id">{r.rule_id}</span>
              <span style={{ color: 'var(--text-muted)' }}>—</span>
              <span>{r.message}</span>
            </div>
          ))}
          {readOnlyPass.length > 0 && (
            <button
              type="button"
              className="policy-row-btn"
              onClick={() => setShowReadOnly((v) => !v)}
              aria-expanded={showReadOnly}
            >
              {showReadOnly ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <CheckCircle2 size={13} className="policy-icon-PASS" />
              <span>
                {readOnlyPass.length} read-only check{readOnlyPass.length === 1 ? '' : 's'} passed
              </span>
            </button>
          )}
          {showReadOnly &&
            readOnlyPass.map((r, idx) => (
              <div key={`ro-${idx}`} className="policy-row" style={{ paddingLeft: 32 }}>
                <CheckCircle2 size={13} className="policy-icon-PASS" />
                <span className="policy-rule-id">{r.rule_id}</span>
                <span style={{ color: 'var(--text-muted)' }}>—</span>
                <span style={{ color: 'var(--text-muted)' }}>{r.message}</span>
              </div>
            ))}
        </div>
      )}
    </div>
  );
};
