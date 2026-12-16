import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import type { HttpEndpointConfig, ReversibilityTier } from './types.js';

export interface OpenApiImportOptions {
  baseUrl?: string;
  authEnvVar?: string;
  allowLoopback?: boolean;
  maxCallsPerSession?: number;
}

export interface OpenApiImportResult {
  endpoints: HttpEndpointConfig[];
  yamlSnippet: string;
}

const SUPPORTED_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type LowerHttpMethod = (typeof SUPPORTED_METHODS)[number];

function toSnakeName(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
    .slice(0, 64);
}

function defaultTier(method: LowerHttpMethod): ReversibilityTier {
  if (method === 'get') return 'R0';
  if (method === 'patch' || method === 'put') return 'R2';
  return 'R3';
}

function convertPathTemplate(openApiPath: string): string {
  return openApiPath.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_m, p: string) => {
    const clean = p.replace(/[^A-Za-z0-9_]/g, '_');
    return `{{${clean}}}`;
  });
}

function detectAuthHeaders(
  spec: Record<string, unknown>,
  authEnvVar: string,
): Record<string, string> {
  const components = spec.components as Record<string, unknown> | undefined;
  const schemes = components?.securitySchemes as Record<string, Record<string, unknown>> | undefined;
  if (!schemes || typeof schemes !== 'object') return {};

  for (const scheme of Object.values(schemes)) {
    if (!scheme || typeof scheme !== 'object') continue;
    if (scheme.type === 'http' && String(scheme.scheme ?? '').toLowerCase() === 'bearer') {
      return { Authorization: `Bearer \${${authEnvVar}}` };
    }
    if (scheme.type === 'apiKey' && scheme.in === 'header' && typeof scheme.name === 'string') {
      return { [scheme.name]: `\${${authEnvVar}}` };
    }
  }
  return {};
}

export function importOpenApiSpec(
  specText: string,
  options: OpenApiImportOptions = {},
): OpenApiImportResult {
  const parsed = YAML.parse(specText) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('OpenAPI spec must be a valid JSON or YAML object.');
  }
  const paths = parsed.paths as Record<string, Record<string, unknown>> | undefined;
  if (!paths || typeof paths !== 'object') {
    throw new Error('OpenAPI spec is missing a "paths" object.');
  }

  const servers = Array.isArray(parsed.servers)
    ? (parsed.servers as Array<{ url?: string }>)
    : [];
  const rawBaseUrl = (options.baseUrl ?? servers[0]?.url ?? 'https://api.example.com').replace(
    /\/+$/,
    '',
  );
  if (!/^https?:\/\//i.test(rawBaseUrl)) {
    throw new Error(`OpenAPI base URL must start with http:// or https://; got "${rawBaseUrl}"`);
  }

  const authEnvVar = options.authEnvVar ?? 'INTERNAL_API_TOKEN';
  const defaultHeaders = detectAuthHeaders(parsed, authEnvVar);
  const endpoints: HttpEndpointConfig[] = [];
  const usedNames = new Set<string>();

  for (const [rawPath, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const convertedPath = convertPathTemplate(normalizedPath);
    const fullUrl = `${rawBaseUrl}${convertedPath}`;
    const hasGetOnSamePath = Boolean(pathItem.get && typeof pathItem.get === 'object');

    for (const method of SUPPORTED_METHODS) {
      const op = pathItem[method] as Record<string, unknown> | undefined;
      if (!op || typeof op !== 'object') continue;

      const rawName =
        typeof op.operationId === 'string' && op.operationId.trim()
          ? op.operationId
          : `${method}_${normalizedPath}`;
      let name = toSnakeName(rawName) || `${method}_endpoint`;
      let suffix = 2;
      while (usedNames.has(name)) {
        name = `${toSnakeName(rawName)}_${suffix++}`;
      }
      usedNames.add(name);

      const upperMethod = method.toUpperCase() as HttpEndpointConfig['method'];
      const tier = defaultTier(method);
      const description =
        (typeof op.summary === 'string' && op.summary.trim()) ||
        (typeof op.description === 'string' && op.description.trim().slice(0, 120)) ||
        `${upperMethod} ${normalizedPath}`;

      const isMutatingOnResource =
        (method === 'patch' || method === 'put' || method === 'delete') && hasGetOnSamePath;

      endpoints.push({
        name,
        description,
        method: upperMethod,
        url: fullUrl,
        reversibility_tier: tier,
        headers: { ...defaultHeaders },
        ...(isMutatingOnResource ? { read_before_url: fullUrl } : {}),
        occ_fields: [],
        require_approval: tier === 'R3' || tier === 'R4',
      });
    }
  }

  const yamlObj = {
    connectors: {
      http: {
        enabled: true,
        allow_loopback: options.allowLoopback ?? false,
        max_calls_per_session: options.maxCallsPerSession ?? 10,
        endpoints: endpoints.map((ep) => ({
          name: ep.name,
          description: ep.description,
          method: ep.method,
          url: ep.url,
          ...(ep.read_before_url ? { read_before_url: ep.read_before_url } : {}),
          ...(ep.occ_fields.length > 0 ? { occ_fields: ep.occ_fields } : {}),
          reversibility_tier: ep.reversibility_tier,
          require_approval: ep.require_approval,
          ...(Object.keys(ep.headers).length > 0 ? { headers: ep.headers } : {}),
        })),
      },
    },
  };

  return {
    endpoints,
    yamlSnippet: YAML.stringify(yamlObj),
  };
}

export function importOpenApiFile(
  specPath: string,
  options: OpenApiImportOptions = {},
): OpenApiImportResult {
  const raw = readFileSync(specPath, 'utf8');
  return importOpenApiSpec(raw, options);
}
