import {
  REF_EXACT_REGEX,
  KezarError,
  type ConflictDetail,
  type Connector,
  type ConnectorCommitBatchResult,
  type ConnectorInvokeContext,
  type ConnectorInvokeResult,
  type EmailOpDiff,
  type Ledger,
  type OccFingerprintRecord,
  type StagedOpRecord,
  type ToolDescriptor,
} from '@kezar/core';

export interface EmailConnectorOptions {
  mode: 'sink' | 'resend' | 'smtp';
  resendApiKey?: string;
  fromAddress?: string;
}

export class EmailConnector implements Connector {
  readonly name = 'email' as const;
  private readonly ledger: Ledger;
  private readonly opts: EmailConnectorOptions;

  constructor(ledger: Ledger, opts: EmailConnectorOptions = { mode: 'sink' }) {
    this.ledger = ledger;
    this.opts = opts;
  }

  listTools(): ToolDescriptor[] {
    return [
      {
        name: 'email_send',
        connector: 'email',
        description: 'Stage an outbound email (strictly held as R4 irreversible until PR merge).',
        reversibility_tier: 'R4',
      },
    ];
  }

  async invoke(
    ctx: ConnectorInvokeContext,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ConnectorInvokeResult> {
    if (toolName !== 'email_send') {
      throw new KezarError('UNKNOWN_TOOL_BLOCKED', `Unknown Email tool: ${toolName}`, 400);
    }
    const to = String(input.to ?? '').trim();
    const subject = String(input.subject ?? '').trim();
    const bodyText = String(input.body_text ?? '');
    const toIsRef = REF_EXACT_REGEX.test(to);
    if (!to || (!to.includes('@') && !toIsRef) || !subject || !bodyText) {
      throw new KezarError(
        'INVALID_INPUT',
        'email_send requires valid to (email or $ref), subject, and body_text.',
        400,
      );
    }

    const diff: EmailOpDiff = {
      kind: 'email',
      to,
      subject,
      body_text: bodyText,
      body_html: typeof input.body_html === 'string' ? input.body_html : undefined,
      reply_to: typeof input.reply_to === 'string' ? input.reply_to : undefined,
    };

    const previewTo = toIsRef ? ctx.refPreviewLookup[to] : undefined;

    return {
      reversibilityTier: 'R4',
      virtualOutput: {
        staged: true,
        status: 'queued_for_pr_merge',
        to,
        ...(previewTo !== undefined ? { preview_to: previewTo } : {}),
        subject,
      },
      symbolicRefsProduced: {},
      diff,
      occSnapshots: [],
      isReadOnly: false,
    };
  }

  async checkOcc(_fingerprints: OccFingerprintRecord[]): Promise<ConflictDetail[]> {
    return [];
  }

  async commitBatch(
    ops: StagedOpRecord[],
    resolvedInputsByOpId: Map<string, Record<string, unknown>>,
    sessionId: string,
  ): Promise<ConnectorCommitBatchResult> {
    const results: ConnectorCommitBatchResult['results'] = [];

    for (const op of ops) {
      const input = resolvedInputsByOpId.get(op.id) ?? op.input_json;
      const to = String(input.to);
      const subject = String(input.subject);
      const bodyText = String(input.body_text);
      const bodyHtml = typeof input.body_html === 'string' ? input.body_html : undefined;

      if (this.opts.mode === 'sink') {
        const rec = this.ledger.insertDeliveredEmail({
          session_id: sessionId,
          op_id: op.id,
          to_addr: to,
          subject,
          body_text: bodyText,
          body_html: bodyHtml,
        });
        results.push({
          opId: op.id,
          liveOutput: { delivered: true, mode: 'sink', email_id: rec.id, to, subject },
          producedRefs: {},
        });
      } else if (this.opts.mode === 'resend') {
        const apiKey = this.opts.resendApiKey ?? process.env.RESEND_API_KEY;
        if (!apiKey) {
          throw new KezarError('EMAIL_CONFIG_ERROR', 'RESEND_API_KEY is not configured', 500);
        }
        const resp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            from: this.opts.fromAddress ?? 'Kezar <onboarding@resend.dev>',
            to: [to],
            subject,
            text: bodyText,
            html: bodyHtml,
            reply_to: typeof input.reply_to === 'string' ? input.reply_to : undefined,
          }),
        });
        if (!resp.ok) {
          const text = await resp.text();
          throw new KezarError('EMAIL_DELIVERY_FAILED', `Resend error (${resp.status}): ${text}`, 502);
        }
        const data = (await resp.json()) as Record<string, unknown>;
        results.push({
          opId: op.id,
          liveOutput: { delivered: true, mode: 'resend', ...data },
          producedRefs: {},
        });
      } else {
        throw new KezarError(
          'EMAIL_MODE_UNSUPPORTED',
          `Email mode "${this.opts.mode}" is not configured for live transport; use sink or resend.`,
          500,
        );
      }
    }

    return { results };
  }

  async compensate(_op: StagedOpRecord, _sessionId: string): Promise<void> {
    // R4 strictly irreversible; never compensated
  }
}
