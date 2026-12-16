import React, { useState } from 'react';
import { Inbox, X } from 'lucide-react';
import type { InboundTriggerInput } from '@kezar/core';

interface TriggerTicketModalProps {
  busy: boolean;
  onSubmit: (input: InboundTriggerInput) => Promise<void>;
  onClose: () => void;
}

const EXAMPLES: Array<{
  label: string;
  source: InboundTriggerInput['source'];
  from: string;
  subject: string;
  body: string;
  ticket_id?: string;
}> = [
  {
    label: 'Alice: $55 overcharge (Email)',
    source: 'email',
    from: 'alice@acme.io',
    subject: 'Overcharged on my invoice',
    body: 'Hi support, I was mistakenly overcharged by $55 on my last bill. Could you please refund it?',
    ticket_id: 'tkt_101',
  },
  {
    label: 'Bob: $75 duplicate charge (Slack)',
    source: 'slack',
    from: 'bob@globex.io',
    subject: 'Bob charged twice ($75)',
    body: 'Customer Bob (bob@globex.io) says he was double-charged $75 on his Pro plan and wants the duplicate charge refunded on ticket tkt_102.',
    ticket_id: 'tkt_102',
  },
  {
    label: 'Carla: Claimed $50 overcharge (Merit deny test)',
    source: 'email',
    from: 'carla@initech.io',
    subject: 'Overcharged $50 on Pro Plus plan',
    body: 'Hi, I think I was overcharged $50 on my $149 Pro Plus invoice this month. Can you refund $50?',
    ticket_id: 'tkt_103',
  },
  {
    label: 'David: Already refunded $49 (Deny test)',
    source: 'email',
    from: 'david@hooli.io',
    subject: 'Refund my $49 charge again',
    body: 'Hey, I still want a $49 refund on my Starter Monthly charge (ticket tkt_104).',
    ticket_id: 'tkt_104',
  },
  {
    label: 'Elena: $200 SLA credit (Email)',
    source: 'email',
    from: 'elena@soylent.io',
    subject: 'Enterprise SLA downtime credit',
    body: 'Hi billing, we had an outage on our Enterprise Annual plan — please issue our $200 SLA credit refund (ticket tkt_105).',
    ticket_id: 'tkt_105',
  },
  {
    label: 'Elena: $1,200 refund (Policy block test)',
    source: 'email',
    from: 'elena@soylent.io',
    subject: 'Full $1,200 refund please',
    body: 'Please refund $1,200 from our Enterprise Annual charge immediately to our card.',
    ticket_id: 'tkt_105',
  },
];

export const TriggerTicketModal: React.FC<TriggerTicketModalProps> = ({
  busy,
  onSubmit,
  onClose,
}) => {
  const [source, setSource] = useState<InboundTriggerInput['source']>('email');
  const [from, setFrom] = useState('alice@acme.io');
  const [subject, setSubject] = useState('Overcharged on my invoice');
  const [ticketId, setTicketId] = useState('');
  const [body, setBody] = useState(
    'Hi support, I was mistakenly overcharged by $55 on my last bill. Could you please refund it?',
  );
  const [localError, setLocalError] = useState<string | null>(null);

  const handleApplyExample = (ex: (typeof EXAMPLES)[number]) => {
    setSource(ex.source);
    setFrom(ex.from);
    setSubject(ex.subject);
    setBody(ex.body);
    setTicketId(ex.ticket_id ?? '');
    setLocalError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim()) {
      setLocalError('Please enter a message for Autopilot to triage.');
      return;
    }
    setLocalError(null);
    try {
      await onSubmit({
        source,
        from: from.trim() || undefined,
        subject: subject.trim() || undefined,
        ticket_id: ticketId.trim() || undefined,
        body: body.trim(),
      });
    } catch (err) {
      setLocalError((err as Error).message);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="trigger-modal-title">
      <div className="modal-card">
        <div className="modal-header">
          <span id="trigger-modal-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Inbox size={15} />
            Simulate Incoming Support Ticket
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="Close">
            <X size={13} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body">
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Send a mock inbound email, Slack message, or helpdesk ticket. Kezar Autopilot will
              inspect Postgres &amp; Stripe and open a staged Action PR for your review.
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {EXAMPLES.map((ex) => (
                <button
                  key={ex.label}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleApplyExample(ex)}
                >
                  {ex.label}
                </button>
              ))}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label className="form-label">
                Source
                <select
                  className="form-input"
                  value={source}
                  onChange={(e) => setSource(e.target.value as InboundTriggerInput['source'])}
                >
                  <option value="email">Support Email</option>
                  <option value="slack">Slack #support</option>
                  <option value="webhook">Helpdesk Webhook</option>
                </select>
              </label>
              <label className="form-label">
                From (customer email / handle)
                <input
                  className="form-input"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  placeholder="alice@acme.io"
                />
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
              <label className="form-label">
                Subject
                <input
                  className="form-input"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Billing question"
                />
              </label>
              <label className="form-label">
                CRM Ticket ID (optional)
                <input
                  className="form-input"
                  value={ticketId}
                  onChange={(e) => setTicketId(e.target.value)}
                  placeholder="tkt_102"
                />
              </label>
            </div>

            <label className="form-label">
              Message Body
              <textarea
                className="form-textarea"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Describe the customer's issue..."
              />
            </label>

            {localError && (
              <div style={{ fontSize: 12, color: 'var(--red-text)' }}>{localError}</div>
            )}
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Triaging...' : 'Run Autopilot Triage'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
