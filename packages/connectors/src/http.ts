import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import {
  extractRefs,
  resolveEnvTemplate,
  KezarError,
  substituteRefs,
  type ConflictDetail,
  type Connector,
  type ConnectorCommitBatchResult,
  type ConnectorInvokeContext,
  type ConnectorInvokeResult,
  type HttpConnectorConfig,
  type HttpEndpointConfig,
  type HttpOpDiff,
  type OccFingerprintRecord,
  type OccSnapshotInput,
  type StagedOpRecord,
  type ToolDescriptor,
} from '@kezar/core';
import { canonicalJson } from './postgres.js';

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'proxy-authorization',
]);

function hashObj(obj: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(obj)).digest('hex');
}

const MAX_HTTP_RESPONSE_BYTES = 5_242_880; // 5 MB

function isIpv4PrivateOrMetadata(host: string): { isMetadata: boolean; isPrivateOrLoopback: boolean } {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return { isMetadata: false, isPrivateOrLoopback: false };
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 169 && b === 254) {
    return { isMetadata: true, isPrivateOrLoopback: true };
  }
  if (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  ) {
    return { isMetadata: false, isPrivateOrLoopback: true };
  }
  return { isMetadata: false, isPrivateOrLoopback: false };
}

function assertSafeIpOrHostname(hostRaw: string, allowLoopback: boolean): void {
  const host = hostRaw.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '::' ||
    host.startsWith('0:0:0:0:0:0:0:') ||
    host.startsWith('::ffff:') ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    (host.startsWith('::') && host !== '::1')
  ) {
    throw new KezarError(
      'HTTP_SSRF_BLOCKED',
      `Access to cloud metadata / link-local / ULA / mapped-IP host "${host}" is strictly forbidden.`,
      400,
    );
  }

  const ipv4 = isIpv4PrivateOrMetadata(host);
  if (ipv4.isMetadata) {
    throw new KezarError(
      'HTTP_SSRF_BLOCKED',
      `Access to metadata IP "${host}" is strictly forbidden.`,
      400,
    );
  }

  const isLoopbackHost = host === 'localhost' || host === '::1' || host.startsWith('127.');
  if (!allowLoopback && (isLoopbackHost || ipv4.isPrivateOrLoopback)) {
    throw new KezarError(
      'HTTP_SSRF_BLOCKED',
      `Loopback/private host "${host}" blocked (set connectors.http.allow_loopback: true for local dev).`,
      400,
    );
  }
  if (allowLoopback && ipv4.isPrivateOrLoopback && !isLoopbackHost) {
    throw new KezarError(
      'HTTP_SSRF_BLOCKED',
      `Non-loopback private IP "${host}" is blocked by SSRF guard.`,
      400,
    );
  }
}

export function assertSafeHttpUrl(urlStr: string, allowLoopback: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new KezarError('HTTP_INVALID_URL', `Invalid HTTP URL: ${urlStr}`, 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new KezarError('HTTP_SSRF_BLOCKED', `Unsupported protocol: ${parsed.protocol}`, 400);
  }
  assertSafeIpOrHostname(parsed.hostname, allowLoopback);
  return parsed;
}

