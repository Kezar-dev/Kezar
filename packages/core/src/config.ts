import { readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  AgentKeyConfig,
  ApprovalPolicyConfig,
  AuditEventType,
  HttpConnectorConfig,
  HttpEndpointConfig,
  McpUpstreamConnectorConfig,
  McpUpstreamServerConfig,
  McpUpstreamToolConfig,
  NotificationsConfig,
  ReversibilityTier,
  ReviewerAccountConfig,
  ReviewerRole,
  KezarConfig,
  TeamConfig,
} from './types.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function resolveEnvTemplate(
  input: string,
  env: Record<string, string | undefined> = process.env,
): { value: string; secrets: string[] } {
  const secrets: string[] = [];
  const value = input.replace(/\$\{([A-Z0-9_]+)\}/gi, (_full, name: string) => {
    const resolved = env[name] ?? '';
    if (resolved.length >= 6) {
      secrets.push(resolved);
    }
    return resolved;
  });
  return { value, secrets };
}

function assertBoolean(obj: Record<string, unknown>, key: string, ctx: string): boolean {
  if (typeof obj[key] !== 'boolean') {
    throw new ConfigError(`${ctx}.${key} must be a boolean`);
  }
  return obj[key] as boolean;
}

function assertNonNegativeInt(obj: Record<string, unknown>, key: string, ctx: string): number {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new ConfigError(`${ctx}.${key} must be a non-negative integer`);
  }
  return val;
}

function assertRecord(val: unknown, ctx: string): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new ConfigError(`${ctx} must be an object`);
  }
  return val as Record<string, unknown>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_TIERS = new Set<ReversibilityTier>(['R0', 'R1', 'R2', 'R3', 'R4']);
const VALID_AUDIT_EVENTS = new Set<AuditEventType>([
  'SESSION_CREATED',
  'OP_STAGED',
  'OP_EDITED',
  'POLICY_EVALUATED',
  'PR_SUBMITTED',
  'PR_APPROVED',
  'PR_REBASED',
  'OCC_CONFLICT',
  'MERGE_STARTED',
  'OP_COMMITTED',
  'SAGA_COMPENSATED',
  'PR_MERGED',
  'PR_ROLLED_BACK',
  'PR_PARTIAL_FAILURE',
  'PR_REJECTED',
]);

const VALID_REVIEWER_ROLES = new Set<ReviewerRole>(['viewer', 'reviewer', 'admin']);

