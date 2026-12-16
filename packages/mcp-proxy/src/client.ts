import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConnectorName, SessionDetail } from '@kezar/core';

export interface DaemonClientOptions {
  apiUrl?: string;
  tokenPath?: string;
}

export class DaemonClient {
  readonly apiUrl: string;
  private readonly tokenPath: string;

  constructor(options: DaemonClientOptions = {}) {
    this.apiUrl = (
      options.apiUrl ??
      process.env.KEZAR_API_URL ??
      'http://127.0.0.1:4310'
    ).replace(/\/+$/, '');
    this.tokenPath =
      options.tokenPath ??
      process.env.KEZAR_TOKEN_PATH ??
      path.join(os.homedir(), '.kezar', 'daemon.token');
  }

  private readToken(): string {
    try {
      return readFileSync(this.tokenPath, 'utf8').trim();
    } catch {
      throw new Error(
        `Kezar daemon is not running (missing token at ${this.tokenPath}) — start it with 'kezar up'.`,
      );
    }
  }

  private async request<T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
    const token = this.readToken();
    let resp: Response;
    try {
      resp = await fetch(`${this.apiUrl}${route}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': token,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new Error(
        `Kezar daemon is not running at ${this.apiUrl} — start it with 'kezar up' (${(err as Error).message}).`,
      );
    }

    const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const code = typeof payload.error === 'string' ? payload.error : `HTTP_${resp.status}`;
      const msg = typeof payload.message === 'string' ? payload.message : resp.statusText;
      throw new Error(`[${code}] ${msg}`);
    }
    return payload as T;
  }

  createSession(title?: string): Promise<{ session_id: string; status: string; review_url: string }> {
    return this.request('POST', '/v1/sessions', { title });
  }

  renameSession(sessionId: string, title: string): Promise<{ session: SessionDetail['session'] }> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/title`, { title });
  }

  getSessionDetail(sessionId: string): Promise<SessionDetail> {
    return this.request('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }

  health(): Promise<{ ok: boolean; api_url: string; ui_url: string }> {
    return this.request('GET', '/v1/health');
  }

  checkOcc(sessionId: string) {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/check-occ`, {});
  }

  reject(sessionId: string): Promise<SessionDetail> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/reject`, {});
  }

  invoke(
    sessionId: string,
    connector: ConnectorName,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/invoke`, {
      connector,
      tool_name: toolName,
      input,
    });
  }

  submit(
    sessionId: string,
    title: string,
    summary: string,
  ): Promise<{
    session: SessionDetail['session'];
    policy_results: SessionDetail['policy_results'];
    auto_merged: boolean;
    review_url: string;
  }> {
    return this.request('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/submit`, {
      title,
      summary,
    });
  }
}
