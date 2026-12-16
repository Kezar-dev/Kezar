import { createHash } from 'node:crypto';
import {
  buildExecutionDag,
  extractRefs,
  REF_EXACT_REGEX,
  substituteRefs,
  validateConsumedRefs,
} from './refs.js';
import {
  evaluateOpPolicy,
  evaluateResolvedEmailPolicy,
  evaluateSessionPolicy,
} from './policy.js';
import type { AppendOccFingerprintInput, Ledger, ListSessionsOptions } from './ledger.js';
import {
  KezarError,
  type ActorIdentity,
  type ComplianceAuditBundle,
  type ComplianceAuditSessionEntry,
  type ConfigSummary,
  type Connector,
  type ConnectorName,
  type EmailOpDiff,
  type GovernanceStats,
  type HttpOpDiff,
  type OccCheckResult,
  type PolicyRuleResult,
  type RefundEligibilityAssessment,
  type ReviewerRole,
  type SessionDetail,
  type SessionRecord,
  type SessionStatus,
  type SessionSummary,
  type KezarConfig,
  type KezarEvent,
  type StagedOpRecord,
} from './types.js';

function canonicalizeJson(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalizeJson);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJson((val as Record<string, unknown>)[key]);
    }
    return out;
  }
  return val;
}

/**
 * Cryptographic approval-binding digest (SHA-256) over the exact ordered staged
 * mutating operations. Verified on approve/merge so nothing can silently change
 * between human review and live execution.
 */
