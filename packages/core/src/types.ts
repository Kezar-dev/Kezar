export type SessionStatus =
  | 'OPEN'
  | 'READY_FOR_REVIEW'
  | 'AUTO_APPROVED'
  | 'COMMITTING'
  | 'MERGED'
  | 'CONFLICT'
  | 'BLOCKED_BY_POLICY'
  | 'ROLLED_BACK'
  | 'PARTIAL_FAILURE'
  | 'REJECTED';

export type ReversibilityTier = 'R0' | 'R1' | 'R2' | 'R3' | 'R4';

export type PolicyStatus = 'PASS' | 'REQUIRE_APPROVAL' | 'BLOCK';

export type CommitStatus = 'PENDING' | 'COMMITTED' | 'FAILED' | 'COMPENSATED' | 'SKIPPED';

export type ConnectorName = 'postgres' | 'stripe' | 'email' | 'http' | 'mcp_upstream';

export type ActorType = 'agent' | 'human' | 'system';

export type ReviewerRole = 'viewer' | 'reviewer' | 'admin';

export interface ActorIdentity {
  type: ActorType;
  id: string;
  label: string;
  role?: ReviewerRole;
}

export interface ApprovalRecord {
  id: string;
  session_id: string;
  actor_id: string;
  actor_label: string;
  actor_role: ReviewerRole;
  created_at: string;
}

export interface SessionRecord {
  id: string;
  title: string;
  summary: string | null;
  status: SessionStatus;
  policy_verdict: PolicyStatus | null;
  created_by?: ActorIdentity | null;
  resolved_by?: ActorIdentity | null;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
}

export interface PostgresRowDiff {
  pk: Record<string, unknown>;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changed_columns: string[];
  is_staged_insert_row?: boolean;
}

export interface PostgresOpDiff {
  kind: 'postgres';
  table: string;
  operation: 'insert' | 'update' | 'delete';
  rows: PostgresRowDiff[];
  depends_on_irreversible?: boolean;
}

export interface StripeOpDiff {
  kind: 'stripe';
  action: 'refund' | 'update_customer' | 'update_subscription' | 'cancel_subscription';
  resource_id: string;
  amount_delta_cents: number;
  currency?: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
}

export interface EmailOpDiff {
  kind: 'email';
  to: string;
  subject: string;
  body_text: string;
  body_html?: string;
  reply_to?: string;
}

export interface HttpOpDiff {
  kind: 'http';
  endpoint: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  before: Record<string, unknown> | null;
  request_body: Record<string, unknown> | null;
  headers_redacted: Record<string, string>;
}

