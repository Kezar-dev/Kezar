import type {
  AutopilotRunResult,
  ConfigSummary,
  GovernanceStats,
  InboundTriggerInput,
  OccCheckResult,
  SessionDetail,
  SessionSummary,
} from '@kezar/core';

declare global {
  interface Window {
    __KEZAR_TOKEN__?: string;
    __KEZAR_API__?: string;
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code = 'API_ERROR') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function getApiBase(): string {
  return window.__KEZAR_API__ ?? 'http://127.0.0.1:4310';
}

export function getEventsUrl(): string {
  const token = window.__KEZAR_TOKEN__;
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${getApiBase()}/v1/events${qs}`;
}

function getHeaders(mutating = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (window.__KEZAR_TOKEN__) {
    headers['X-Kezar-Token'] = window.__KEZAR_TOKEN__;
  }
  if (mutating) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

async function parseError(res: Response, fallback: string): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  return new ApiError(body.message ?? `${fallback} (${res.status})`, res.status, body.error);
}

export async function fetchSessions(): Promise<{ sessions: SessionSummary[]; mode: string }> {
  const res = await fetch(`${getApiBase()}/v1/sessions`, { headers: getHeaders(false) });
  if (!res.ok) throw await parseError(res, 'Failed to fetch sessions');
  return res.json();
}

export async function fetchConfigSummary(): Promise<ConfigSummary> {
  const res = await fetch(`${getApiBase()}/v1/config/summary`, { headers: getHeaders(false) });
  if (!res.ok) throw await parseError(res, 'Failed to load config summary');
  return res.json();
}

export async function fetchSessionDetail(id: string): Promise<SessionDetail> {
  const res = await fetch(`${getApiBase()}/v1/sessions/${encodeURIComponent(id)}`, {
    headers: getHeaders(false),
  });
  if (!res.ok) throw await parseError(res, `Failed to fetch PR ${id}`);
  return res.json();
}

export async function checkSessionOcc(id: string): Promise<OccCheckResult> {
  const res = await fetch(`${getApiBase()}/v1/sessions/${encodeURIComponent(id)}/check-occ`, {
    method: 'POST',
    headers: getHeaders(true),
  });
  if (!res.ok) throw await parseError(res, 'OCC check failed');
  return res.json();
}

export async function editStagedOp(
  sessionId: string,
  opId: string,
  patch: { to?: string; subject?: string; body_text?: string },
): Promise<SessionDetail> {
  const res = await fetch(
    `${getApiBase()}/v1/sessions/${encodeURIComponent(sessionId)}/ops/${encodeURIComponent(opId)}/edit`,
    {
      method: 'POST',
      headers: getHeaders(true),
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) throw await parseError(res, 'Failed to save edit');
  return res.json();
}

export async function approveSession(id: string, expectedPlanHash?: string): Promise<SessionDetail> {
  const res = await fetch(`${getApiBase()}/v1/sessions/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    headers: getHeaders(true),
    body: JSON.stringify(expectedPlanHash ? { expected_plan_hash: expectedPlanHash } : {}),
  });
  if (!res.ok) throw await parseError(res, 'Approve failed');
  return res.json();
}

export async function rebaseSession(id: string): Promise<SessionDetail> {
  const res = await fetch(`${getApiBase()}/v1/sessions/${encodeURIComponent(id)}/rebase`, {
    method: 'POST',
    headers: getHeaders(true),
  });
  if (!res.ok) throw await parseError(res, 'Rebase failed');
  return res.json();
}

export async function mergeSession(id: string, expectedPlanHash?: string): Promise<SessionDetail> {
  const res = await fetch(`${getApiBase()}/v1/sessions/${encodeURIComponent(id)}/merge`, {
    method: 'POST',
    headers: getHeaders(true),
    body: JSON.stringify(expectedPlanHash ? { expected_plan_hash: expectedPlanHash } : {}),
  });
  if (!res.ok) throw await parseError(res, 'Merge failed');
  return res.json();
}

export async function rejectSession(id: string): Promise<SessionDetail> {
  const res = await fetch(`${getApiBase()}/v1/sessions/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    headers: getHeaders(true),
  });
  if (!res.ok) throw await parseError(res, 'Reject failed');
  return res.json();
}

export async function triggerInboundTicket(
  input: InboundTriggerInput,
): Promise<AutopilotRunResult> {
  const res = await fetch(`${getApiBase()}/v1/triggers/inbound`, {
    method: 'POST',
    headers: getHeaders(true),
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await parseError(res, 'Autopilot triage failed');
  return res.json();
}

export async function fetchGovernanceStats(): Promise<GovernanceStats> {
  const res = await fetch(`${getApiBase()}/v1/stats`, { headers: getHeaders(false) });
  if (!res.ok) throw await parseError(res, 'Failed to fetch governance stats');
  return res.json();
}

export async function downloadComplianceAudit(
  format: 'json' | 'csv',
): Promise<{ filename: string; bundleSha256: string | null }> {
  const res = await fetch(`${getApiBase()}/v1/audit/export?format=${format}`, {
    headers: getHeaders(false),
  });
  if (!res.ok) throw await parseError(res, 'Audit export failed');
  const text = await res.text();
  const bundleSha256 = res.headers.get('X-Kezar-Bundle-SHA256');
  const dateTag = new Date().toISOString().slice(0, 10);
  const filename = `kezar-audit-${dateTag}.${format}`;
  const blob = new Blob([text], {
    type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return { filename, bundleSha256 };
}
