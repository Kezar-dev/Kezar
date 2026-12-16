import React from 'react';
import { History } from 'lucide-react';
import type { AuditEventRecord } from '@kezar/core';

function eventChipClass(eventType: string): string {
  if (eventType === 'PR_MERGED' || eventType === 'OP_COMMITTED' || eventType === 'PR_APPROVED') {
    return 'pill-merged';
  }
  if (
    eventType === 'OCC_CONFLICT' ||
    eventType === 'SAGA_COMPENSATED' ||
    eventType === 'OP_EDITED' ||
    eventType === 'PR_REBASED'
  ) {
    return 'pill-conflict';
  }
  if (eventType === 'PR_PARTIAL_FAILURE' || eventType === 'PR_REJECTED') return 'pill-blocked';
  return 'pill-ready';
}

export const AuditTrailView: React.FC<{ events: AuditEventRecord[] }> = ({ events }) => {
  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <History size={15} />
          Immutable Session Audit Log
        </span>
        <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {events.length} event(s)
        </span>
      </div>
      <div className="card-body">
        {events.length === 0 ? (
          <div style={{ color: 'var(--text-dim)', fontSize: 12 }}>No audit events recorded.</div>
        ) : (
          events.map((ev) => (
            <div key={ev.id} className="audit-item">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className={`chip ${eventChipClass(ev.event_type)}`}>{ev.event_type}</span>
                {ev.actor && (
                  <span className="chip" style={{ fontSize: 10 }}>
                    {ev.actor.type}: {ev.actor.label}
                    {ev.actor.role ? ` (${ev.actor.role})` : ''}
                  </span>
                )}
                <span style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text-dim)' }}>
                  {new Date(ev.created_at).toLocaleString()}
                </span>
              </div>
              {Object.keys(ev.payload_json).length > 0 && (
                <pre
                  style={{
                    margin: '6px 0 0',
                    fontFamily: 'var(--mono)',
                    fontSize: 11,
                    color: 'var(--text-muted)',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {JSON.stringify(ev.payload_json, null, 2)}
                </pre>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