export interface McpUpstreamOpDiff {
  kind: 'mcp_upstream';
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export type OpDiff = PostgresOpDiff | StripeOpDiff | EmailOpDiff | HttpOpDiff | McpUpstreamOpDiff;

export interface PolicyRuleResult {
  rule_id: string;
  connector: ConnectorName | 'security';
  status: PolicyStatus;
  message: string;
  op_id?: string;
}

export interface StagedOpRecord {
  id: string;
  session_id: string;
  seq: number;
  connector: ConnectorName;
  tool_name: string;
  reversibility_tier: ReversibilityTier;
  input_json: Record<string, unknown>;
  virtual_output_json: Record<string, unknown> | null;
  symbolic_refs_produced_json: Record<string, string>;
  symbolic_refs_consumed_json: string[];
  diff_json: OpDiff | null;
  policy_result_json: PolicyRuleResult[];
  commit_status: CommitStatus;
  live_output_json: Record<string, unknown> | null;
  compensated_at: string | null;
  created_at: string;
}

export interface OccFingerprintRecord {
  id: string;
  session_id: string;
  connector: ConnectorName;
  resource_type:
    | 'pg_row'
    | 'stripe_charge'
    | 'stripe_customer'
    | 'stripe_subscription'
    | 'http_resource';
  resource_key: string;
  fingerprint_hash: string;
  snapshot_json: Record<string, unknown>;
  captured_at: string;
}

export type AuditEventType =
  | 'SESSION_CREATED'
  | 'OP_STAGED'
  | 'OP_EDITED'
  | 'POLICY_EVALUATED'
  | 'PR_SUBMITTED'
  | 'PR_APPROVED'
  | 'PR_REBASED'
  | 'OCC_CONFLICT'
  | 'MERGE_STARTED'
  | 'OP_COMMITTED'
  | 'SAGA_COMPENSATED'
  | 'PR_MERGED'
  | 'PR_ROLLED_BACK'
  | 'PR_PARTIAL_FAILURE'
  | 'PR_REJECTED';

export interface AuditEventRecord {
  id: string;
  session_id: string;
  event_type: AuditEventType;
  payload_json: Record<string, unknown>;
  actor?: ActorIdentity | null;
  created_at: string;
}

export interface DeliveredEmailRecord {
  id: string;
  session_id: string;
  op_id: string;
  to_addr: string;
  subject: string;
  body_text: string;
  body_html: string | null;
  delivered_at: string;
}

export interface ConflictDetail {
  connector: ConnectorName;
  resource_type: string;
  resource_key: string;
  expected: Record<string, unknown>;
  actual: Record<string, unknown> | null;
  reason: string;
}

export interface DagEdge {
  from_seq: number;
  to_seq: number;
  ref: string;
}

export interface SessionSummary extends SessionRecord {
  op_count: number;
  pg_rows_affected: number;
  stripe_net_delta_cents: number;
  email_count: number;
  http_count: number;
  conflict_count: number;
}

export interface OccCheckResult {
  session_id: string;
  checked_at: string;
  fingerprint_count: number;
  conflicts: ConflictDetail[];
}

export interface ConfigSummary {
  mode: 'review_required' | 'auto_merge_safe';
  notifications_enabled: boolean;
  team?: {
    enabled: boolean;
    min_approvals: number;
    require_admin_for_r3_r4: boolean;
  };
  connectors: {
    postgres: {
      enabled: boolean;
      forbid_delete: boolean;
      max_rows_affected: number;
      auto_merge_max_rows: number;
    };
    stripe: {
      enabled: boolean;
      max_total_refund_cents: number;
      auto_merge_max_refund_cents: number;
      forbid_immediate_cancel: boolean;
      refund_policy?: {
        max_refunds_per_customer: number;
        require_matching_charge: boolean;
        require_duplicate_proof_for_duplicate_claims: boolean;
        allow_auto_merge_verified_refunds?: boolean;
      };
    };
    email: {
      enabled: boolean;
      mode: 'sink' | 'resend' | 'smtp';
      require_approval: boolean;
      auto_merge_with_verified_merit?: boolean;
      allowed_domains: string[];
    };
    http: {
      enabled: boolean;
      max_calls_per_session: number;
      endpoints: Array<{
        name: string;
        method: string;
        reversibility_tier: ReversibilityTier;
        description: string;
      }>;
    };
  };
}

export interface SessionDetail {
  session: SessionRecord;
  plan_hash: string;
  ops: StagedOpRecord[];
  dag_edges: DagEdge[];
  policy_results: PolicyRuleResult[];
  occ_fingerprints: OccFingerprintRecord[];
  conflicts: ConflictDetail[];
  audit_events: AuditEventRecord[];
  delivered_emails: DeliveredEmailRecord[];
  approvals: ApprovalRecord[];
  required_approvals: number;
  required_role: ReviewerRole;
}

export interface HttpEndpointConfig {
  name: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  reversibility_tier: ReversibilityTier;
  headers: Record<string, string>;
  read_before_url?: string;
  occ_fields: string[];
  produce_ref_field?: string;
  compensate_url?: string;
  compensate_method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  require_approval: boolean;
}

export interface HttpConnectorConfig {
  enabled: boolean;
  allow_loopback: boolean;
  max_calls_per_session: number;
  endpoints: HttpEndpointConfig[];
}

export interface McpUpstreamToolConfig {
  name: string;
  reversibility_tier: ReversibilityTier;
  require_approval: boolean;
  description?: string;
}

export interface McpUpstreamServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  tools: McpUpstreamToolConfig[];
}

export interface McpUpstreamConnectorConfig {
  enabled: boolean;
  max_calls_per_session: number;
  servers: McpUpstreamServerConfig[];
}

export interface NotificationsConfig {
  webhook_url: string | null;
  events: AuditEventType[];
  slack_signing_secret?: string | null;
  interactive_actions?: boolean;
}

export interface AgentKeyConfig {
  id: string;
  label: string;
  token: string;
}

export interface ReviewerAccountConfig {
  id: string;
  email: string;
  name: string;
  role: ReviewerRole;
  token: string;
  slack_user_id?: string;
}

export interface ApprovalPolicyConfig {
  min_approvals: number;
  require_admin_for_r3_r4: boolean;
  admin_refund_threshold_cents?: number;
}

export interface TeamConfig {
  enabled: boolean;
  allow_non_loopback: boolean;
  agents: AgentKeyConfig[];
  reviewers: ReviewerAccountConfig[];
  approvals: ApprovalPolicyConfig;
}

export interface KezarConfig {
  version: number;
  mode: 'review_required' | 'auto_merge_safe';
  connectors: {
    postgres: {
      enabled: boolean;
      forbid_ddl: boolean;
      require_where_clause: boolean;
      forbid_delete: boolean;
      max_rows_affected: number;
      auto_merge_max_rows: number;
    };
    stripe: {
      enabled: boolean;
      max_total_refund_cents: number;
      auto_merge_max_refund_cents: number;
      forbid_immediate_cancel: boolean;
      refund_policy?: {
        max_refunds_per_customer: number;
        require_matching_charge: boolean;
        require_duplicate_proof_for_duplicate_claims: boolean;
        allow_auto_merge_verified_refunds?: boolean;
      };
    };
    email: {
      enabled: boolean;
      mode: 'sink' | 'resend' | 'smtp';
      require_approval: boolean;
      auto_merge_with_verified_merit?: boolean;
      allowed_domains: string[];
      block_patterns: string[];
    };
    http: HttpConnectorConfig;
    mcp_upstream?: McpUpstreamConnectorConfig;
  };
  notifications: NotificationsConfig;
  team?: TeamConfig;
  security: {
    unknown_write_tool: 'block';
    bind_host: string;
    daemon_port: number;
    ui_port: number;
  };
}