function parseTeamConfig(raw: unknown): TeamConfig {
  const defaultApprovals: ApprovalPolicyConfig = {
    min_approvals: 1,
    require_admin_for_r3_r4: false,
  };
  if (raw === undefined || raw === null) {
    return {
      enabled: false,
      allow_non_loopback: false,
      agents: [],
      reviewers: [],
      approvals: defaultApprovals,
    };
  }
  const obj = assertRecord(raw, 'config.team');
  const enabled = assertBoolean(obj, 'enabled', 'config.team');
  const allowNonLoopback =
    obj.allow_non_loopback === undefined
      ? false
      : assertBoolean(obj, 'allow_non_loopback', 'config.team');

  const rawAgents = obj.agents === undefined ? [] : obj.agents;
  if (!Array.isArray(rawAgents)) {
    throw new ConfigError('config.team.agents must be an array');
  }
  const seenAgentIds = new Set<string>();
  const agents: AgentKeyConfig[] = rawAgents.map((entry, idx) => {
    const ctx = `config.team.agents[${idx}]`;
    const a = assertRecord(entry, ctx);
    const id = typeof a.id === 'string' ? a.id.trim() : '';
    if (!id) throw new ConfigError(`${ctx}.id must be a non-empty string`);
    if (seenAgentIds.has(id)) throw new ConfigError(`${ctx}.id "${id}" is duplicated`);
    seenAgentIds.add(id);
    const label = typeof a.label === 'string' && a.label.trim() ? a.label.trim() : id;
    const token = typeof a.token === 'string' ? a.token.trim() : '';
    if (!token) throw new ConfigError(`${ctx}.token must be a non-empty string`);
    return { id, label, token };
  });

  const rawReviewers = obj.reviewers === undefined ? [] : obj.reviewers;
  if (!Array.isArray(rawReviewers)) {
    throw new ConfigError('config.team.reviewers must be an array');
  }
  const seenReviewerIds = new Set<string>();
  const reviewers: ReviewerAccountConfig[] = rawReviewers.map((entry, idx) => {
    const ctx = `config.team.reviewers[${idx}]`;
    const r = assertRecord(entry, ctx);
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id) throw new ConfigError(`${ctx}.id must be a non-empty string`);
    if (seenReviewerIds.has(id)) throw new ConfigError(`${ctx}.id "${id}" is duplicated`);
    seenReviewerIds.add(id);
    const email = typeof r.email === 'string' ? r.email.trim() : '';
    if (!email || !email.includes('@')) throw new ConfigError(`${ctx}.email must be a valid email`);
    const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : email;
    const role = String(r.role ?? '') as ReviewerRole;
    if (!VALID_REVIEWER_ROLES.has(role)) {
      throw new ConfigError(`${ctx}.role must be viewer, reviewer, or admin`);
    }
    const token = typeof r.token === 'string' ? r.token.trim() : '';
    if (!token) throw new ConfigError(`${ctx}.token must be a non-empty string`);
    const slackUserId =
      typeof r.slack_user_id === 'string' && r.slack_user_id.trim()
        ? r.slack_user_id.trim()
        : undefined;
    return { id, email, name, role, token, ...(slackUserId ? { slack_user_id: slackUserId } : {}) };
  });

  let approvals = defaultApprovals;
  if (obj.approvals !== undefined && obj.approvals !== null) {
    const ap = assertRecord(obj.approvals, 'config.team.approvals');
    const minApprovals =
      ap.min_approvals === undefined
        ? 1
        : assertNonNegativeInt(ap, 'min_approvals', 'config.team.approvals');
    if (minApprovals < 1) {
      throw new ConfigError('config.team.approvals.min_approvals must be >= 1');
    }
    const requireAdminForR3R4 =
      ap.require_admin_for_r3_r4 === undefined
        ? false
        : assertBoolean(ap, 'require_admin_for_r3_r4', 'config.team.approvals');
    const adminRefundThreshold =
      ap.admin_refund_threshold_cents === undefined
        ? undefined
        : assertNonNegativeInt(ap, 'admin_refund_threshold_cents', 'config.team.approvals');
    approvals = {
      min_approvals: minApprovals,
      require_admin_for_r3_r4: requireAdminForR3R4,
      ...(adminRefundThreshold !== undefined
        ? { admin_refund_threshold_cents: adminRefundThreshold }
        : {}),
    };
  }

  return {
    enabled,
    allow_non_loopback: allowNonLoopback,
    agents,
    reviewers,
    approvals,
  };
}

function assertHttpUrlString(val: unknown, ctx: string): string {
  if (typeof val !== 'string' || !/^https?:\/\//i.test(val.trim())) {
    throw new ConfigError(`${ctx} must be an http:// or https:// URL`);
  }
  return val.trim();
}

