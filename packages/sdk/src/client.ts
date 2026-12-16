import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActorIdentity,
  AutopilotRunResult,
  ComplianceAuditBundle,
  ConfigSummary,
  ConnectorName,
  GovernanceStats,
  InboundTriggerInput,
  OccCheckResult,
  PolicyRuleResult,
  SessionDetail,
  SessionRecord,
  SessionStatus,
  SessionSummary,
} from '@kezar/core';

export interface KezarClientOptions {
  apiUrl?: string;
  token?: string;
  tokenPath?: string;
}

export class KezarSdkError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(`[${code}] ${message}`);
    this.name = 'KezarSdkError';
    this.code = code;
    this.status = status;
  }
}

export class KezarClient {
  readonly apiUrl: string;
  private readonly explicitToken?: string;
  private readonly tokenPath: string;

  constructor(options: KezarClientOptions = {}) {
    this.apiUrl = (
      options.apiUrl ??
      process.env.KEZAR_API_URL ??
      'http://127.0.0.1:4310'
    ).replace(/\/+$/, '');
    this.explicitToken = options.token ?? process.env.KEZAR_TOKEN;
    this.tokenPath =
      options.tokenPath ??
      process.env.KEZAR_TOKEN_PATH ??
      path.join(os.homedir(), '.kezar', 'daemon.token');
  }

  static fromLocalDaemon(options: KezarClientOptions = {}): KezarClient {
    return new KezarClient(options);
  }

  private getToken(): string {
    if (this.explicitToken) return this.explicitToken;
    try {
      return readFileSync(this.tokenPath, 'utf8').trim();
    } catch {
      throw new Error(
        `Kezar daemon token not found at ${this.tokenPath} — start daemon with 'kezar up'.`,
      );
    }
  }

  private async request<T>(
    method: 'GET' | 'POST',
    route: string,
    body?: unknown,
    auth = route !== '/v1/health',
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (auth) {
      headers['X-Kezar-Token'] = this.getToken();
    }
    const resp = await fetch(`${this.apiUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const code = typeof payload.error === 'string' ? payload.error : `HTTP_${resp.status}`;
      const msg = typeof payload.message === 'string' ? payload.message : resp.statusText;
      throw new KezarSdkError(code, msg, resp.status);
    }
    return payload as T;
  }

  health(): Promise<{ ok: boolean; api_url: string; ui_url: string }> {
    return this.request('GET', '/v1/health');
  }

  me(): Promise<{ actor: ActorIdentity }> {
    return this.request('GET', '/v1/me');
  }

  configSummary(): Promise<ConfigSummary> {
    return this.request('GET', '/v1/config/summary');
  }

  stats(): Promise<GovernanceStats> {
    return this.request('GET', '/v1/stats');
  }

  async exportAudit(
    opts: {
      format?: 'json' | 'csv';
      status?: SessionStatus;
      since?: string;
      until?: string;
      limit?: number;
    } = {},
  ): Promise<ComplianceAuditBundle | string> {
    const format = opts.format ?? 'json';
    const qs = new URLSearchParams({ format });
    if (opts.status) qs.set('status', opts.status);
    if (opts.since) qs.set('since', opts.since);
    if (opts.until) qs.set('until', opts.until);
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    const resp = await fetch(`${this.apiUrl}/v1/audit/export?${qs.toString()}`, {
      method: 'GET',
      headers: { 'X-Kezar-Token': this.getToken() },
    });
    const text = await resp.text();
    if (!resp.ok) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // non-JSON error
      }
      throw new KezarSdkError(
        typeof parsed.error === 'string' ? parsed.error : `HTTP_${resp.status}`,
        typeof parsed.message === 'string' ? parsed.message : resp.statusText,
        resp.status,
      );
    }
    return format === 'csv' ? text : (JSON.parse(text) as ComplianceAuditBundle);
  }

  listSessions(opts?: {
    status?: SessionStatus;
    q?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ sessions: SessionSummary[]; mode: string }> {
    const qs = new URLSearchParams();
    if (opts?.status) qs.set('status', opts.status);
    if (opts?.q) qs.set('q', opts.q);
    if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) qs.set('offset', String(opts.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request('GET', `/v1/sessions${suffix}`);
  }

  getSession(sessionId: string): Promise<SessionDetail> {
    return this.request('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  createSession(
    title?: string,
  ): Promise<{ session_id: string; status: string; review_url: string; session: SessionRecord }> {
    return this.request('POST', '/v1/sessions', title ? { title } : {});
  }

  renameSession(sessionId: string, title: string): Promise<{ session: SessionRecord }> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/title`, { title });
  }