function interpolateUrl(
  template: string,
  pathParams: Record<string, unknown>,
  query?: Record<string, unknown>,
  preserveRefTokens = false,
): string {
  const replaced = template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_full, key: string) => {
    if (!(key in pathParams) || pathParams[key] === undefined || pathParams[key] === null) {
      throw new KezarError(
        'MISSING_PATH_PARAM',
        `Missing required HTTP path_params.${key} for URL template`,
        400,
      );
    }
    const raw = String(pathParams[key]);
    if (preserveRefTokens && raw.includes('$ref:')) {
      return raw;
    }
    return encodeURIComponent(raw);
  });
  if (!query || Object.keys(query).length === 0) return replaced;
  const u = new URL(replaced);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null) {
      u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

function pickDotPath(obj: unknown, pathExpr: string): unknown {
  const parts = pathExpr.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function extractOccFields(data: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  if (fields.length === 0) return data;
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    out[f] = pickDotPath(data, f) ?? null;
  }
  return out;
}

export class HttpConnector implements Connector {
  readonly name = 'http' as const;
  private readonly config: HttpConnectorConfig;
  private readonly fetchFn: typeof fetch;
  private readonly endpointMap: Map<string, HttpEndpointConfig>;

  constructor(config: HttpConnectorConfig, fetchFn: typeof fetch = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
    this.endpointMap = new Map(config.endpoints.map((ep) => [ep.name, ep]));
  }

  getResolvedSecrets(): string[] {
    const secrets = new Set<string>();
    for (const ep of this.config.endpoints) {
      for (const u of [ep.url, ep.read_before_url, ep.compensate_url]) {
        if (u) {
          for (const s of resolveEnvTemplate(u).secrets) secrets.add(s);
        }
      }
      for (const val of Object.values(ep.headers)) {
        for (const s of resolveEnvTemplate(val).secrets) {
          secrets.add(s);
        }
      }
    }
    return [...secrets];
  }

  listTools(): ToolDescriptor[] {
    return [
      {
        name: 'http_call',
        connector: 'http',
        description:
          'Call or stage a declarative HTTP endpoint configured in kezar.yaml (SSRF-guarded, OCC-verified).',
        reversibility_tier: 'R2',
      },
    ];
  }

  private getEndpoint(name: string): HttpEndpointConfig {
    const ep = this.endpointMap.get(name);
    if (!ep) {
      throw new KezarError(
        'HTTP_UNKNOWN_ENDPOINT',
        `HTTP endpoint "${name}" is not declared in connectors.http.endpoints.`,
        400,
      );
    }
    return ep;
  }

  private resolveHeaders(ep: HttpEndpointConfig): {
    liveHeaders: Record<string, string>;
    redactedHeaders: Record<string, string>;
  } {
    const liveHeaders: Record<string, string> = {};
    const redactedHeaders: Record<string, string> = {};
    for (const [k, rawVal] of Object.entries(ep.headers)) {
      const { value } = resolveEnvTemplate(rawVal);
      liveHeaders[k] = value;
      const lowerName = k.toLowerCase();
      const isSensitive =
        SENSITIVE_HEADER_NAMES.has(lowerName) ||
        lowerName.includes('token') ||
        lowerName.includes('secret') ||
        lowerName.includes('key') ||
        rawVal.includes('${') ||
        /^(bearer|basic|token)\s+/i.test(value.trim());
      redactedHeaders[k] = isSensitive ? '[REDACTED]' : value;
    }
    return { liveHeaders, redactedHeaders };
  }

  private async fetchJson(
    url: string,
    method: string,
    headers: Record<string, string>,
    body?: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const parsedUrl = assertSafeHttpUrl(url, this.config.allow_loopback);
    const bareHost = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (this.fetchFn === fetch && net.isIP(bareHost) === 0 && bareHost !== 'localhost') {
      const records = await lookup(bareHost, { all: true });
      for (const rec of records) {
        assertSafeIpOrHostname(rec.address, this.config.allow_loopback);
      }
    }

    const resp = await this.fetchFn(url, {
      method,
      redirect: 'error',
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const contentLen = Number(resp.headers?.get?.('content-length') ?? 0);
    if (contentLen > MAX_HTTP_RESPONSE_BYTES) {
      throw new KezarError(
        'HTTP_RESPONSE_TOO_LARGE',
        `HTTP response exceeds 5 MB limit (${contentLen} bytes)`,
        502,
      );
    }

    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_HTTP_RESPONSE_BYTES) {
      throw new KezarError('HTTP_RESPONSE_TOO_LARGE', 'HTTP response exceeds 5 MB limit', 502);
    }
    let parsed: unknown = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    const data =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { data: parsed };

    return { status: resp.status, data };
  }

  async invoke(
    ctx: ConnectorInvokeContext,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ConnectorInvokeResult> {
    if (toolName !== 'http_call') {
      throw new KezarError('UNKNOWN_TOOL_BLOCKED', `Unknown HTTP tool: ${toolName}`, 400);
    }

    const endpointName = String(input.endpoint ?? '').trim();
    if (!endpointName) {
      throw new KezarError('INVALID_INPUT', 'http_call requires an endpoint name.', 400);
    }
    const ep = this.getEndpoint(endpointName);
    const pathParams =
      input.path_params && typeof input.path_params === 'object'
        ? (input.path_params as Record<string, unknown>)
        : {};
    const query =
      input.query && typeof input.query === 'object'
        ? (input.query as Record<string, unknown>)
        : undefined;
    const reqBody =
      input.body && typeof input.body === 'object' && !Array.isArray(input.body)
        ? (input.body as Record<string, unknown>)
        : null;

    const diffUrl = interpolateUrl(ep.url, pathParams, query, true);
    assertSafeHttpUrl(diffUrl, this.config.allow_loopback);
    const targetUrl = diffUrl;
    const { liveHeaders, redactedHeaders } = this.resolveHeaders(ep);

    // Read-only R0 GET calls execute immediately and optionally capture OCC snapshots
    if (ep.reversibility_tier === 'R0' && ep.method === 'GET') {
      const resolvedPathParams = substituteRefs(pathParams, ctx.refPreviewLookup);
      const resolvedQuery = query ? substituteRefs(query, ctx.refPreviewLookup) : undefined;
      const unresolvedAfterSub = [
        ...extractRefs(resolvedPathParams),
        ...(resolvedQuery ? extractRefs(resolvedQuery) : []),
      ];
      if (unresolvedAfterSub.length > 0) {
        throw new KezarError(
          'UNRESOLVED_REF',
          `Cannot execute live R0 HTTP GET "${endpointName}" with uncommitted symbolic reference(s): ${unresolvedAfterSub.join(', ')}`,
          400,
        );
      }
      const liveGetUrl = interpolateUrl(ep.url, resolvedPathParams, resolvedQuery, false);
      assertSafeHttpUrl(liveGetUrl, this.config.allow_loopback);
      const liveRes = await this.fetchJson(liveGetUrl, 'GET', liveHeaders);
      if (liveRes.status >= 400) {
        throw new KezarError(
          'HTTP_UPSTREAM_ERROR',
          `HTTP GET ${endpointName} returned status ${liveRes.status}`,
          502,
        );
      }
      const occSnapshots: OccSnapshotInput[] = [];
      if (ep.occ_fields.length > 0) {
        const snap = extractOccFields(liveRes.data, ep.occ_fields);
        occSnapshots.push({
          resource_type: 'http_resource',
          resource_key: `${ep.name}:${liveGetUrl}`,
          fingerprint_hash: hashObj(snap),
          snapshot_json: snap,
        });
      }
      return {
        reversibilityTier: 'R0',
        virtualOutput: liveRes.data,
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots,
        isReadOnly: true,
      };
    }

    // Mutating HTTP endpoint: stage cleanly without executing live request
    let before: Record<string, unknown> | null = null;
    const occSnapshots: OccSnapshotInput[] = [];
    const readUsesRef =
      ep.read_before_url !== undefined &&
      [...ep.read_before_url.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].some((m) =>
        String(pathParams[m[1]] ?? '').includes('$ref:'),
      );
    if (ep.read_before_url && !readUsesRef) {
      const readUrl = interpolateUrl(ep.read_before_url, pathParams);
      const readRes = await this.fetchJson(readUrl, 'GET', liveHeaders);
      if (readRes.status >= 400) {
        throw new KezarError(
          'HTTP_PREIMAGE_ERROR',
          `Pre-image GET ${readUrl} returned status ${readRes.status}`,
          502,
        );
      }
      before = readRes.data;
      const snap = extractOccFields(readRes.data, ep.occ_fields);
      occSnapshots.push({
        resource_type: 'http_resource',
        resource_key: `${ep.name}:${readUrl}`,
        fingerprint_hash: hashObj(snap),
        snapshot_json: snap,
      });
    }

    const symbolicRefsProduced: Record<string, string> = {};
    let refToken: string | undefined;
    if (ep.produce_ref_field) {
      const safeField = ep.produce_ref_field.replace(/[^a-z0-9_]/gi, '_');
      refToken = `$ref:http.${ep.name}.step_${ctx.seq}.${safeField}`;
      symbolicRefsProduced[refToken] = refToken;
    }

    const diff: HttpOpDiff = {
      kind: 'http',
      endpoint: ep.name,
      method: ep.method,
      url: targetUrl,
      before,
      request_body: reqBody,
      headers_redacted: redactedHeaders,
    };

    return {
      reversibilityTier: ep.reversibility_tier,
      virtualOutput: {
        staged: true,
        endpoint: ep.name,
        method: ep.method,
        url: targetUrl,
        ...(refToken ? { ref: refToken } : {}),
        ...(before ? { before } : {}),
        ...(reqBody ? { request_body: reqBody } : {}),
      },
      symbolicRefsProduced,
      diff,
      occSnapshots,
      isReadOnly: false,
    };
  }

  async checkOcc(fingerprints: OccFingerprintRecord[]): Promise<ConflictDetail[]> {
    const httpFps = fingerprints.filter(
      (f) => f.connector === 'http' && f.resource_type === 'http_resource',
    );
    const conflicts: ConflictDetail[] = [];

    for (const fp of httpFps) {
      const colonIdx = fp.resource_key.indexOf(':');
      if (colonIdx === -1) continue;
      const epName = fp.resource_key.slice(0, colonIdx);
      const url = fp.resource_key.slice(colonIdx + 1);
      const ep = this.endpointMap.get(epName);
      if (!ep) continue;

      const { liveHeaders } = this.resolveHeaders(ep);
      const res = await this.fetchJson(url, 'GET', liveHeaders);
      if (res.status === 404) {
        conflicts.push({
          connector: 'http',
          resource_type: 'http_resource',
          resource_key: fp.resource_key,
          expected: fp.snapshot_json,
          actual: null,
          reason: `HTTP resource ${url} returned 404 before merge.`,
        });
        continue;
      }
      if (res.status >= 400) {
        throw new KezarError(
          'HTTP_OCC_CHECK_FAILED',
          `HTTP OCC check on ${url} returned status ${res.status}`,
          502,
        );
      }

      const liveSnap = extractOccFields(res.data, ep.occ_fields);
      if (hashObj(liveSnap) !== fp.fingerprint_hash) {
        conflicts.push({
          connector: 'http',
          resource_type: 'http_resource',
          resource_key: fp.resource_key,
          expected: fp.snapshot_json,
          actual: liveSnap,
          reason: `HTTP resource ${url} drifted out-of-band before merge.`,
        });
      }
    }

    return conflicts;
  }

  async commitBatch(
    ops: StagedOpRecord[],
    resolvedInputsByOpId: Map<string, Record<string, unknown>>,
    sessionId: string,
  ): Promise<ConnectorCommitBatchResult> {
    const results: ConnectorCommitBatchResult['results'] = [];

    for (const op of ops) {
      const input = resolvedInputsByOpId.get(op.id) ?? op.input_json;
      const ep = this.getEndpoint(String(input.endpoint ?? ''));
      const pathParams =
        input.path_params && typeof input.path_params === 'object'
          ? (input.path_params as Record<string, unknown>)
          : {};
      const query =
        input.query && typeof input.query === 'object'
          ? (input.query as Record<string, unknown>)
          : undefined;
      const body =
        input.body && typeof input.body === 'object' && !Array.isArray(input.body)
          ? (input.body as Record<string, unknown>)
          : undefined;

      const targetUrl = interpolateUrl(ep.url, pathParams, query);
      const { liveHeaders } = this.resolveHeaders(ep);
      const res = await this.fetchJson(
        targetUrl,
        ep.method,
        { ...liveHeaders, 'Idempotency-Key': `kezar_${sessionId}_${op.id}` },
        body,
        15_000,
      );
      if (res.status >= 400) {
        throw new KezarError(
          'HTTP_COMMIT_FAILED',
          `HTTP ${ep.method} ${targetUrl} failed with status ${res.status}`,
          502,
        );
      }

      const producedRefs: Record<string, unknown> = {};
      if (ep.produce_ref_field) {
        const val = pickDotPath(res.data, ep.produce_ref_field);
        if (val !== undefined) {
          const safeField = ep.produce_ref_field.replace(/[^a-z0-9_]/gi, '_');
          producedRefs[`$ref:http.${ep.name}.step_${op.seq}.${safeField}`] = val;
        }
      }

      results.push({
        opId: op.id,
        liveOutput: {
          status: res.status,
          url: targetUrl,
          resolved_path_params: pathParams,
          response: res.data,
        },
        producedRefs,
      });
    }

    return { results };
  }

  async compensate(op: StagedOpRecord, sessionId: string): Promise<void> {
    if (op.connector !== 'http' || op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4') {
      return;
    }
    const epName = String(op.input_json.endpoint ?? '');
    const ep = this.endpointMap.get(epName);
    if (!ep?.compensate_url) return;

    const livePathParams = op.live_output_json?.resolved_path_params;
    const rawPathParams =
      livePathParams && typeof livePathParams === 'object'
        ? (livePathParams as Record<string, unknown>)
        : op.input_json.path_params && typeof op.input_json.path_params === 'object'
          ? (op.input_json.path_params as Record<string, unknown>)
          : {};
    const compUrl = interpolateUrl(ep.compensate_url, rawPathParams);
    const { liveHeaders } = this.resolveHeaders(ep);
    const method = ep.compensate_method ?? 'POST';

    const compBody =
      op.diff_json?.kind === 'http' && op.diff_json.before ? op.diff_json.before : undefined;

    const res = await this.fetchJson(
      compUrl,
      method,
      { ...liveHeaders, 'Idempotency-Key': `kezar_comp_${sessionId}_${op.id}` },
      compBody,
      10_000,
    );
    if (res.status >= 400) {
      throw new KezarError(
        'HTTP_COMPENSATION_FAILED',
        `Compensation ${method} ${compUrl} failed with status ${res.status}`,
        502,
      );
    }
  }
}