function parseHttpConnectorConfig(raw: unknown): HttpConnectorConfig {
  if (raw === undefined || raw === null) {
    return {
      enabled: false,
      allow_loopback: false,
      max_calls_per_session: 10,
      endpoints: [],
    };
  }
  const obj = assertRecord(raw, 'config.connectors.http');
  const enabled = assertBoolean(obj, 'enabled', 'config.connectors.http');
  const allowLoopback =
    obj.allow_loopback === undefined
      ? false
      : assertBoolean(obj, 'allow_loopback', 'config.connectors.http');
  const maxCalls =
    obj.max_calls_per_session === undefined
      ? 10
      : assertNonNegativeInt(obj, 'max_calls_per_session', 'config.connectors.http');

  const rawEndpoints = obj.endpoints === undefined ? [] : obj.endpoints;
  if (!Array.isArray(rawEndpoints)) {
    throw new ConfigError('config.connectors.http.endpoints must be an array');
  }

  const seenNames = new Set<string>();
  const endpoints: HttpEndpointConfig[] = rawEndpoints.map((entry, idx) => {
    const ctx = `config.connectors.http.endpoints[${idx}]`;
    const ep = assertRecord(entry, ctx);
    const name = typeof ep.name === 'string' ? ep.name.trim() : '';
    if (!/^[a-z0-9_]+$/.test(name)) {
      throw new ConfigError(`${ctx}.name must match /^[a-z0-9_]+$/`);
    }
    if (seenNames.has(name)) {
      throw new ConfigError(`${ctx}.name "${name}" is duplicated`);
    }
    seenNames.add(name);

    const method = typeof ep.method === 'string' ? ep.method.toUpperCase() : '';
    if (!VALID_HTTP_METHODS.has(method)) {
      throw new ConfigError(`${ctx}.method must be one of GET, POST, PUT, PATCH, DELETE`);
    }

    const tier = String(ep.reversibility_tier ?? '') as ReversibilityTier;
    if (!VALID_TIERS.has(tier)) {
      throw new ConfigError(`${ctx}.reversibility_tier must be R0, R1, R2, R3, or R4`);
    }

    const url = assertHttpUrlString(ep.url, `${ctx}.url`);
    const description = typeof ep.description === 'string' ? ep.description : `${method} ${url}`;

    const headers: Record<string, string> = {};
    if (ep.headers !== undefined) {
      const hObj = assertRecord(ep.headers, `${ctx}.headers`);
      for (const [k, v] of Object.entries(hObj)) {
        if (typeof v !== 'string') {
          throw new ConfigError(`${ctx}.headers.${k} must be a string`);
        }
        headers[k] = v;
      }
    }

    const readBeforeUrl =
      ep.read_before_url === undefined
        ? undefined
        : assertHttpUrlString(ep.read_before_url, `${ctx}.read_before_url`);

    const occFields: string[] = [];
    if (ep.occ_fields !== undefined) {
      if (!Array.isArray(ep.occ_fields)) {
        throw new ConfigError(`${ctx}.occ_fields must be an array`);
      }
      for (let i = 0; i < ep.occ_fields.length; i++) {
        if (typeof ep.occ_fields[i] !== 'string') {
          throw new ConfigError(`${ctx}.occ_fields[${i}] must be a string`);
        }
        occFields.push(ep.occ_fields[i] as string);
      }
    }

    let produceRefField: string | undefined;
    if (ep.produce_ref_field !== undefined) {
      if (typeof ep.produce_ref_field !== 'string' || !ep.produce_ref_field.trim()) {
        throw new ConfigError(`${ctx}.produce_ref_field must be a non-empty string`);
      }
      produceRefField = ep.produce_ref_field.trim();
    }

    const compensateUrl =
      ep.compensate_url === undefined
        ? undefined
        : assertHttpUrlString(ep.compensate_url, `${ctx}.compensate_url`);

    let compensateMethod: HttpEndpointConfig['compensate_method'];
    if (ep.compensate_method !== undefined) {
      const m = String(ep.compensate_method).toUpperCase();
      if (!VALID_MUTATING_METHODS.has(m)) {
        throw new ConfigError(`${ctx}.compensate_method must be POST, PUT, PATCH, or DELETE`);
      }
      compensateMethod = m as HttpEndpointConfig['compensate_method'];
    }

    const requireApproval =
      ep.require_approval === undefined
        ? tier === 'R3' || tier === 'R4'
        : assertBoolean(ep, 'require_approval', ctx);

    return {
      name,
      description,
      method: method as HttpEndpointConfig['method'],
      url,
      reversibility_tier: tier,
      headers,
      ...(readBeforeUrl ? { read_before_url: readBeforeUrl } : {}),
      occ_fields: occFields,
      ...(produceRefField ? { produce_ref_field: produceRefField } : {}),
      ...(compensateUrl ? { compensate_url: compensateUrl } : {}),
      ...(compensateMethod ? { compensate_method: compensateMethod } : {}),
      require_approval: requireApproval,
    };
  });

  return {
    enabled,
    allow_loopback: allowLoopback,
    max_calls_per_session: maxCalls,
    endpoints,
  };
}