  invoke<T = Record<string, unknown>>(
    sessionId: string,
    connector: ConnectorName,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<T> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/invoke`, {
      connector,
      tool_name: toolName,
      input,
    });
  }

  checkOcc(sessionId: string): Promise<OccCheckResult> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/check-occ`, {});
  }

  editOp(
    sessionId: string,
    opId: string,
    patch: Record<string, unknown>,
  ): Promise<SessionDetail> {
    return this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/ops/${encodeURIComponent(opId)}/edit`,
      patch,
    );
  }

  approve(sessionId: string, expectedPlanHash?: string): Promise<SessionDetail> {
    return this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/approve`,
      expectedPlanHash ? { expected_plan_hash: expectedPlanHash } : {},
    );
  }

  rebase(sessionId: string): Promise<SessionDetail> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/rebase`, {});
  }

  submit(
    sessionId: string,
    title: string,
    summary: string,
  ): Promise<{
    session: SessionRecord;
    policy_results: PolicyRuleResult[];
    auto_merged: boolean;
    review_url: string;
  }> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/submit`, {
      title,
      summary,
    });
  }

  merge(sessionId: string, expectedPlanHash?: string): Promise<SessionDetail> {
    return this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/merge`,
      expectedPlanHash ? { expected_plan_hash: expectedPlanHash } : {},
    );
  }

  reject(sessionId: string): Promise<SessionDetail> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/reject`, {});
  }

  triggerInbound(input: InboundTriggerInput): Promise<AutopilotRunResult> {
    return this.request('POST', '/v1/triggers/inbound', input);
  }

  async waitForResolution(
    sessionId: string,
    opts: { pollMs?: number; timeoutMs?: number } = {},
  ): Promise<SessionDetail> {
    const pollMs = opts.pollMs ?? 500;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const deadline = Date.now() + timeoutMs;
    const terminal = new Set([
      'MERGED',
      'REJECTED',
      'CONFLICT',
      'BLOCKED_BY_POLICY',
      'ROLLED_BACK',
      'PARTIAL_FAILURE',
    ]);

    while (true) {
      const detail = await this.getSession(sessionId);
      if (terminal.has(detail.session.status)) {
        return detail;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Kezar session ${sessionId} resolution`);
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async beginSession(title?: string): Promise<KezarSession> {
    const created = await this.createSession(title);
    return new KezarSession(this, created.session_id, created.review_url);
  }
}

export class KezarSession {
  readonly client: KezarClient;
  readonly id: string;
  readonly reviewUrl: string;

  constructor(client: KezarClient, id: string, reviewUrl: string) {
    this.client = client;
    this.id = id;
    this.reviewUrl = reviewUrl;
  }

  pgDescribeSchema() {
    return this.client.invoke(this.id, 'postgres', 'pg_describe_schema', {});
  }

  pgQuery(sql: string, params?: unknown[]) {
    return this.client.invoke(this.id, 'postgres', 'pg_query', {
      sql,
      ...(params ? { params } : {}),
    });
  }

  pgExecute(sql: string, params?: unknown[]) {
    return this.client.invoke(this.id, 'postgres', 'pg_execute', {
      sql,
      ...(params ? { params } : {}),
    });
  }

  stripeGetCustomer(customerId: string) {
    return this.client.invoke(this.id, 'stripe', 'stripe_get_customer', {
      customer_id: customerId,
    });
  }

  stripeListCustomers(params: { email?: string; limit?: number } = {}) {
    return this.client.invoke(this.id, 'stripe', 'stripe_list_customers', params);
  }

  stripeGetCharge(chargeId: string) {
    return this.client.invoke(this.id, 'stripe', 'stripe_get_charge', { charge_id: chargeId });
  }

  stripeListCharges(params: { customer?: string; limit?: number } = {}) {
    return this.client.invoke(this.id, 'stripe', 'stripe_list_charges', params);
  }

  stripeGetSubscription(subscriptionId: string) {
    return this.client.invoke(this.id, 'stripe', 'stripe_get_subscription', {
      subscription_id: subscriptionId,
    });
  }

  stripeListSubscriptions(params: { customer?: string; status?: string; limit?: number } = {}) {
    return this.client.invoke(this.id, 'stripe', 'stripe_list_subscriptions', params);
  }

  stripeListInvoices(params: { customer?: string; subscription?: string; limit?: number } = {}) {
    return this.client.invoke(this.id, 'stripe', 'stripe_list_invoices', params);
  }

  stripeCreateRefund(input: {
    charge?: string;
    payment_intent?: string;
    amount?: number;
    reason?: string;
    metadata?: Record<string, string>;
  }) {
    return this.client.invoke(this.id, 'stripe', 'stripe_create_refund', input);
  }

  stripeUpdateCustomer(
    customerId: string,
    fields: { email?: string; name?: string; description?: string; metadata?: Record<string, string> },
  ) {
    return this.client.invoke(this.id, 'stripe', 'stripe_update_customer', {
      customer_id: customerId,
      fields,
    });
  }

  stripeUpdateSubscription(
    subscriptionId: string,
    fields: {
      cancel_at_period_end?: boolean;
      metadata?: Record<string, string>;
      proration_behavior?: string;
      items?: Array<{ id?: string; price?: string; quantity?: number }>;
    },
  ) {
    return this.client.invoke(this.id, 'stripe', 'stripe_update_subscription', {
      subscription_id: subscriptionId,
      fields,
    });
  }

  stripeCancelSubscription(subscriptionId: string, cancelAtPeriodEnd = true) {
    return this.client.invoke(this.id, 'stripe', 'stripe_cancel_subscription', {
      subscription_id: subscriptionId,
      cancel_at_period_end: cancelAtPeriodEnd,
    });
  }

  emailSend(input: {
    to: string;
    subject: string;
    body_text: string;
    body_html?: string;
    reply_to?: string;
  }) {
    return this.client.invoke(this.id, 'email', 'email_send', input);
  }

  httpCall(input: {
    endpoint: string;
    path_params?: Record<string, string | number>;
    query?: Record<string, string | number | boolean>;
    body?: Record<string, unknown>;
  }) {
    return this.client.invoke(this.id, 'http', 'http_call', input);
  }

  mcpUpstreamCall(input: {
    server: string;
    tool: string;
    arguments?: Record<string, unknown>;
  }) {
    return this.client.invoke(this.id, 'mcp_upstream', 'mcp_upstream_call', input);
  }

  status(): Promise<SessionDetail> {
    return this.client.getSession(this.id);
  }

  checkOcc(): Promise<OccCheckResult> {
    return this.client.checkOcc(this.id);
  }

  submit(title: string, summary: string) {
    return this.client.submit(this.id, title, summary);
  }

  discard(): Promise<SessionDetail> {
    return this.client.reject(this.id);
  }
}
