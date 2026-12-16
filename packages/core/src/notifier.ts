import { resolveEnvTemplate } from './config.js';
import type { KezarEngine } from './engine.js';
import type {
  AuditEventType,
  SessionDetail,
  KezarConfig,
  KezarEvent,
} from './types.js';

function mapEventToAuditType(evt: KezarEvent): AuditEventType | null {
  switch (evt.type) {
    case 'session.submitted':
      return 'PR_SUBMITTED';
    case 'session.approved':
      return 'PR_APPROVED';
    case 'session.rebased':
      return 'PR_REBASED';
    case 'session.conflict':
      return 'OCC_CONFLICT';
    case 'session.merged':
      return 'PR_MERGED';
    case 'session.partial_failure':
      return 'PR_PARTIAL_FAILURE';
    case 'session.rolled_back':
      return 'PR_ROLLED_BACK';
    case 'session.rejected':
      return 'PR_REJECTED';
    case 'op.edited':
      return 'OP_EDITED';
    default:
      return null;
  }
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : cents > 0 ? '+' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export function formatSlackPayload(
  event: KezarEvent,
  detail: SessionDetail,
  reviewUrl: string,
  interactiveActions = false,
): Record<string, unknown> {
  const s = detail.session;
  let pgRows = 0;
  let stripeDelta = 0;
  let emailCount = 0;
  let httpCount = 0;

  for (const op of detail.ops) {
    if (!op.diff_json) continue;
    if (op.diff_json.kind === 'postgres') pgRows += op.diff_json.rows.length;
    else if (op.diff_json.kind === 'stripe') stripeDelta += op.diff_json.amount_delta_cents;
    else if (op.diff_json.kind === 'email') emailCount += 1;
    else if (op.diff_json.kind === 'http') httpCount += 1;
  }

  const parts: string[] = [];
  if (pgRows > 0) parts.push(`${pgRows} Postgres row(s)`);
  if (stripeDelta !== 0) parts.push(`Stripe ${formatCents(stripeDelta)}`);
  if (emailCount > 0) parts.push(`${emailCount} Email(s)`);
  if (httpCount > 0) parts.push(`${httpCount} HTTP call(s)`);
  const impact = parts.length > 0 ? parts.join(' | ') : `${detail.ops.length} op(s)`;

  const headerText = `Kezar [${s.status}]: ${s.title}`;
  const conflictNote =
    detail.conflicts.length > 0
      ? `\n*OCC Conflicts:* ${detail.conflicts.length} resource(s) drifted since staging.`
      : '';

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: headerText.slice(0, 150),
        emoji: false,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Summary:* ${s.summary ?? 'No summary provided.'}\n*Impact:* ${impact}\n*Policy:* ${s.policy_verdict ?? 'PENDING'}${conflictNote}\n<${reviewUrl}|Open Action PR Review>`,
      },
    },
  ];

  if (interactiveActions && s.status === 'READY_FOR_REVIEW') {
    const hasIrrev = detail.ops.some(
      (o) => o.reversibility_tier === 'R3' || o.reversibility_tier === 'R4',
    );
    const mutatingOps = detail.ops.filter((o) => o.reversibility_tier !== 'R0');
    const isDenyEmailOnly =
      /^\[DENI(ED|Y)/i.test(s.title ?? '') &&
      mutatingOps.length > 0 &&
      mutatingOps.every((o) => o.connector === 'email');
    const needsMultiApproval = detail.required_approvals > 1;
    const boundValue = detail.plan_hash ? `${s.id}|${detail.plan_hash}` : s.id;
    const approveBtn: Record<string, unknown> = {
      type: 'button',
      text: {
        type: 'plain_text',
        text: needsMultiApproval
          ? `Approve (${detail.approvals.length}/${detail.required_approvals})`
          : isDenyEmailOnly
            ? 'Send Denial Email'
            : 'Approve & Merge',
        emoji: false,
      },
      style: 'primary',
      action_id: needsMultiApproval ? 'kezar_approve' : 'kezar_merge',
      value: boundValue,
    };
    if (!needsMultiApproval && hasIrrev) {
      approveBtn.confirm = {
        title: {
          type: 'plain_text',
          text: isDenyEmailOnly ? 'Confirm Denial Email' : 'Confirm Irreversible Merge',
        },
        text: {
          type: 'mrkdwn',
          text: isDenyEmailOnly
            ? 'Send this denial explanation email to the customer? No refund or billing change will occur.'
            : `This Action PR includes R3/R4 irreversible mutations (${impact}). Commit live?`,
        },
        confirm: {
          type: 'plain_text',
          text: isDenyEmailOnly ? 'Send Email' : 'Commit Live',
        },
        deny: { type: 'plain_text', text: 'Cancel' },
      };
    }

    const elements: Array<Record<string, unknown>> = [approveBtn];
    if (needsMultiApproval) {
      elements.push({
        type: 'button',
        text: { type: 'plain_text', text: 'Merge PR', emoji: false },
        action_id: 'kezar_merge',
        value: boundValue,
      });
    }
    elements.push(
      {
        type: 'button',
        text: { type: 'plain_text', text: isDenyEmailOnly ? 'Discard Draft' : 'Reject', emoji: false },
        style: 'danger',
        action_id: 'kezar_reject',
        value: s.id,
      },
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Inspect Diff', emoji: false },
        url: reviewUrl,
        action_id: 'kezar_open_ui',
      },
    );
    blocks.push({ type: 'actions', elements });
  }

  return {
    text: `${headerText} — ${impact} (${reviewUrl})`,
    blocks,
  };
}

export function attachWebhookNotifier(
  engine: KezarEngine,
  config: KezarConfig,
  getUiUrl: () => string,
  fetchFn: typeof fetch = fetch,
): () => void {
  const rawHook = config.notifications.webhook_url;
  if (!rawHook) {
    return () => {};
  }
  const { value: resolvedUrl } = resolveEnvTemplate(rawHook);
  if (!resolvedUrl) {
    return () => {};
  }

  const allowed = new Set<AuditEventType>(config.notifications.events);

  return engine.onEvent((evt) => {
    const mapped = mapEventToAuditType(evt);
    if (!mapped || !allowed.has(mapped)) {
      return;
    }

    let detail: SessionDetail;
    try {
      detail = engine.getSessionDetail(evt.session_id);
    } catch {
      return;
    }

    const reviewUrl = `${getUiUrl()}/prs/${encodeURIComponent(evt.session_id)}`;
    const payload = formatSlackPayload(
      evt,
      detail,
      reviewUrl,
      Boolean(config.notifications.interactive_actions),
    );

    void fetchFn(resolvedUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {
      // Notifications must never crash the Kezar daemon
    });
  });
}