function parseMcpUpstreamConfig(raw: unknown): McpUpstreamConnectorConfig {
  if (raw === undefined || raw === null) {
    return { enabled: false, max_calls_per_session: 10, servers: [] };
  }
  const obj = assertRecord(raw, 'config.connectors.mcp_upstream');
  const enabled = assertBoolean(obj, 'enabled', 'config.connectors.mcp_upstream');
  const maxCalls =
    obj.max_calls_per_session === undefined
      ? 10
      : assertNonNegativeInt(obj, 'max_calls_per_session', 'config.connectors.mcp_upstream');
  const rawServers = obj.servers === undefined ? [] : obj.servers;
  if (!Array.isArray(rawServers)) {
    throw new ConfigError('config.connectors.mcp_upstream.servers must be an array');
  }
  const seenServers = new Set<string>();
  const servers: McpUpstreamServerConfig[] = rawServers.map((entry, idx) => {
    const ctx = `config.connectors.mcp_upstream.servers[${idx}]`;
    const srv = assertRecord(entry, ctx);
    const name = typeof srv.name === 'string' ? srv.name.trim() : '';
    if (!/^[a-z0-9_]+$/.test(name)) {
      throw new ConfigError(`${ctx}.name must match /^[a-z0-9_]+$/`);
    }
    if (seenServers.has(name)) {
      throw new ConfigError(`${ctx}.name "${name}" is duplicated`);
    }
    seenServers.add(name);
    const command = typeof srv.command === 'string' ? srv.command.trim() : '';
    if (!command) throw new ConfigError(`${ctx}.command must be a non-empty string`);
    const args = Array.isArray(srv.args) ? srv.args.map((a) => String(a)) : [];
    const env: Record<string, string> | undefined =
      srv.env && typeof srv.env === 'object' && !Array.isArray(srv.env)
        ? Object.fromEntries(Object.entries(srv.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
    const rawTools = srv.tools === undefined ? [] : srv.tools;
    if (!Array.isArray(rawTools)) {
      throw new ConfigError(`${ctx}.tools must be an array`);
    }
    const tools: McpUpstreamToolConfig[] = rawTools.map((tEntry, tIdx) => {
      const tCtx = `${ctx}.tools[${tIdx}]`;
      const t = assertRecord(tEntry, tCtx);
      const tName = typeof t.name === 'string' ? t.name.trim() : '';
      if (!tName) throw new ConfigError(`${tCtx}.name must be a non-empty string`);
      const tier = String(t.reversibility_tier ?? '') as ReversibilityTier;
      if (!VALID_TIERS.has(tier)) {
        throw new ConfigError(`${tCtx}.reversibility_tier must be R0, R1, R2, R3, or R4`);
      }
      const requireApproval =
        t.require_approval === undefined
          ? tier === 'R3' || tier === 'R4'
          : assertBoolean(t, 'require_approval', tCtx);
      return {
        name: tName,
        reversibility_tier: tier,
        require_approval: requireApproval,
        ...(typeof t.description === 'string' ? { description: t.description } : {}),
      };
    });
    return { name, command, args, ...(env ? { env } : {}), tools };
  });

  return { enabled, max_calls_per_session: maxCalls, servers };
}

function parseNotificationsConfig(raw: unknown): NotificationsConfig {
  const defaultEvents: AuditEventType[] = [
    'PR_SUBMITTED',
    'OCC_CONFLICT',
    'PR_PARTIAL_FAILURE',
  ];
  if (raw === undefined || raw === null) {
    const envWebhook = process.env.KEZAR_SLACK_WEBHOOK_URL?.trim() || null;
    const envSecret = process.env.KEZAR_SLACK_SIGNING_SECRET?.trim() || null;
    return {
      webhook_url: envWebhook,
      events: defaultEvents,
      slack_signing_secret: envSecret,
      interactive_actions: Boolean(envSecret),
    };
  }
  const obj = assertRecord(raw, 'config.notifications');
  let webhookUrl: string | null = null;
  if (obj.webhook_url !== undefined && obj.webhook_url !== null && obj.webhook_url !== '') {
    if (typeof obj.webhook_url !== 'string') {
      throw new ConfigError('config.notifications.webhook_url must be a string or null');
    }
    const rawHook = obj.webhook_url.trim();
    if (!/^\$\{[A-Z0-9_]+\}$/i.test(rawHook)) {
      if (
        !/^https:\/\//i.test(rawHook) &&
        !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(rawHook)
      ) {
        throw new ConfigError(
          'config.notifications.webhook_url must use https://, loopback http://, or ${ENV_VAR}',
        );
      }
    }
    webhookUrl = rawHook;
  } else if (process.env.KEZAR_SLACK_WEBHOOK_URL?.trim()) {
    webhookUrl = process.env.KEZAR_SLACK_WEBHOOK_URL.trim();
  }

  let events = defaultEvents;
  if (obj.events !== undefined) {
    if (!Array.isArray(obj.events)) {
      throw new ConfigError('config.notifications.events must be an array');
    }
    events = obj.events.map((ev, idx) => {
      if (typeof ev !== 'string' || !VALID_AUDIT_EVENTS.has(ev as AuditEventType)) {
        throw new ConfigError(`config.notifications.events[${idx}] is not a valid AuditEventType`);
      }
      return ev as AuditEventType;
    });
  }

  let slackSigningSecret: string | null =
    process.env.KEZAR_SLACK_SIGNING_SECRET?.trim() || null;
  if (
    obj.slack_signing_secret !== undefined &&
    obj.slack_signing_secret !== null &&
    obj.slack_signing_secret !== ''
  ) {
    if (typeof obj.slack_signing_secret !== 'string') {
      throw new ConfigError('config.notifications.slack_signing_secret must be a string or null');
    }
    slackSigningSecret = obj.slack_signing_secret.trim();
  }
  const interactiveActions =
    obj.interactive_actions === undefined
      ? Boolean(slackSigningSecret)
      : assertBoolean(obj, 'interactive_actions', 'config.notifications');

  return {
    webhook_url: webhookUrl,
    events,
    slack_signing_secret: slackSigningSecret,
    interactive_actions: interactiveActions,
  };
}

export function loadConfig(filePath?: string): KezarConfig {
  const resolved = path.resolve(filePath ?? path.join(process.cwd(), 'kezar.yaml'));
  let rawText: string;
  try {
    rawText = readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new ConfigError(
      `Failed to read Kezar config at ${resolved}: ${(err as Error).message}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(rawText);
  } catch (err) {
    throw new ConfigError(`Invalid YAML in ${resolved}: ${(err as Error).message}`);
  }

  const root = assertRecord(parsed, 'config');
  if (root.version !== 1) {
    throw new ConfigError('config.version must be 1');
  }
  if (root.mode !== 'review_required' && root.mode !== 'auto_merge_safe') {
    throw new ConfigError('config.mode must be "review_required" or "auto_merge_safe"');
  }

  const connectors = assertRecord(root.connectors, 'config.connectors');
  const pgRaw = assertRecord(connectors.postgres, 'config.connectors.postgres');
  const stripeRaw = assertRecord(connectors.stripe, 'config.connectors.stripe');
  const emailRaw = assertRecord(connectors.email, 'config.connectors.email');
  const httpConfig = parseHttpConnectorConfig(connectors.http);
  const mcpUpstreamConfig = parseMcpUpstreamConfig(connectors.mcp_upstream);
  const notificationsConfig = parseNotificationsConfig(root.notifications);
  const teamConfig = parseTeamConfig(root.team);
  const secRaw = assertRecord(root.security, 'config.security');

  const emailMode = emailRaw.mode;
  if (emailMode !== 'sink' && emailMode !== 'resend' && emailMode !== 'smtp') {
    throw new ConfigError('config.connectors.email.mode must be sink, resend, or smtp');
  }

  if (!Array.isArray(emailRaw.allowed_domains)) {
    throw new ConfigError('config.connectors.email.allowed_domains must be an array');
  }
  const allowedDomains = emailRaw.allowed_domains.map((d, idx) => {
    if (typeof d !== 'string') {
      throw new ConfigError(`config.connectors.email.allowed_domains[${idx}] must be a string`);
    }
    return d.toLowerCase();
  });

  if (!Array.isArray(emailRaw.block_patterns)) {
    throw new ConfigError('config.connectors.email.block_patterns must be an array');
  }
  const blockPatterns = emailRaw.block_patterns.map((p, idx) => {
    if (typeof p !== 'string') {
      throw new ConfigError(`config.connectors.email.block_patterns[${idx}] must be a string`);
    }
    try {
      // Validate regex compiles cleanly at boot (fail-closed)
      new RegExp(p);
    } catch (err) {
      throw new ConfigError(
        `Invalid regex in config.connectors.email.block_patterns[${idx}]: ${(err as Error).message}`,
      );
    }
    return p;
  });

  if (secRaw.unknown_write_tool !== 'block') {
    throw new ConfigError('config.security.unknown_write_tool must be "block"');
  }
  const bindHost = secRaw.bind_host;
  if (
    typeof bindHost !== 'string' ||
    !bindHost.trim() ||
    (!LOOPBACK_HOSTS.has(bindHost) && !(teamConfig.enabled && teamConfig.allow_non_loopback))
  ) {
    throw new ConfigError(
      `config.security.bind_host must be a loopback address (127.0.0.1, localhost, ::1) unless team.enabled & team.allow_non_loopback are true; got "${String(bindHost)}"`,
    );
  }
  const daemonPort = assertNonNegativeInt(secRaw, 'daemon_port', 'config.security');
  const uiPort = assertNonNegativeInt(secRaw, 'ui_port', 'config.security');

  return {
    version: 1,
    mode: root.mode,
    connectors: {
      postgres: {
        enabled: assertBoolean(pgRaw, 'enabled', 'config.connectors.postgres'),
        forbid_ddl: assertBoolean(pgRaw, 'forbid_ddl', 'config.connectors.postgres'),
        require_where_clause: assertBoolean(
          pgRaw,
          'require_where_clause',
          'config.connectors.postgres',
        ),
        forbid_delete: assertBoolean(pgRaw, 'forbid_delete', 'config.connectors.postgres'),
        max_rows_affected: assertNonNegativeInt(
          pgRaw,
          'max_rows_affected',
          'config.connectors.postgres',
        ),
        auto_merge_max_rows: assertNonNegativeInt(
          pgRaw,
          'auto_merge_max_rows',
          'config.connectors.postgres',
        ),
      },
      stripe: {
        enabled: assertBoolean(stripeRaw, 'enabled', 'config.connectors.stripe'),
        max_total_refund_cents: assertNonNegativeInt(
          stripeRaw,
          'max_total_refund_cents',
          'config.connectors.stripe',
        ),
        auto_merge_max_refund_cents: assertNonNegativeInt(
          stripeRaw,
          'auto_merge_max_refund_cents',
          'config.connectors.stripe',
        ),
        forbid_immediate_cancel: assertBoolean(
          stripeRaw,
          'forbid_immediate_cancel',
          'config.connectors.stripe',
        ),
        refund_policy: (() => {
          const rp =
            stripeRaw.refund_policy && typeof stripeRaw.refund_policy === 'object'
              ? (stripeRaw.refund_policy as Record<string, unknown>)
              : {};
          return {
            max_refunds_per_customer:
              rp.max_refunds_per_customer === undefined
                ? 2
                : assertNonNegativeInt(
                    rp,
                    'max_refunds_per_customer',
                    'config.connectors.stripe.refund_policy',
                  ),
            require_matching_charge:
              rp.require_matching_charge === undefined
                ? true
                : assertBoolean(
                    rp,
                    'require_matching_charge',
                    'config.connectors.stripe.refund_policy',
                  ),
            require_duplicate_proof_for_duplicate_claims:
              rp.require_duplicate_proof_for_duplicate_claims === undefined
                ? true
                : assertBoolean(
                    rp,
                    'require_duplicate_proof_for_duplicate_claims',
                    'config.connectors.stripe.refund_policy',
                  ),
            allow_auto_merge_verified_refunds:
              rp.allow_auto_merge_verified_refunds === undefined
                ? false
                : assertBoolean(
                    rp,
                    'allow_auto_merge_verified_refunds',
                    'config.connectors.stripe.refund_policy',
                  ),
          };
        })(),
      },
      email: {
        enabled: assertBoolean(emailRaw, 'enabled', 'config.connectors.email'),
        mode: emailMode,
        require_approval: assertBoolean(emailRaw, 'require_approval', 'config.connectors.email'),
        auto_merge_with_verified_merit:
          emailRaw.auto_merge_with_verified_merit === undefined
            ? false
            : assertBoolean(
                emailRaw,
                'auto_merge_with_verified_merit',
                'config.connectors.email',
              ),
        allowed_domains: allowedDomains,
        block_patterns: blockPatterns,
      },
      http: httpConfig,
      mcp_upstream: mcpUpstreamConfig,
    },
    notifications: notificationsConfig,
    team: teamConfig,
    security: {
      unknown_write_tool: 'block',
      bind_host: bindHost,
      daemon_port: daemonPort,
      ui_port: uiPort,
    },
  };
}
