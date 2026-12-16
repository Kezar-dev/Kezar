import React, { useState } from 'react';
import { Mail, Pencil, Save, X } from 'lucide-react';
import type { DeliveredEmailRecord, SessionStatus, StagedOpRecord } from '@kezar/core';
import { renderWithRefBadges, tierBadgeClass } from './shared.js';

interface EmailDiffViewProps {
  ops: StagedOpRecord[];
  deliveredEmails: DeliveredEmailRecord[];
  sessionStatus: SessionStatus;
  onEditEmail: (opId: string, patch: { to: string; subject: string; body_text: string }) => Promise<void>;
}

export const EmailDiffView: React.FC<EmailDiffViewProps> = ({
  ops,
  deliveredEmails,
  sessionStatus,
  onEditEmail,
}) => {
  const emailOps = ops.filter((o) => o.connector === 'email' && o.diff_json?.kind === 'email');
  const [editingOpId, setEditingOpId] = useState<string | null>(null);
  const [draftTo, setDraftTo] = useState('');
  const [draftSubject, setDraftSubject] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [saving, setSaving] = useState(false);

  if (emailOps.length === 0) return null;

  const canEdit = sessionStatus === 'READY_FOR_REVIEW' || sessionStatus === 'BLOCKED_BY_POLICY';
  const deliveredByOp = new Map(deliveredEmails.map((d) => [d.op_id, d]));

  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Mail size={15} />
          3. Outbound Emails (R4 — Sends Last)
        </span>
        <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {emailOps.length} email(s)
        </span>
      </div>
      <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {emailOps.map((op) => {
          if (op.diff_json?.kind !== 'email') return null;
          const d = op.diff_json;
          const delivered = deliveredByOp.get(op.id);
          const isEditing = editingOpId === op.id;

          return (
            <div key={op.id} className="email-card">
              <div className="email-meta">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div>
                    <strong>To:</strong>{' '}
                    {renderWithRefBadges(delivered ? delivered.to_addr : d.to)}
                    {d.reply_to ? (
                      <span style={{ color: 'var(--text-muted)' }}>
                        {' '}
                        · <strong>Reply-To:</strong> {d.reply_to}
                      </span>
                    ) : null}
                  </div>
                  <div>
                    <strong>Subject:</strong>{' '}
                    {renderWithRefBadges(delivered ? delivered.subject : d.subject)}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className={`chip ${tierBadgeClass(op.reversibility_tier)}`}>
                    step #{op.seq} · {op.reversibility_tier}
                  </span>
                  <span className={`chip ${delivered ? 'pill-merged' : 'pill-ready'}`}>
                    {delivered ? `DELIVERED (${delivered.id})` : op.commit_status}
                  </span>
                  {canEdit && !isEditing && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setEditingOpId(op.id);
                        setDraftTo(d.to);
                        setDraftSubject(d.subject);
                        setDraftBody(d.body_text);
                      }}
                    >
                      <Pencil size={12} />
                      Edit
                    </button>
                  )}
                </div>
              </div>

              {isEditing ? (
                <form
                  className="inline-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setSaving(true);
                    try {
                      await onEditEmail(op.id, {
                        to: draftTo.trim(),
                        subject: draftSubject.trim(),
                        body_text: draftBody,
                      });
                      setEditingOpId(null);
                    } catch {
                      // Parent displays error banner; keep inline editor open with user's draft intact
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  <label className="form-label">
                    To (email or $ref token)
                    <input
                      className="form-input"
                      value={draftTo}
                      onChange={(e) => setDraftTo(e.target.value)}
                      required
                    />
                  </label>
                  <label className="form-label">
                    Subject
                    <input
                      className="form-input"
                      value={draftSubject}
                      onChange={(e) => setDraftSubject(e.target.value)}
                      required
                    />
                  </label>
                  <label className="form-label">
                    Body (supports $ref interpolation)
                    <textarea
                      className="form-textarea"
                      value={draftBody}
                      onChange={(e) => setDraftBody(e.target.value)}
                      required
                    />
                  </label>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={saving}
                      onClick={() => setEditingOpId(null)}
                    >
                      <X size={12} />
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                      <Save size={12} />
                      {saving ? 'Saving...' : 'Save & Re-check Policy'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="email-body">
                  {renderWithRefBadges(delivered ? delivered.body_text : d.body_text)}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