export function computePlanHash(ops: StagedOpRecord[]): string {
  const canonical = ops
    .filter((o) => o.reversibility_tier !== 'R0')
    .sort((a, b) => a.seq - b.seq)
    .map((o) => ({
      seq: o.seq,
      connector: o.connector,
      tool_name: o.tool_name,
      reversibility_tier: o.reversibility_tier,
      input_json: canonicalizeJson(o.input_json),
    }));
  const digest = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function escapeCsvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function isAutoMergedActor(actor?: ActorIdentity | null): boolean {
  return actor?.id === 'auto_merge_safe' || actor?.id === 'graduated_autonomy_merit';
}

export function formatComplianceAuditCsv(bundle: ComplianceAuditBundle): string {
  const headers = [
    'session_id',
    'created_at',
    'merged_at',
    'status',
    'policy_verdict',
    'eligibility_decision',
    'title',
    'created_by',
    'resolved_by',
    'approver_count',
    'financial_impact_usd',
    'pg_rows_affected',
    'email_count',
    'http_count',
    'conflict_count',
    'occ_fingerprints',
    'plan_hash',
    'bundle_sha256',
  ];
  const rows = bundle.sessions.map((s) =>
    [
      s.session_id,
      s.created_at,
      s.merged_at ?? '',
      s.status,
      s.policy_verdict ?? '',
      s.eligibility_decision ?? '',
      s.title,
      s.created_by ? `${s.created_by.label} (${s.created_by.type})` : '',
      s.resolved_by ? `${s.resolved_by.label} (${s.resolved_by.type})` : '',
      s.approvals.length,
      (s.financial_impact_cents / 100).toFixed(2),
      s.pg_rows_affected,
      s.email_count,
      s.http_count,
      s.conflict_count,
      s.occ_fingerprint_count,
      s.plan_hash,
      bundle.bundle_sha256,
    ]
      .map(escapeCsvCell)
      .join(','),
  );
  return [headers.join(','), ...rows].join('\n');
}

export class KezarEngine {
  private readonly ledger: Ledger;
  private readonly config: KezarConfig;
  private readonly connectors: Map<ConnectorName, Connector>;
  private readonly secretsToScrub: string[];
  private readonly listeners = new Set<(evt: KezarEvent) => void>();
  private readonly sessionLocks = new Map<string, Promise<void>>();

  constructor(
    ledger: Ledger,
    config: KezarConfig,
    connectors: Map<ConnectorName, Connector>,
    secretsToScrub: string[] = [],
  ) {
    this.ledger = ledger;
    this.config = config;
    this.connectors = connectors;
    this.secretsToScrub = secretsToScrub.filter((s) => typeof s === 'string' && s.length >= 6);
  }

  private withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.sessionLocks.set(sessionId, tail);
    return prev
      .then(() => fn())
      .finally(() => {
        release();
        if (this.sessionLocks.get(sessionId) === tail) {
          this.sessionLocks.delete(sessionId);
        }
      });
  }

  scrubValue(val: unknown): unknown {
    if (typeof val === 'string') return this.scrub(val);
    if (Array.isArray(val)) return val.map((item) => this.scrubValue(item));
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = this.scrubValue(v);
      }
      return out;
    }
    return val;
  }

  onEvent(listener: (evt: KezarEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(
    type: KezarEvent['type'],
    sessionId: string,
    payload?: Record<string, unknown>,
  ): void {
    const evt: KezarEvent = {
      type,
      session_id: sessionId,
      timestamp: new Date().toISOString(),
      payload,
    };
    for (const listener of this.listeners) {
      try {
        listener(evt);
      } catch {
        // ignore broken SSE listener
      }
    }
  }

  scrub(text: string): string {
    let out = text;
    for (const secret of this.secretsToScrub) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  createSession(title = 'Untitled Action PR', actor?: ActorIdentity | null): SessionRecord {
    const session = this.ledger.createSession(title, actor ?? null);
    this.ledger.appendAuditEvent(session.id, 'SESSION_CREATED', { title: session.title }, actor);
    this.emit('session.created', session.id, { title: session.title });
    return session;
  }

  listSessions(opts?: ListSessionsOptions): SessionSummary[] {
    return this.ledger.listSessions(opts);
  }

  getGovernanceStats(): GovernanceStats {
    const all = this.ledger.listSessions({ limit: 5000 });
    const stats: GovernanceStats = {
      total_sessions: all.length,
      ready_for_review_count: 0,
      merged_count: 0,
      auto_merged_count: 0,
      human_merged_count: 0,
      blocked_count: 0,
      rejected_count: 0,
      conflict_count: 0,
      approved_refund_cents: 0,
      blocked_or_denied_refund_cents: 0,
    };

    for (const s of all) {
      if (s.status === 'READY_FOR_REVIEW') stats.ready_for_review_count++;
      else if (s.status === 'MERGED') {
        stats.merged_count++;
        if (isAutoMergedActor(s.resolved_by)) stats.auto_merged_count++;
        else stats.human_merged_count++;
        if (s.stripe_net_delta_cents < 0) {
          stats.approved_refund_cents += Math.abs(s.stripe_net_delta_cents);
        }
      } else if (s.status === 'BLOCKED_BY_POLICY') {
        stats.blocked_count++;
        if (s.stripe_net_delta_cents < 0) {
          stats.blocked_or_denied_refund_cents += Math.abs(s.stripe_net_delta_cents);
        }
      } else if (s.status === 'REJECTED') {
        stats.rejected_count++;
        if (s.stripe_net_delta_cents < 0) {
          stats.blocked_or_denied_refund_cents += Math.abs(s.stripe_net_delta_cents);
        }
      } else if (s.status === 'CONFLICT') {
        stats.conflict_count++;
        if (s.stripe_net_delta_cents < 0) {
          stats.blocked_or_denied_refund_cents += Math.abs(s.stripe_net_delta_cents);
        }
      }
    }
    return stats;
  }

  exportComplianceAudit(
    opts: { status?: SessionStatus; since?: string; until?: string; limit?: number } = {},
  ): ComplianceAuditBundle {
    const summaries = this.ledger.listSessions({
      status: opts.status,
      limit: Math.min(Math.max(opts.limit ?? 500, 1), 5000),
    });
    const sinceTs = opts.since ? Date.parse(opts.since) : Number.NaN;
    const untilTs = opts.until ? Date.parse(opts.until) : Number.NaN;

    const filtered = summaries.filter((s) => {
      const ts = Date.parse(s.created_at);
      if (!Number.isNaN(sinceTs) && ts < sinceTs) return false;
      if (!Number.isNaN(untilTs) && ts > untilTs) return false;
      return true;
    });

    const entries: ComplianceAuditSessionEntry[] = filtered.map((s) => {
      const detail = this.getSessionDetail(s.id);
      const subEvt = [...detail.audit_events]
        .reverse()
        .find((e) => e.event_type === 'PR_SUBMITTED');
      const elig =
        subEvt?.payload_json?.eligibility && typeof subEvt.payload_json.eligibility === 'object'
          ? (subEvt.payload_json.eligibility as RefundEligibilityAssessment)
          : null;

      return {
        session_id: detail.session.id,
        title: detail.session.title,
        status: detail.session.status,
        policy_verdict: detail.session.policy_verdict,
        plan_hash: detail.plan_hash,
        created_at: detail.session.created_at,
        merged_at: detail.session.merged_at,
        created_by: detail.session.created_by ?? null,
        resolved_by: detail.session.resolved_by ?? null,
        approvals: detail.approvals,
        eligibility_decision: elig?.decision ?? null,
        eligibility_reason: elig?.reason ?? null,
        financial_impact_cents: s.stripe_net_delta_cents,
        pg_rows_affected: s.pg_rows_affected,
        email_count: s.email_count,
        http_count: s.http_count,
        conflict_count: detail.conflicts.length,
        occ_fingerprint_count: detail.occ_fingerprints.length,
        operations: detail.ops
          .filter((o) => o.reversibility_tier !== 'R0')
          .map((o) => ({
            seq: o.seq,
            connector: o.connector,
            tool_name: o.tool_name,
            tier: o.reversibility_tier,
            commit_status: o.commit_status,
            input_json: this.scrubValue(o.input_json) as Record<string, unknown>,
          })),
        audit_events: this.scrubValue(detail.audit_events) as typeof detail.audit_events,
      };
    });

    const summary: GovernanceStats = {
      total_sessions: entries.length,
      ready_for_review_count: entries.filter((e) => e.status === 'READY_FOR_REVIEW').length,
      merged_count: entries.filter((e) => e.status === 'MERGED').length,
      auto_merged_count: entries.filter(
        (e) => e.status === 'MERGED' && isAutoMergedActor(e.resolved_by),
      ).length,
      human_merged_count: entries.filter(
        (e) => e.status === 'MERGED' && !isAutoMergedActor(e.resolved_by),
      ).length,
      blocked_count: entries.filter((e) => e.status === 'BLOCKED_BY_POLICY').length,
      rejected_count: entries.filter((e) => e.status === 'REJECTED').length,
      conflict_count: entries.filter((e) => e.status === 'CONFLICT').length,
      approved_refund_cents: entries
        .filter((e) => e.status === 'MERGED' && e.financial_impact_cents < 0)
        .reduce((acc, e) => acc + Math.abs(e.financial_impact_cents), 0),
      blocked_or_denied_refund_cents: entries
        .filter(
          (e) =>
            (e.status === 'BLOCKED_BY_POLICY' ||
              e.status === 'REJECTED' ||
              e.status === 'CONFLICT') &&
            e.financial_impact_cents < 0,
        )
        .reduce((acc, e) => acc + Math.abs(e.financial_impact_cents), 0),
    };

    const generatedAt = new Date().toISOString();
    const payloadForHash = {
      schema_version: 'kezar.audit.v1' as const,
      generated_at: generatedAt,
      filters: {
        status: opts.status ?? null,
        since: opts.since ?? null,
        until: opts.until ?? null,
      },
      summary,
      sessions: entries,
    };
    const bundleSha = `sha256:${createHash('sha256')
      .update(JSON.stringify(canonicalizeJson(payloadForHash)), 'utf8')
      .digest('hex')}`;

    return this.scrubValue({
      ...payloadForHash,
      bundle_sha256: bundleSha,
    }) as ComplianceAuditBundle;
  }

  getApprovalRequirements(ops: StagedOpRecord[]): {
    required_approvals: number;
    required_role: ReviewerRole;
  } {
    const team = this.config.team;
    if (!team?.enabled) {
      return { required_approvals: 1, required_role: 'reviewer' };
    }
    const minApprovals = Math.max(1, team.approvals.min_approvals);
    let requiredRole: ReviewerRole = 'reviewer';
    const hasIrrev = ops.some(
      (o) => o.reversibility_tier === 'R3' || o.reversibility_tier === 'R4',
    );
    if (team.approvals.require_admin_for_r3_r4 && hasIrrev) {
      requiredRole = 'admin';
    }
    if (team.approvals.admin_refund_threshold_cents !== undefined) {
      const totalRefund = ops.reduce((acc, op) => {
        if (op.connector === 'stripe' && op.diff_json?.kind === 'stripe' && op.diff_json.action === 'refund') {
          return acc + Math.abs(op.diff_json.amount_delta_cents);
        }
        return acc;
      }, 0);
      if (totalRefund > team.approvals.admin_refund_threshold_cents) {
        requiredRole = 'admin';
      }
    }
    return { required_approvals: minApprovals, required_role: requiredRole };
  }

  /**
   * Startup crash recovery: any session left in COMMITTING when the daemon boots
   * cannot be safely assumed rolled back or committed, so transition it to
   * PARTIAL_FAILURE with an explicit audit record for operator inspection.
   */
  recoverStaleCommittingSessions(): SessionRecord[] {
    const stale = this.ledger.listSessionsByStatus('COMMITTING');
    const recovered: SessionRecord[] = [];
    const recoveredAt = new Date().toISOString();
    for (const sess of stale) {
      const ok = this.ledger.transitionSessionStatus(sess.id, ['COMMITTING'], 'PARTIAL_FAILURE');
      if (!ok) continue;
      const ops = this.ledger.getStagedOps(sess.id);
      const committedSeqs = ops.filter((o) => o.commit_status === 'COMMITTED').map((o) => o.seq);
      const pendingSeqs = ops.filter((o) => o.commit_status === 'PENDING').map((o) => o.seq);
      this.ledger.appendAuditEvent(sess.id, 'PR_PARTIAL_FAILURE', {
        reason:
          'Daemon restarted while session was COMMITTING; verify external side effects before retrying.',
        recovered_at: recoveredAt,
        committed_seqs: committedSeqs,
        pending_seqs: pendingSeqs,
      });
      this.emit('session.partial_failure', sess.id, {
        recovered_from_crash: true,
        committed_seqs: committedSeqs,
        pending_seqs: pendingSeqs,
      });
      const updated = this.ledger.getSession(sess.id);
      if (updated) recovered.push(updated);
    }
    return recovered;
  }

  getConfigSummary(): ConfigSummary {
    return {
      mode: this.config.mode,
      notifications_enabled: Boolean(this.config.notifications.webhook_url),
      team: {
        enabled: Boolean(this.config.team?.enabled),
        min_approvals: this.config.team?.approvals.min_approvals ?? 1,
        require_admin_for_r3_r4: Boolean(this.config.team?.approvals.require_admin_for_r3_r4),
      },
      connectors: {
        postgres: {
          enabled: this.config.connectors.postgres.enabled,
          forbid_delete: this.config.connectors.postgres.forbid_delete,
          max_rows_affected: this.config.connectors.postgres.max_rows_affected,
          auto_merge_max_rows: this.config.connectors.postgres.auto_merge_max_rows,
        },
        stripe: {
          enabled: this.config.connectors.stripe.enabled,
          max_total_refund_cents: this.config.connectors.stripe.max_total_refund_cents,
          auto_merge_max_refund_cents: this.config.connectors.stripe.auto_merge_max_refund_cents,
          forbid_immediate_cancel: this.config.connectors.stripe.forbid_immediate_cancel,
          refund_policy: this.config.connectors.stripe.refund_policy,
        },
        email: {
          enabled: this.config.connectors.email.enabled,
          mode: this.config.connectors.email.mode,
          require_approval: this.config.connectors.email.require_approval,
          auto_merge_with_verified_merit: Boolean(
            this.config.connectors.email.auto_merge_with_verified_merit,
          ),
          allowed_domains: this.config.connectors.email.allowed_domains,
        },
        http: {
          enabled: this.config.connectors.http.enabled,
          max_calls_per_session: this.config.connectors.http.max_calls_per_session,
          endpoints: this.config.connectors.http.endpoints.map((ep) => ({
            name: ep.name,
            method: ep.method,
            reversibility_tier: ep.reversibility_tier,
            description: ep.description,
          })),
        },
      },
    };
  }

  getSessionDetail(sessionId: string): SessionDetail {
    const session = this.ledger.getSession(sessionId);
    if (!session) {
      throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
    }
    const ops = this.ledger.getStagedOps(sessionId);
    const dag = buildExecutionDag(ops);
    const { results } = evaluateSessionPolicy(ops, this.config);

    // Annotate Postgres diffs that depend on an R3/R4 upstream step
    const tierBySeq = new Map<number, string>(ops.map((o) => [o.seq, o.reversibility_tier]));
    const annotatedOps = ops.map((op) => {
      if (op.diff_json?.kind === 'postgres') {
        const dependsOnIrrev = dag.edges.some((e) => {
          if (e.to_seq !== op.seq) return false;
          const upTier = tierBySeq.get(e.from_seq);
          return upTier === 'R3' || upTier === 'R4';
        });
        if (dependsOnIrrev) {
          return {
            ...op,
            diff_json: { ...op.diff_json, depends_on_irreversible: true },
          };
        }
      }
      return op;
    });

    const { required_approvals, required_role } = this.getApprovalRequirements(ops);
    return {
      session,
      plan_hash: computePlanHash(ops),
      ops: annotatedOps,
      dag_edges: dag.edges,
      policy_results: results,
      occ_fingerprints: this.ledger.getOccFingerprints(sessionId),
      conflicts: this.ledger.getSessionConflicts(sessionId),
      audit_events: this.ledger.getAuditEvents(sessionId),
      delivered_emails: this.ledger.getDeliveredEmails(sessionId),
      approvals: this.ledger.getApprovals(sessionId),
      required_approvals,
      required_role,
    };
  }

  async renameSession(sessionId: string, title: string): Promise<SessionRecord> {
    return this.withSessionLock(sessionId, async () => {
      const session = this.ledger.getSession(sessionId);
      if (!session) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (session.status !== 'OPEN') {
        throw new KezarError(
          'SESSION_NOT_OPEN',
          `Session ${sessionId} is ${session.status}; cannot rename non-OPEN session.`,
          409,
        );
      }
      this.ledger.updateSessionStatus(sessionId, 'OPEN', { title });
      return this.ledger.getSession(sessionId)!;
    });
  }

  async invoke(
    sessionId: string,
    connectorName: ConnectorName,
    toolName: string,
    input: Record<string, unknown>,
    actor?: ActorIdentity | null,
  ): Promise<{
    op: StagedOpRecord;
    virtual_output: Record<string, unknown>;
    policy_results: PolicyRuleResult[];
  }> {
    return this.withSessionLock(sessionId, async () => {
      const session = this.ledger.getSession(sessionId);
      if (!session) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (session.status !== 'OPEN') {
        throw new KezarError(
          'SESSION_NOT_OPEN',
          `Session ${sessionId} is ${session.status}; cannot invoke tools on non-OPEN sessions.`,
          409,
        );
      }

      const connector = this.connectors.get(connectorName);
      if (!connector) {
        throw new KezarError(
          'UNKNOWN_CONNECTOR',
          `Connector "${String(connectorName)}" is not configured.`,
          400,
        );
      }

      const priorOps = this.ledger.getStagedOps(sessionId);
      const seq = priorOps.length + 1;
      const refPreviewLookup: Record<string, unknown> = {};
      for (const op of priorOps) {
        Object.assign(refPreviewLookup, op.symbolic_refs_produced_json);
      }

      const preScanRefs = extractRefs(input);
      for (const ref of preScanRefs) {
        if (!(ref in refPreviewLookup)) {
          throw new KezarError(
            'UNRESOLVED_REF',
            `Unknown symbolic reference "${ref}" — must reference a prior step's produced $ref.`,
            400,
          );
        }
      }

      const res = await connector.invoke(
        { sessionId, seq, priorOps, refPreviewLookup },
        toolName,
        input,
      );

      const refsConsumed = res.symbolicRefsConsumed ?? preScanRefs;
      for (const ref of refsConsumed) {
        if (!(ref in refPreviewLookup)) {
          throw new KezarError(
            'UNRESOLVED_REF',
            `Unknown symbolic reference "${ref}" — must reference a prior step's produced $ref.`,
            400,
          );
        }
      }
      const tempOp: StagedOpRecord = {
        id: 'op_pending',
        session_id: sessionId,
        seq,
        connector: connectorName,
        tool_name: toolName,
        reversibility_tier: res.reversibilityTier,
        input_json: input,
        virtual_output_json: res.virtualOutput,
        symbolic_refs_produced_json: res.symbolicRefsProduced,
        symbolic_refs_consumed_json: refsConsumed,
        diff_json: res.diff,
        policy_result_json: [],
        commit_status: 'PENDING',
        live_output_json: null,
        compensated_at: null,
        created_at: new Date().toISOString(),
      };

      const dagCheck = buildExecutionDag([...priorOps, tempOp]);
      if (dagCheck.hasCycle) {
        throw new KezarError(
          'DAG_CYCLE',
          `Tool call introduces a circular $ref dependency.`,
          400,
        );
      }

      const opPolicy = evaluateOpPolicy(tempOp, priorOps, this.config);
      const op = this.ledger.appendStagedOp({
        session_id: sessionId,
        seq,
        connector: connectorName,
        tool_name: toolName,
        reversibility_tier: res.reversibilityTier,
        input_json: input,
        virtual_output_json: res.virtualOutput,
        symbolic_refs_produced_json: res.symbolicRefsProduced,
        symbolic_refs_consumed_json: refsConsumed,
        diff_json: res.diff,
        policy_result_json: opPolicy,
      });

      if (res.reversibilityTier === 'R0') {
        this.ledger.updateStagedOpCommit(op.id, 'SKIPPED', res.virtualOutput);
      }

      for (const fp of res.occSnapshots) {
        this.ledger.recordOccFingerprint({
          session_id: sessionId,
          connector: connectorName,
          ...fp,
        });
      }

      this.ledger.appendAuditEvent(
        sessionId,
        'OP_STAGED',
        {
          op_id: op.id,
          seq,
          connector: connectorName,
          tool_name: toolName,
          tier: res.reversibilityTier,
        },
        actor,
      );
      this.emit('op.staged', sessionId, { op_id: op.id, seq, tool_name: toolName });

      return {
        op,
        virtual_output: res.virtualOutput,
        policy_results: opPolicy,
      };
    });
  }

  async submit(
    sessionId: string,
    title: string,
    summary: string,
    actor?: ActorIdentity | null,
    meta?: Record<string, unknown>,
  ): Promise<{ session: SessionRecord; policy_results: PolicyRuleResult[]; auto_merged: boolean }> {
    return this.withSessionLock(sessionId, async () => {
      const session = this.ledger.getSession(sessionId);
      if (!session) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (session.status !== 'OPEN') {
        throw new KezarError(
          'SESSION_NOT_OPEN',
          `Session ${sessionId} is ${session.status}; only OPEN sessions can be submitted.`,
          409,
        );
      }

      const allOps = this.ledger.getStagedOps(sessionId);
      const unresolvedRefs = validateConsumedRefs(allOps);
      if (unresolvedRefs.length > 0) {
        throw new KezarError(
          'UNRESOLVED_REF',
          `Unresolved symbolic reference(s): ${unresolvedRefs.join(', ')}`,
          400,
        );
      }
      const dag = buildExecutionDag(allOps);
      if (dag.hasCycle) {
        throw new KezarError('DAG_CYCLE', 'Staged operations contain a $ref dependency cycle.', 400);
      }

      const eligibility =
        meta?.eligibility && typeof meta.eligibility === 'object'
          ? (meta.eligibility as RefundEligibilityAssessment)
          : undefined;
      const { verdict, results, autoMergeEligible, meritAutoMerged } = evaluateSessionPolicy(
        allOps,
        this.config,
        eligibility,
      );
      const targetStatus =
        verdict === 'BLOCK'
          ? 'BLOCKED_BY_POLICY'
          : autoMergeEligible
            ? 'AUTO_APPROVED'
            : 'READY_FOR_REVIEW';

      const ok = this.ledger.transitionSessionStatus(sessionId, ['OPEN'], targetStatus, {
        title: title || session.title,
        summary,
        policy_verdict: verdict,
      });
      if (!ok) {
        throw new KezarError('STATE_CONFLICT', `Session ${sessionId} could not be submitted.`, 409);
      }

      const planHash = computePlanHash(allOps);
      this.ledger.appendAuditEvent(
        sessionId,
        'POLICY_EVALUATED',
        {
          verdict,
          rule_count: results.length,
          auto_merge_eligible: autoMergeEligible,
          merit_auto_merged: Boolean(meritAutoMerged),
        },
        actor,
      );
      this.ledger.appendAuditEvent(
        sessionId,
        'PR_SUBMITTED',
        {
          status: targetStatus,
          title,
          plan_hash: planHash,
          ...(meta ?? {}),
        },
        actor,
      );
      this.emit('session.submitted', sessionId, { status: targetStatus, verdict });

      if (autoMergeEligible) {
        const merged = await this.mergeUnlocked(
          sessionId,
          {
            type: 'system',
            id: meritAutoMerged ? 'graduated_autonomy_merit' : 'auto_merge_safe',
            label: meritAutoMerged
              ? 'Graduated Autonomy (Verified Merit)'
              : 'Auto-Merge Policy',
            role: 'admin',
          },
          planHash,
        );
        return {
          session: merged.session,
          policy_results: results,
          auto_merged: merged.session.status === 'MERGED',
        };
      }

      return {
        session: this.ledger.getSession(sessionId)!,
        policy_results: results,
        auto_merged: false,
      };
    });
  }

  async checkConflicts(sessionId: string): Promise<OccCheckResult> {
    return this.withSessionLock(sessionId, async () => {
      const existing = this.ledger.getSession(sessionId);
      if (!existing) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      const fingerprints = this.ledger.getOccFingerprints(sessionId);
      const conflicts = [];
      for (const connector of this.connectors.values()) {
        const cConflicts = await connector.checkOcc(fingerprints);
        conflicts.push(...cConflicts);
      }
      return {
        session_id: sessionId,
        checked_at: new Date().toISOString(),
        fingerprint_count: fingerprints.length,
        conflicts,
      };
    });
  }

  async editOp(
    sessionId: string,
    opId: string,
    patch: Record<string, unknown>,
    actor?: ActorIdentity | null,
  ): Promise<SessionDetail> {
    return this.withSessionLock(sessionId, async () => {
      const session = this.ledger.getSession(sessionId);
      if (!session) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (session.status !== 'READY_FOR_REVIEW' && session.status !== 'BLOCKED_BY_POLICY') {
        throw new KezarError(
          'EDIT_NOT_ALLOWED',
          `Session ${sessionId} is ${session.status}; operations can only be edited when READY_FOR_REVIEW or BLOCKED_BY_POLICY.`,
          409,
        );
      }

      const targetOp = this.ledger.getStagedOp(opId);
      if (!targetOp || targetOp.session_id !== sessionId) {
        throw new KezarError('OP_NOT_FOUND', `Staged operation ${opId} not found in session ${sessionId}`, 404);
      }

      const allOps = this.ledger.getStagedOps(sessionId);
      const priorOps = allOps.filter((o) => o.seq < targetOp.seq);
      const priorProduced = new Set<string>();
      const refPreviewLookup: Record<string, unknown> = {};
      for (const p of priorOps) {
        for (const [key, val] of Object.entries(p.symbolic_refs_produced_json)) {
          priorProduced.add(key);
          refPreviewLookup[key] = val;
        }
      }

      const fieldsChanged: string[] = [];
      let nextInput: Record<string, unknown> = { ...targetOp.input_json };
      let nextDiff = targetOp.diff_json;
      let nextVirtualOutput = targetOp.virtual_output_json;

      if (targetOp.connector === 'email' && targetOp.tool_name === 'email_send') {
        const allowedKeys = ['to', 'subject', 'body_text', 'body_html', 'reply_to'] as const;
        for (const k of allowedKeys) {
          if (k in patch) {
            if (patch[k] === null || patch[k] === undefined || patch[k] === '') {
              if (k === 'body_html' || k === 'reply_to') {
                delete nextInput[k];
                fieldsChanged.push(k);
                continue;
              }
            }
            if (typeof patch[k] !== 'string') {
              throw new KezarError('INVALID_INPUT', `Field "${k}" must be a string.`, 400);
            }
            nextInput[k] = patch[k];
            fieldsChanged.push(k);
          }
        }

        // If plain-text body is edited without supplying matching body_html, clear stale HTML body
        if ('body_text' in patch && !('body_html' in patch) && 'body_html' in nextInput) {
          delete nextInput.body_html;
          fieldsChanged.push('body_html');
        }

        const to = String(nextInput.to ?? '').trim();
        const subject = String(nextInput.subject ?? '').trim();
        const bodyText = String(nextInput.body_text ?? '');
        if (!to || (!to.includes('@') && !REF_EXACT_REGEX.test(to)) || !subject || !bodyText) {
          throw new KezarError(
            'INVALID_INPUT',
            'email_send requires valid to (email or $ref), non-empty subject, and non-empty body_text.',
            400,
          );
        }

        const emailDiff: EmailOpDiff = {
          kind: 'email',
          to,
          subject,
          body_text: bodyText,
          body_html: typeof nextInput.body_html === 'string' ? nextInput.body_html : undefined,
          reply_to: typeof nextInput.reply_to === 'string' ? nextInput.reply_to : undefined,
        };
        nextDiff = emailDiff;
      } else if (
        targetOp.connector === 'stripe' &&
        (targetOp.tool_name === 'stripe_create_refund' ||
          targetOp.tool_name === 'stripe_update_customer')
      ) {
        const connector = this.connectors.get('stripe');
        if (!connector) {
          throw new KezarError('UNKNOWN_CONNECTOR', 'Stripe connector is not configured.', 400);
        }
        if (targetOp.tool_name === 'stripe_create_refund') {
          if ('amount' in patch) {
            if (typeof patch.amount !== 'number' || !Number.isInteger(patch.amount) || patch.amount <= 0) {
              throw new KezarError('INVALID_INPUT', 'Refund amount must be a positive integer in cents.', 400);
            }
            nextInput.amount = patch.amount;
            fieldsChanged.push('amount');
          }
          if ('reason' in patch) {
            if (patch.reason === null || patch.reason === '') {
              delete nextInput.reason;
            } else if (typeof patch.reason === 'string') {
              nextInput.reason = patch.reason;
            } else {
              throw new KezarError('INVALID_INPUT', 'Field "reason" must be a string.', 400);
            }
            fieldsChanged.push('reason');
          }
        } else {
          if ('fields' in patch) {
            if (!patch.fields || typeof patch.fields !== 'object' || Array.isArray(patch.fields)) {
              throw new KezarError('INVALID_INPUT', 'Field "fields" must be an object.', 400);
            }
            nextInput.fields = {
              ...((nextInput.fields as Record<string, unknown>) ?? {}),
              ...(patch.fields as Record<string, unknown>),
            };
            fieldsChanged.push('fields');
          }
        }
        const reInvoked = await connector.invoke(
          { sessionId, seq: targetOp.seq, priorOps, refPreviewLookup },
          targetOp.tool_name,
          nextInput,
        );
        nextDiff = reInvoked.diff;
        nextVirtualOutput = reInvoked.virtualOutput;
      } else if (targetOp.connector === 'http' && targetOp.tool_name === 'http_call') {
        if ('body' in patch) {
          if (patch.body !== null && (typeof patch.body !== 'object' || Array.isArray(patch.body))) {
            throw new KezarError('INVALID_INPUT', 'HTTP body must be a JSON object or null.', 400);
          }
          nextInput.body = patch.body;
          fieldsChanged.push('body');
        }
        if ('query' in patch) {
          if (patch.query !== undefined && (typeof patch.query !== 'object' || Array.isArray(patch.query))) {
            throw new KezarError('INVALID_INPUT', 'HTTP query must be an object.', 400);
          }
          nextInput.query = patch.query;
          fieldsChanged.push('query');
        }
        if (targetOp.diff_json?.kind === 'http') {
          const updatedHttpDiff: HttpOpDiff = {
            ...targetOp.diff_json,
            request_body:
              nextInput.body && typeof nextInput.body === 'object' && !Array.isArray(nextInput.body)
                ? (nextInput.body as Record<string, unknown>)
                : null,
          };
          nextDiff = updatedHttpDiff;
          nextVirtualOutput = {
            ...(targetOp.virtual_output_json ?? {}),
            request_body: updatedHttpDiff.request_body,
          };
        }
      } else {
        throw new KezarError(
          'EDIT_UNSUPPORTED',
          `Inline editing supports email_send, stripe_create_refund, stripe_update_customer, and http_call; got ${targetOp.connector}.${targetOp.tool_name}.`,
          400,
        );
      }

      const refsConsumed = extractRefs(nextInput);
      for (const ref of refsConsumed) {
        if (!priorProduced.has(ref)) {
          throw new KezarError(
            'UNRESOLVED_REF',
            `Unknown or out-of-order symbolic reference "${ref}" in edited operation.`,
            400,
          );
        }
      }

      const updatedTempOp: StagedOpRecord = {
        ...targetOp,
        input_json: nextInput,
        virtual_output_json: nextVirtualOutput,
        diff_json: nextDiff,
        symbolic_refs_consumed_json: refsConsumed,
      };
      const updatedOps = allOps.map((o) => (o.id === opId ? updatedTempOp : o));
      if (buildExecutionDag(updatedOps).hasCycle) {
        throw new KezarError('DAG_CYCLE', 'Edit introduces a circular $ref dependency.', 400);
      }

      const opPolicy = evaluateOpPolicy(updatedTempOp, priorOps, this.config);
      this.ledger.updateStagedOpContent(opId, {
        input_json: nextInput,
        virtual_output_json: nextVirtualOutput,
        diff_json: nextDiff,
        symbolic_refs_consumed_json: refsConsumed,
        policy_result_json: opPolicy,
      });

      // Clear prior human approvals whenever staged mutations change
      this.ledger.clearApprovals(sessionId);

      const refreshedOps = this.ledger.getStagedOps(sessionId);
      const { verdict } = evaluateSessionPolicy(refreshedOps, this.config);
      const targetStatus = verdict === 'BLOCK' ? 'BLOCKED_BY_POLICY' : 'READY_FOR_REVIEW';
      this.ledger.transitionSessionStatus(
        sessionId,
        ['READY_FOR_REVIEW', 'BLOCKED_BY_POLICY'],
        targetStatus,
        { policy_verdict: verdict },
      );

      this.ledger.appendAuditEvent(
        sessionId,
        'OP_EDITED',
        {
          op_id: opId,
          seq: targetOp.seq,
          fields_changed: fieldsChanged,
          policy_verdict: verdict,
        },
        actor,
      );
      this.emit('op.edited', sessionId, { op_id: opId, seq: targetOp.seq, status: targetStatus });
      return this.getSessionDetail(sessionId);
    });
  }

  async approve(
    sessionId: string,
    actor: ActorIdentity,
    expectedPlanHash?: string,
  ): Promise<SessionDetail> {
    return this.withSessionLock(sessionId, async () => {
      if (actor.type === 'agent' || actor.role === 'viewer') {
        throw new KezarError(
          'INSUFFICIENT_SCOPE',
          'Only human reviewers or admins can approve an Action PR.',
          403,
        );
      }
      const session = this.ledger.getSession(sessionId);
      if (!session) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (session.status !== 'READY_FOR_REVIEW') {
        throw new KezarError(
          'APPROVE_NOT_ALLOWED',
          `Session ${sessionId} is ${session.status}; only READY_FOR_REVIEW sessions can be approved.`,
          409,
        );
      }

      const currentPlanHash = computePlanHash(this.ledger.getStagedOps(sessionId));
      if (expectedPlanHash && expectedPlanHash !== currentPlanHash) {
        throw new KezarError(
          'PLAN_HASH_MISMATCH',
          `Approval-binding mismatch: staged operations changed since review (expected ${expectedPlanHash.slice(0, 19)}, actual ${currentPlanHash.slice(0, 19)}). Refresh and inspect the updated diff before approving.`,
          409,
          { expected_plan_hash: expectedPlanHash, actual_plan_hash: currentPlanHash },
        );
      }

      const approval = this.ledger.recordApproval(sessionId, actor);
      this.ledger.appendAuditEvent(
        sessionId,
        'PR_APPROVED',
        {
          approval_id: approval.id,
          actor_id: actor.id,
          actor_role: approval.actor_role,
          plan_hash: currentPlanHash,
        },
        actor,
      );
      this.emit('session.approved', sessionId, {
        actor_id: actor.id,
        approval_count: this.ledger.getApprovals(sessionId).length,
      });
      return this.getSessionDetail(sessionId);
    });
  }

  async rebase(sessionId: string, actor?: ActorIdentity | null): Promise<SessionDetail> {
    return this.withSessionLock(sessionId, async () => {
      const session = this.ledger.getSession(sessionId);
      if (!session) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (session.status !== 'CONFLICT') {
        throw new KezarError(
          'REBASE_NOT_ALLOWED',
          `Session ${sessionId} is ${session.status}; only CONFLICT sessions can be rebased.`,
          409,
        );
      }

      const allOps = this.ledger.getStagedOps(sessionId);
      const rebasedOps: StagedOpRecord[] = [];
      const freshFingerprints: AppendOccFingerprintInput[] = [];
      const refPreviewLookup: Record<string, unknown> = {};

      for (const op of allOps) {
        const connector = this.connectors.get(op.connector);
        if (!connector) {
          throw new KezarError('UNKNOWN_CONNECTOR', `Connector "${op.connector}" is not configured.`, 400);
        }
        const res = await connector.invoke(
          { sessionId, seq: op.seq, priorOps: rebasedOps, refPreviewLookup },
          op.tool_name,
          op.input_json,
        );
        Object.assign(refPreviewLookup, res.symbolicRefsProduced);
        for (const fp of res.occSnapshots) {
          freshFingerprints.push({
            session_id: sessionId,
            connector: op.connector,
            ...fp,
          });
        }
        const tempOp: StagedOpRecord = {
          ...op,
          virtual_output_json: res.virtualOutput,
          symbolic_refs_produced_json: res.symbolicRefsProduced,
          diff_json: res.diff,
        };
        const opPolicy = evaluateOpPolicy(tempOp, rebasedOps, this.config);
        tempOp.policy_result_json = opPolicy;
        rebasedOps.push(tempOp);
      }

      // Persist refreshed ops, fingerprints, clear conflicts & prior approvals
      for (const op of rebasedOps) {
        this.ledger.updateStagedOpContent(op.id, {
          virtual_output_json: op.virtual_output_json,
          symbolic_refs_produced_json: op.symbolic_refs_produced_json,
          diff_json: op.diff_json,
          policy_result_json: op.policy_result_json,
        });
      }
      this.ledger.replaceOccFingerprints(sessionId, freshFingerprints);
      this.ledger.clearApprovals(sessionId);

      const { verdict } = evaluateSessionPolicy(rebasedOps, this.config);
      const targetStatus = verdict === 'BLOCK' ? 'BLOCKED_BY_POLICY' : 'READY_FOR_REVIEW';
      this.ledger.transitionSessionStatus(sessionId, ['CONFLICT'], targetStatus, {
        policy_verdict: verdict,
        conflicts: [],
      });

      this.ledger.appendAuditEvent(
        sessionId,
        'PR_REBASED',
        {
          op_count: rebasedOps.length,
          fingerprint_count: freshFingerprints.length,
          policy_verdict: verdict,
          status: targetStatus,
        },
        actor,
      );
      this.emit('session.rebased', sessionId, { status: targetStatus, verdict });
      return this.getSessionDetail(sessionId);
    });
  }

  async merge(
    sessionId: string,
    actor?: ActorIdentity | null,
    expectedPlanHash?: string,
  ): Promise<SessionDetail> {
    return this.withSessionLock(sessionId, () =>
      this.mergeUnlocked(sessionId, actor, expectedPlanHash),
    );
  }

  private async mergeUnlocked(
    sessionId: string,
    actor?: ActorIdentity | null,
    expectedPlanHash?: string,
  ): Promise<SessionDetail> {
    const existing = this.ledger.getSession(sessionId);
    if (!existing) {
      throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
    }

    if (actor) {
      if (actor.type === 'agent') {
        throw new KezarError(
          'INSUFFICIENT_SCOPE',
          'Agent keys cannot merge Action PRs; a human reviewer is required.',
          403,
        );
      }
      if (actor.type === 'human' && actor.role === 'viewer') {
        throw new KezarError(
          'INSUFFICIENT_SCOPE',
          'Viewer role cannot merge Action PRs.',
          403,
        );
      }
    }

    const preOps = this.ledger.getStagedOps(sessionId);
    const currentPlanHash = computePlanHash(preOps);
    if (expectedPlanHash && expectedPlanHash !== currentPlanHash) {
      throw new KezarError(
        'PLAN_HASH_MISMATCH',
        `Approval-binding mismatch: staged operations changed since review (expected ${expectedPlanHash.slice(0, 19)}, actual ${currentPlanHash.slice(0, 19)}). Refresh and inspect the updated diff before merging.`,
        409,
        { expected_plan_hash: expectedPlanHash, actual_plan_hash: currentPlanHash },
      );
    }
    const { required_approvals, required_role } = this.getApprovalRequirements(preOps);
    if (this.config.team?.enabled && actor?.type === 'human') {
      if (required_role === 'admin' && actor.role !== 'admin') {
        throw new KezarError(
          'ADMIN_REQUIRED',
          'This Action PR contains R3/R4 or high-value mutations and requires an admin reviewer to merge.',
          403,
        );
      }
      if (required_approvals > 1) {
        const existingApprovals = this.ledger.getApprovals(sessionId);
        const distinctIds = new Set(existingApprovals.map((a) => a.actor_id));
        distinctIds.add(actor.id);
        if (distinctIds.size < required_approvals) {
          throw new KezarError(
            'APPROVALS_REQUIRED',
            `Action PR requires ${required_approvals} distinct human approvals (currently ${distinctIds.size}). Another reviewer must approve first.`,
            409,
          );
        }
      }
    }

    const acquired = this.ledger.transitionSessionStatus(
      sessionId,
      ['READY_FOR_REVIEW', 'AUTO_APPROVED'],
      'COMMITTING',
    );
    if (!acquired) {
      throw new KezarError(
        'MERGE_NOT_ALLOWED',
        `Session ${sessionId} is ${existing.status} and cannot be merged.`,
        409,
      );
    }

    let ordered: StagedOpRecord[];
    try {
      const allOps = this.ledger.getStagedOps(sessionId);
      const mutatingOps = allOps.filter((o) => o.reversibility_tier !== 'R0');

      const { verdict } = evaluateSessionPolicy(allOps, this.config);
      if (verdict === 'BLOCK') {
        this.ledger.transitionSessionStatus(sessionId, ['COMMITTING'], 'BLOCKED_BY_POLICY', {
          policy_verdict: 'BLOCK',
        });
        throw new KezarError(
          'BLOCKED_BY_POLICY',
          `Session ${sessionId} is blocked by policy and cannot be merged.`,
          409,
        );
      }

      const fingerprints = this.ledger.getOccFingerprints(sessionId);
      const conflicts = [];
      for (const connector of this.connectors.values()) {
        const cConflicts = await connector.checkOcc(fingerprints);
        conflicts.push(...cConflicts);
      }
      if (conflicts.length > 0) {
        this.ledger.transitionSessionStatus(sessionId, ['COMMITTING'], 'CONFLICT', { conflicts });
        this.ledger.appendAuditEvent(sessionId, 'OCC_CONFLICT', { conflicts });
        this.emit('session.conflict', sessionId, { conflict_count: conflicts.length });
        return this.getSessionDetail(sessionId);
      }

      ordered = buildExecutionDag(mutatingOps).tieredOrder();
    } catch (err) {
      if (!(err instanceof KezarError && err.code === 'BLOCKED_BY_POLICY')) {
        this.ledger.transitionSessionStatus(sessionId, ['COMMITTING'], existing.status);
      }
      throw err;
    }

    this.ledger.appendAuditEvent(sessionId, 'MERGE_STARTED', { op_count: ordered.length });
    const liveRefs: Record<string, unknown> = {};
    const committedOps: StagedOpRecord[] = [];

    // Group contiguous ready Postgres ops into atomic transactions; run Stripe/Email per op
    const batches: Array<{ connector: ConnectorName; ops: StagedOpRecord[] }> = [];
    for (const op of ordered) {
      const prev = batches[batches.length - 1];
      if (op.connector === 'postgres' && prev && prev.connector === 'postgres') {
        prev.ops.push(op);
      } else {
        batches.push({ connector: op.connector, ops: [op] });
      }
    }

    let failedOp: StagedOpRecord | null = null;
    let failureError: Error | null = null;

    for (const batch of batches) {
      const connector = this.connectors.get(batch.connector);
      if (!connector) {
        failedOp = batch.ops[0];
        failureError = new Error(`Missing connector ${batch.connector}`);
        break;
      }

      try {
        const resolvedMap = new Map<string, Record<string, unknown>>();
        for (const op of batch.ops) {
          if (op.connector === 'postgres') {
            // Pass raw input_json; PostgresConnector binds $ref safely via normalizeSqlRefs + liveRefs
            resolvedMap.set(op.id, op.input_json);
          } else {
            const resolved = substituteRefs(op.input_json, liveRefs);
            if (op.connector === 'email') {
              const postChecks = evaluateResolvedEmailPolicy(
                {
                  to: String(resolved.to ?? ''),
                  subject: String(resolved.subject ?? ''),
                  body_text: String(resolved.body_text ?? ''),
                  body_html:
                    typeof resolved.body_html === 'string' ? resolved.body_html : undefined,
                },
                this.config,
                op.id,
              );
              const blocked = postChecks.find((r) => r.status === 'BLOCK');
              if (blocked) {
                throw new KezarError('BLOCKED_BY_POLICY', blocked.message, 409);
              }
            }
            resolvedMap.set(op.id, resolved);
          }
        }

        const commitRes = await connector.commitBatch(batch.ops, resolvedMap, sessionId, liveRefs);
        for (const item of commitRes.results) {
          Object.assign(liveRefs, item.producedRefs);
          this.ledger.updateStagedOpCommit(item.opId, 'COMMITTED', item.liveOutput);
          const updatedOp = this.ledger.getStagedOp(item.opId)!;
          committedOps.push(updatedOp);
          this.ledger.appendAuditEvent(sessionId, 'OP_COMMITTED', {
            op_id: item.opId,
            connector: updatedOp.connector,
            tier: updatedOp.reversibility_tier,
          });
        }
      } catch (err) {
        failedOp = batch.ops[0];
        failureError = err as Error;
        for (const op of batch.ops) {
          const current = this.ledger.getStagedOp(op.id);
          if (current && current.commit_status !== 'COMMITTED') {
            this.ledger.updateStagedOpCommit(op.id, 'FAILED', {
              error: this.scrub((err as Error).message),
            });
          }
        }
        break;
      }
    }

    if (failureError) {
      // Find last committed R3/R4 boundary: never compensate pre-R3 writes after money/email already moved
      let lastIrrevIdx = -1;
      for (let i = committedOps.length - 1; i >= 0; i--) {
        const tier = committedOps[i].reversibility_tier;
        if (tier === 'R3' || tier === 'R4') {
          lastIrrevIdx = i;
          break;
        }
      }

      let compensationFailed = false;
      for (let i = committedOps.length - 1; i > lastIrrevIdx; i--) {
        const opToUndo = committedOps[i];
        const connector = this.connectors.get(opToUndo.connector);
        if (!connector) {
          compensationFailed = true;
          continue;
        }
        try {
          await connector.compensate(opToUndo, sessionId);
          const compAt = new Date().toISOString();
          this.ledger.updateStagedOpCommit(opToUndo.id, 'COMPENSATED', undefined, compAt);
          this.ledger.appendAuditEvent(sessionId, 'SAGA_COMPENSATED', {
            op_id: opToUndo.id,
            seq: opToUndo.seq,
            connector: opToUndo.connector,
          });
        } catch (compErr) {
          compensationFailed = true;
          this.ledger.appendAuditEvent(sessionId, 'PR_PARTIAL_FAILURE', {
            op_id: opToUndo.id,
            compensation_error: this.scrub((compErr as Error).message),
          });
        }
      }

      const finalStatus =
        lastIrrevIdx === -1 && !compensationFailed ? 'ROLLED_BACK' : 'PARTIAL_FAILURE';
      this.ledger.transitionSessionStatus(sessionId, ['COMMITTING'], finalStatus);
      if (finalStatus === 'ROLLED_BACK') {
        this.ledger.appendAuditEvent(sessionId, 'PR_ROLLED_BACK', {
          failed_op_id: failedOp?.id,
          error: this.scrub(failureError.message),
        });
        this.emit('session.rolled_back', sessionId, { error: this.scrub(failureError.message) });
      } else {
        this.ledger.appendAuditEvent(sessionId, 'PR_PARTIAL_FAILURE', {
          failed_op_id: failedOp?.id,
          error: this.scrub(failureError.message),
          irreversible_boundary_seq:
            lastIrrevIdx >= 0 ? committedOps[lastIrrevIdx].seq : null,
        });
        this.emit('session.partial_failure', sessionId, { error: this.scrub(failureError.message) });
      }
      return this.getSessionDetail(sessionId);
    }

    const mergedAt = new Date().toISOString();
    this.ledger.transitionSessionStatus(sessionId, ['COMMITTING'], 'MERGED', {
      merged_at: mergedAt,
      resolved_by: actor ?? null,
    });
    this.ledger.appendAuditEvent(
      sessionId,
      'PR_MERGED',
      {
        committed_ops: committedOps.length,
        plan_hash: currentPlanHash,
      },
      actor,
    );
    this.emit('session.merged', sessionId, { merged_at: mergedAt });
    return this.getSessionDetail(sessionId);
  }

  async reject(sessionId: string, actor?: ActorIdentity | null): Promise<SessionDetail> {
    return this.withSessionLock(sessionId, async () => {
      const existing = this.ledger.getSession(sessionId);
      if (!existing) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${sessionId} not found`, 404);
      }
      if (actor?.type === 'agent' && existing.status !== 'OPEN') {
        throw new KezarError(
          'INSUFFICIENT_SCOPE',
          'Agent keys can only discard OPEN sessions; a human reviewer must reject submitted PRs.',
          403,
        );
      }
      if (actor?.type === 'human' && actor.role === 'viewer') {
        throw new KezarError(
          'INSUFFICIENT_SCOPE',
          'Viewer role cannot reject Action PRs.',
          403,
        );
      }
      const ok = this.ledger.transitionSessionStatus(
        sessionId,
        ['OPEN', 'READY_FOR_REVIEW', 'CONFLICT', 'BLOCKED_BY_POLICY'],
        'REJECTED',
        { resolved_by: actor ?? null },
      );
      if (!ok) {
        throw new KezarError(
          'REJECT_NOT_ALLOWED',
          `Session ${sessionId} is ${existing.status} and cannot be rejected.`,
          409,
        );
      }
      this.ledger.appendAuditEvent(sessionId, 'PR_REJECTED', {}, actor);
      this.emit('session.rejected', sessionId, {});
      return this.getSessionDetail(sessionId);
    });
  }
}