export interface ToolDescriptor {
  name: string;
  connector: ConnectorName;
  description: string;
  reversibility_tier: ReversibilityTier;
}

export interface OccSnapshotInput {
  resource_type: OccFingerprintRecord['resource_type'];
  resource_key: string;
  fingerprint_hash: string;
  snapshot_json: Record<string, unknown>;
}

export interface ConnectorInvokeContext {
  sessionId: string;
  seq: number;
  priorOps: StagedOpRecord[];
  refPreviewLookup: Record<string, unknown>;
}

export interface ConnectorInvokeResult {
  reversibilityTier: ReversibilityTier;
  virtualOutput: Record<string, unknown>;
  symbolicRefsProduced: Record<string, string>;
  symbolicRefsConsumed?: string[];
  diff: OpDiff | null;
  occSnapshots: OccSnapshotInput[];
  /** For R0 reads that do not stage a mutation row in staged_ops unless desired; we still log R0 or stage all ops cleanly. */
  isReadOnly: boolean;
}

export interface ConnectorCommitBatchResult {
  results: Array<{
    opId: string;
    liveOutput: Record<string, unknown>;
    producedRefs: Record<string, unknown>;
  }>;
}

export interface Connector {
  readonly name: ConnectorName;
  init?(): Promise<void>;
  close?(): Promise<void>;
  listTools(): ToolDescriptor[];
  invoke(
    ctx: ConnectorInvokeContext,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ConnectorInvokeResult>;
  checkOcc(fingerprints: OccFingerprintRecord[]): Promise<ConflictDetail[]>;
  commitBatch(
    ops: StagedOpRecord[],
    resolvedInputsByOpId: Map<string, Record<string, unknown>>,
    sessionId: string,
    liveRefs?: Record<string, unknown>,
  ): Promise<ConnectorCommitBatchResult>;
  compensate(op: StagedOpRecord, sessionId: string): Promise<void>;
}

export class KezarError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'KezarError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export type KezarEventType =
  | 'session.created'
  | 'op.staged'
  | 'op.edited'
  | 'session.submitted'
  | 'session.approved'
  | 'session.rebased'
  | 'session.merged'
  | 'session.conflict'
  | 'session.rolled_back'
  | 'session.partial_failure'
  | 'session.rejected';

export interface KezarEvent {
  type: KezarEventType;
  session_id: string;
  timestamp: string;
  payload?: Record<string, unknown>;
}

export interface InboundTriggerInput {
  source: 'email' | 'slack' | 'webhook' | 'manual';
  from?: string;
  subject?: string;
  body: string;
  channel?: string;
  ticket_id?: string;
}

export interface RefundEligibilityCheck {
  check: string;
  passed: boolean;
  detail: string;
}

export interface RefundEligibilityAssessment {
  decision: 'APPROVE' | 'DENY' | 'NEEDS_REVIEW';
  reason: string;
  checks: RefundEligibilityCheck[];
}

export interface GovernanceStats {
  total_sessions: number;
  ready_for_review_count: number;
  merged_count: number;
  auto_merged_count: number;
  human_merged_count: number;
  blocked_count: number;
  rejected_count: number;
  conflict_count: number;
  approved_refund_cents: number;
  blocked_or_denied_refund_cents: number;
}

export interface ComplianceAuditSessionEntry {
  session_id: string;
  title: string;
  status: SessionStatus;
  policy_verdict: PolicyStatus | null;
  plan_hash: string;
  created_at: string;
  merged_at: string | null;
  created_by: ActorIdentity | null;
  resolved_by: ActorIdentity | null;
  approvals: ApprovalRecord[];
  eligibility_decision: RefundEligibilityAssessment['decision'] | null;
  eligibility_reason: string | null;
  financial_impact_cents: number;
  pg_rows_affected: number;
  email_count: number;
  http_count: number;
  conflict_count: number;
  occ_fingerprint_count: number;
  operations: Array<{
    seq: number;
    connector: ConnectorName;
    tool_name: string;
    tier: ReversibilityTier;
    commit_status: CommitStatus;
    input_json: Record<string, unknown>;
  }>;
  audit_events: AuditEventRecord[];
}

export interface ComplianceAuditBundle {
  schema_version: 'kezar.audit.v1';
  generated_at: string;
  bundle_sha256: string;
  filters: {
    status: SessionStatus | null;
    since: string | null;
    until: string | null;
  };
  summary: GovernanceStats;
  sessions: ComplianceAuditSessionEntry[];
}

export interface AutopilotRunResult {
  session_id: string;
  review_url: string;
  status: SessionStatus;
  provider: 'gemini' | 'anthropic' | 'openai' | 'local_rules';
  steps_executed: number;
  summary: string;
  eligibility?: RefundEligibilityAssessment;
}
