import { ulid } from 'ulid';
import type {
  AppendOccFingerprintInput,
  AppendStagedOpInput,
  ListSessionsOptions,
  SessionTransitionExtras,
} from './ledger.js';
import {
  KezarError,
  type ActorIdentity,
  type ApprovalRecord,
  type AuditEventRecord,
  type AuditEventType,
  type CommitStatus,
  type ConflictDetail,
  type ConnectorName,
  type DeliveredEmailRecord,
  type OccFingerprintRecord,
  type OpDiff,
  type PolicyRuleResult,
  type PolicyStatus,
  type ReversibilityTier,
  type ReviewerRole,
  type SessionRecord,
  type SessionStatus,
  type SessionSummary,
  type StagedOpRecord,
  type KezarEvent,
} from './types.js';

export interface PostgresLedgerExecutor {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  exec(sql: string): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Shared Postgres-backed Ledger adapter for multi-user / multi-replica team deployments.
 * Compatible with node-postgres (Pool/NodePgExecutor) and PGlite for zero-Docker testing.
 */
export class PostgresLedger {
  private readonly db: PostgresLedgerExecutor;

  constructor(executor: PostgresLedgerExecutor) {
    this.db = executor;
  }

  async init(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS kezar_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT,
        status TEXT NOT NULL,
        policy_verdict TEXT,
        conflicts_json JSONB,
        created_by_json JSONB,
        resolved_by_json JSONB,
        op_count INTEGER NOT NULL DEFAULT 0,
        pg_rows_affected INTEGER NOT NULL DEFAULT 0,
        stripe_net_delta_cents INTEGER NOT NULL DEFAULT 0,
        email_count INTEGER NOT NULL DEFAULT 0,
        http_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        merged_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS kezar_staged_ops (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES kezar_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        connector TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        reversibility_tier TEXT NOT NULL,
        input_json JSONB NOT NULL,
        virtual_output_json JSONB,
        symbolic_refs_produced_json JSONB NOT NULL,
        symbolic_refs_consumed_json JSONB NOT NULL,
        diff_json JSONB,
        policy_result_json JSONB NOT NULL,
        commit_status TEXT NOT NULL,
        live_output_json JSONB,
        compensated_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL,
        UNIQUE(session_id, seq)
      );

      CREATE TABLE IF NOT EXISTS kezar_occ_fingerprints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES kezar_sessions(id) ON DELETE CASCADE,
        connector TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        fingerprint_hash TEXT NOT NULL,
        snapshot_json JSONB NOT NULL,
        captured_at TIMESTAMPTZ NOT NULL,
        UNIQUE(session_id, connector, resource_type, resource_key)
      );

      CREATE TABLE IF NOT EXISTS kezar_approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES kezar_sessions(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        UNIQUE(session_id, actor_id)
      );

      CREATE TABLE IF NOT EXISTS kezar_audit_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES kezar_sessions(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        payload_json JSONB NOT NULL,
        actor_json JSONB,
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kezar_delivered_emails (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES kezar_sessions(id) ON DELETE CASCADE,
        op_id TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        subject TEXT NOT NULL,
        body_text TEXT NOT NULL,
        body_html TEXT,
        delivered_at TIMESTAMPTZ NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sg_sessions_status_updated
        ON kezar_sessions(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sg_ops_session_seq
        ON kezar_staged_ops(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_sg_audit_session
        ON kezar_audit_events(session_id, created_at);
    `);
  }

  async createSession(
    title = 'Untitled Action PR',
    createdBy?: ActorIdentity | null,
  ): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const id = `sess_${ulid()}`;
    await this.db.query(
      `INSERT INTO kezar_sessions (id, title, status, created_by_json, created_at, updated_at)
       VALUES ($1, $2, 'OPEN', $3::jsonb, $4, $5)`,
      [id, title, createdBy ? JSON.stringify(createdBy) : null, now, now],
    );
    return (await this.getSession(id))!;
  }

  async getSession(id: string): Promise<SessionRecord | null> {
    const res = await this.db.query(
      `SELECT id, title, summary, status, policy_verdict, created_by_json, resolved_by_json,
              created_at, updated_at, merged_at
       FROM kezar_sessions WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async listSessions(opts: ListSessionsOptions = {}): Promise<SessionSummary[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (opts.status) {
      where.push(`status = $${idx++}`);
      params.push(opts.status);
    }
    if (opts.q && opts.q.trim()) {
      where.push(`(title ILIKE $${idx} OR COALESCE(summary, '') ILIKE $${idx} OR id ILIKE $${idx})`);
      params.push(`%${opts.q.trim()}%`);
      idx++;
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    let limitSql = '';
    if (typeof opts.limit === 'number' && opts.limit > 0) {
      limitSql = ` LIMIT $${idx++}`;
      params.push(opts.limit);
      if (typeof opts.offset === 'number' && opts.offset > 0) {
        limitSql += ` OFFSET $${idx++}`;
        params.push(opts.offset);
      }
    }
    const res = await this.db.query(
      `SELECT id, title, summary, status, policy_verdict, conflicts_json, created_by_json, resolved_by_json,
              op_count, pg_rows_affected, stripe_net_delta_cents, email_count, http_count,
              created_at, updated_at, merged_at
       FROM kezar_sessions ${whereSql} ORDER BY updated_at DESC, id DESC${limitSql}`,
      params,
    );
    return res.rows.map((row) => {
      const conflicts = (row.conflicts_json as ConflictDetail[] | null) ?? [];
      return {
        ...this.mapSession(row),
        op_count: Number(row.op_count ?? 0),
        pg_rows_affected: Number(row.pg_rows_affected ?? 0),
        stripe_net_delta_cents: Number(row.stripe_net_delta_cents ?? 0),
        email_count: Number(row.email_count ?? 0),
        http_count: Number(row.http_count ?? 0),
        conflict_count: Array.isArray(conflicts) ? conflicts.length : 0,
      };
    });
  }

  async transitionSessionStatus(
    id: string,
    allowedFrom: SessionStatus[],
    to: SessionStatus,
    extra: SessionTransitionExtras = {},
  ): Promise<boolean> {
    if (allowedFrom.length === 0) return false;
    const now = new Date().toISOString();
    const sets: string[] = ['status = $1', 'updated_at = $2'];
    const params: unknown[] = [to, now];
    let idx = 3;

    if (extra.title !== undefined) {
      sets.push(`title = $${idx++}`);
      params.push(extra.title);
    }
    if (extra.summary !== undefined) {
      sets.push(`summary = $${idx++}`);
      params.push(extra.summary);
    }
    if (extra.policy_verdict !== undefined) {
      sets.push(`policy_verdict = $${idx++}`);
      params.push(extra.policy_verdict);
    }
    if (extra.merged_at !== undefined) {
      sets.push(`merged_at = $${idx++}`);
      params.push(extra.merged_at);
    }
    if (extra.conflicts !== undefined) {
      sets.push(`conflicts_json = $${idx++}::jsonb`);
      params.push(JSON.stringify(extra.conflicts));
    }
    if (extra.resolved_by !== undefined) {
      sets.push(`resolved_by_json = $${idx++}::jsonb`);
      params.push(extra.resolved_by ? JSON.stringify(extra.resolved_by) : null);
    }

    const idIdx = idx++;
    params.push(id);
    const fromPlaceholders = allowedFrom.map(() => `$${idx++}`).join(', ');
    params.push(...allowedFrom);

    const res = await this.db.query(
      `UPDATE kezar_sessions SET ${sets.join(', ')} WHERE id = $${idIdx} AND status IN (${fromPlaceholders})`,
      params,
    );
    return res.rowCount === 1;
  }

  async appendStagedOp(input: AppendStagedOpInput): Promise<StagedOpRecord> {
    const sess = await this.getSession(input.session_id);
    if (!sess) {
      throw new KezarError('SESSION_NOT_FOUND', `Session ${input.session_id} not found`, 404);
    }
    if (sess.status !== 'OPEN') {
      throw new KezarError(
        'SESSION_NOT_OPEN',
        `Session ${input.session_id} is ${sess.status}; cannot append staged operations.`,
        409,
      );
    }
    const now = new Date().toISOString();
    const id = `op_${ulid()}`;
    await this.db.query(
      `INSERT INTO kezar_staged_ops (
        id, session_id, seq, connector, tool_name, reversibility_tier,
        input_json, virtual_output_json, symbolic_refs_produced_json,
        symbolic_refs_consumed_json, diff_json, policy_result_json,
        commit_status, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,'PENDING',$13)`,
      [
        id,
        input.session_id,
        input.seq,
        input.connector,
        input.tool_name,
        input.reversibility_tier,
        JSON.stringify(input.input_json),
        input.virtual_output_json ? JSON.stringify(input.virtual_output_json) : null,
        JSON.stringify(input.symbolic_refs_produced_json),
        JSON.stringify(input.symbolic_refs_consumed_json),
        input.diff_json ? JSON.stringify(input.diff_json) : null,
        JSON.stringify(input.policy_result_json),
        now,
      ],
    );
    await this.recomputeCounters(input.session_id, now);
    const rows = await this.getStagedOps(input.session_id);
    return rows.find((r) => r.id === id)!;
  }

  private async recomputeCounters(sessionId: string, now: string): Promise<void> {
    const ops = await this.getStagedOps(sessionId);
    let pgRows = 0;
    let stripeDelta = 0;
    let emailCount = 0;
    let httpCount = 0;
    for (const op of ops) {
      if (!op.diff_json) continue;
      if (op.diff_json.kind === 'postgres') pgRows += op.diff_json.rows.length;
      else if (op.diff_json.kind === 'stripe') stripeDelta += op.diff_json.amount_delta_cents;
      else if (op.diff_json.kind === 'email') emailCount += 1;
      else if (op.diff_json.kind === 'http') httpCount += 1;
    }
    await this.db.query(
      `UPDATE kezar_sessions
       SET op_count = $1, pg_rows_affected = $2, stripe_net_delta_cents = $3,
           email_count = $4, http_count = $5, updated_at = $6
       WHERE id = $7`,
      [ops.length, pgRows, stripeDelta, emailCount, httpCount, now, sessionId],
    );
  }

  async getStagedOps(sessionId: string): Promise<StagedOpRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM kezar_staged_ops WHERE session_id = $1 ORDER BY seq ASC`,
      [sessionId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      session_id: String(r.session_id),
      seq: Number(r.seq),
      connector: r.connector as ConnectorName,
      tool_name: String(r.tool_name),
      reversibility_tier: r.reversibility_tier as ReversibilityTier,
      input_json: r.input_json as Record<string, unknown>,
      virtual_output_json: (r.virtual_output_json as Record<string, unknown> | null) ?? null,
      symbolic_refs_produced_json: r.symbolic_refs_produced_json as Record<string, string>,
      symbolic_refs_consumed_json: r.symbolic_refs_consumed_json as string[],
      diff_json: (r.diff_json as OpDiff | null) ?? null,
      policy_result_json: r.policy_result_json as PolicyRuleResult[],
      commit_status: r.commit_status as CommitStatus,
      live_output_json: (r.live_output_json as Record<string, unknown> | null) ?? null,
      compensated_at: r.compensated_at ? new Date(String(r.compensated_at)).toISOString() : null,
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async recordOccFingerprint(input: AppendOccFingerprintInput): Promise<void> {
    const now = new Date().toISOString();
    const id = `occ_${ulid()}`;
    await this.db.query(
      `INSERT INTO kezar_occ_fingerprints (
        id, session_id, connector, resource_type, resource_key,
        fingerprint_hash, snapshot_json, captured_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
      ON CONFLICT (session_id, connector, resource_type, resource_key) DO NOTHING`,
      [
        id,
        input.session_id,
        input.connector,
        input.resource_type,
        input.resource_key,
        input.fingerprint_hash,
        JSON.stringify(input.snapshot_json),
        now,
      ],
    );
  }

  async getOccFingerprints(sessionId: string): Promise<OccFingerprintRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM kezar_occ_fingerprints WHERE session_id = $1 ORDER BY captured_at ASC, id ASC`,
      [sessionId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      session_id: String(r.session_id),
      connector: r.connector as ConnectorName,
      resource_type: r.resource_type as OccFingerprintRecord['resource_type'],
      resource_key: String(r.resource_key),
      fingerprint_hash: String(r.fingerprint_hash),
      snapshot_json: r.snapshot_json as Record<string, unknown>,
      captured_at: new Date(String(r.captured_at)).toISOString(),
    }));
  }

  async recordApproval(sessionId: string, actor: ActorIdentity): Promise<ApprovalRecord> {
    const now = new Date().toISOString();
    const id = `apr_${ulid()}`;
    const role: ReviewerRole = actor.role ?? 'reviewer';
    await this.db.query(
      `INSERT INTO kezar_approvals (id, session_id, actor_id, actor_label, actor_role, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (session_id, actor_id) DO NOTHING`,
      [id, sessionId, actor.id, actor.label, role, now],
    );
    const rows = await this.getApprovals(sessionId);
    return rows.find((a) => a.actor_id === actor.id)!;
  }

  async getApprovals(sessionId: string): Promise<ApprovalRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM kezar_approvals WHERE session_id = $1 ORDER BY created_at ASC, id ASC`,
      [sessionId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      session_id: String(r.session_id),
      actor_id: String(r.actor_id),
      actor_label: String(r.actor_label),
      actor_role: r.actor_role as ReviewerRole,
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async appendAuditEvent(
    sessionId: string,
    eventType: AuditEventType,
    payload: Record<string, unknown>,
    actor?: ActorIdentity | null,
  ): Promise<AuditEventRecord> {
    const now = new Date().toISOString();
    const id = `evt_${ulid()}`;
    await this.db.query(
      `INSERT INTO kezar_audit_events (id, session_id, event_type, payload_json, actor_json, created_at)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6)`,
      [id, sessionId, eventType, JSON.stringify(payload), actor ? JSON.stringify(actor) : null, now],
    );
    return {
      id,
      session_id: sessionId,
      event_type: eventType,
      payload_json: payload,
      actor: actor ?? null,
      created_at: now,
    };
  }

  async getAuditEvents(sessionId: string): Promise<AuditEventRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM kezar_audit_events WHERE session_id = $1 ORDER BY created_at ASC, id ASC`,
      [sessionId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      session_id: String(r.session_id),
      event_type: r.event_type as AuditEventType,
      payload_json: r.payload_json as Record<string, unknown>,
      actor: (r.actor_json as ActorIdentity | null) ?? null,
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async insertDeliveredEmail(input: {
    session_id: string;
    op_id: string;
    to_addr: string;
    subject: string;
    body_text: string;
    body_html?: string;
  }): Promise<DeliveredEmailRecord> {
    const now = new Date().toISOString();
    const id = `eml_${ulid()}`;
    await this.db.query(
      `INSERT INTO kezar_delivered_emails (id, session_id, op_id, to_addr, subject, body_text, body_html, delivered_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, input.session_id, input.op_id, input.to_addr, input.subject, input.body_text, input.body_html ?? null, now],
    );
    return {
      id,
      session_id: input.session_id,
      op_id: input.op_id,
      to_addr: input.to_addr,
      subject: input.subject,
      body_text: input.body_text,
      body_html: input.body_html ?? null,
      delivered_at: now,
    };
  }

  /** Publish a Kezar lifecycle event via Postgres NOTIFY for multi-replica SSE fan-out. */
  async publishEvent(evt: KezarEvent, channel = 'kezar_events'): Promise<void> {
    await this.db.query(`SELECT pg_notify($1, $2)`, [channel, JSON.stringify(evt)]);
  }

  async close(): Promise<void> {
    await this.db.close?.();
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      title: String(row.title),
      summary: (row.summary as string | null) ?? null,
      status: row.status as SessionStatus,
      policy_verdict: (row.policy_verdict as PolicyStatus | null) ?? null,
      created_by: (row.created_by_json as ActorIdentity | null) ?? null,
      resolved_by: (row.resolved_by_json as ActorIdentity | null) ?? null,
      created_at: new Date(String(row.created_at)).toISOString(),
      updated_at: new Date(String(row.updated_at)).toISOString(),
      merged_at: row.merged_at ? new Date(String(row.merged_at)).toISOString() : null,
    };
  }
}
