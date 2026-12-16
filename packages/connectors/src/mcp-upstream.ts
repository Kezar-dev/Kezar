import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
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
  type McpUpstreamConnectorConfig,
  type McpUpstreamOpDiff,
  type McpUpstreamServerConfig,
  type McpUpstreamToolConfig,
  type OccFingerprintRecord,
  type StagedOpRecord,
  type ToolDescriptor,
} from '@kezar/core';

export type McpUpstreamInvoker = (
  server: McpUpstreamServerConfig,
  toolName: string,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * Minimal zero-dependency stdio JSON-RPC 2.0 MCP client for invoking upstream
 * stdio MCP servers (initialize -> notifications/initialized -> tools/call).
 */
async function defaultStdioMcpInvoke(
  server: McpUpstreamServerConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const childEnv: Record<string, string> = { ...process.env } as Record<string, string>;
  if (server.env) {
    for (const [k, raw] of Object.entries(server.env)) {
      childEnv[k] = resolveEnvTemplate(raw).value;
    }
  }

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const proc: ChildProcessWithoutNullStreams = spawn(server.command, server.args, {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buffer = '';
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill();
        reject(new KezarError('MCP_UPSTREAM_TIMEOUT', `Upstream MCP server "${server.name}" timed out.`, 504));
      }
    }, 15_000);

    const finish = (err: Error | null, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        proc.kill();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(value ?? {});
    };

    proc.on('error', (err) => {
      finish(new KezarError('MCP_UPSTREAM_SPAWN_ERROR', `Failed to start MCP server "${server.name}": ${err.message}`, 502));
    });

    const sendMsg = (msg: Record<string, unknown>) => {
      proc.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: { message?: string };
          };
          if (msg.id === 1) {
            if (msg.error) {
              finish(new KezarError('MCP_UPSTREAM_ERROR', msg.error.message ?? 'MCP initialize failed', 502));
              return;
            }
            sendMsg({ jsonrpc: '2.0', method: 'notifications/initialized' });
            sendMsg({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: toolName, arguments: args },
            });
          } else if (msg.id === 2) {
            if (msg.error) {
              finish(new KezarError('MCP_UPSTREAM_ERROR', msg.error.message ?? 'MCP tools/call failed', 502));
              return;
            }
            finish(null, msg.result ?? {});
            return;
          }
        } catch {
          // ignore non-JSON stdout lines
        }
      }
    });

    sendMsg({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'kezar-upstream-wrapper', version: '0.1.0' },
      },
    });
  });
}

export class McpUpstreamConnector implements Connector {
  readonly name = 'mcp_upstream' as const;
  private readonly config: McpUpstreamConnectorConfig;
  private readonly invoker: McpUpstreamInvoker;
  private readonly serverMap: Map<string, McpUpstreamServerConfig>;

  constructor(
    config: McpUpstreamConnectorConfig,
    invoker: McpUpstreamInvoker = defaultStdioMcpInvoke,
  ) {
    this.config = config;
    this.invoker = invoker;
    this.serverMap = new Map(config.servers.map((s) => [s.name, s]));
  }

  getResolvedSecrets(): string[] {
    const secrets = new Set<string>();
    for (const srv of this.config.servers) {
      if (!srv.env) continue;
      for (const raw of Object.values(srv.env)) {
        for (const s of resolveEnvTemplate(raw).secrets) {
          secrets.add(s);
        }
      }
    }
    return [...secrets];
  }

  listTools(): ToolDescriptor[] {
    return [
      {
        name: 'mcp_upstream_call',
        connector: 'mcp_upstream',
        description:
          'Invoke or stage a tool on a configured upstream MCP server declared in kezar.yaml.',
        reversibility_tier: 'R2',
      },
    ];
  }

  private lookupTool(
    serverName: string,
    toolName: string,
  ): { server: McpUpstreamServerConfig; tool: McpUpstreamToolConfig } {
    const server = this.serverMap.get(serverName);
    if (!server) {
      throw new KezarError(
        'MCP_UPSTREAM_UNKNOWN_SERVER',
        `Upstream MCP server "${serverName}" is not declared in connectors.mcp_upstream.servers.`,
        400,
      );
    }
    const tool = server.tools.find((t) => t.name === toolName);
    if (!tool) {
      throw new KezarError(
        'MCP_UPSTREAM_UNKNOWN_TOOL',
        `Upstream MCP tool "${serverName}.${toolName}" is not declared in kezar.yaml (fail-closed).`,
        400,
      );
    }
    return { server, tool };
  }

  async invoke(
    ctx: ConnectorInvokeContext,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ConnectorInvokeResult> {
    if (toolName !== 'mcp_upstream_call') {
      throw new KezarError('UNKNOWN_TOOL_BLOCKED', `Unknown MCP upstream tool: ${toolName}`, 400);
    }
    const serverName = String(input.server ?? '').trim();
    const upstreamTool = String(input.tool ?? '').trim();
    if (!serverName || !upstreamTool) {
      throw new KezarError('INVALID_INPUT', 'mcp_upstream_call requires server and tool names.', 400);
    }
    const rawArgs =
      input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Record<string, unknown>)
        : {};

    const { server, tool } = this.lookupTool(serverName, upstreamTool);

    // Read-only R0 tools pass through immediately
    if (tool.reversibility_tier === 'R0') {
      const resolvedArgs = substituteRefs(rawArgs, ctx.refPreviewLookup);
      const unresolved = extractRefs(resolvedArgs);
      if (unresolved.length > 0) {
        throw new KezarError(
          'UNRESOLVED_REF',
          `Cannot execute live R0 upstream MCP tool "${serverName}.${upstreamTool}" with uncommitted $ref(s): ${unresolved.join(', ')}`,
          400,
        );
      }
      const liveOut = await this.invoker(server, upstreamTool, resolvedArgs);
      return {
        reversibilityTier: 'R0',
        virtualOutput: liveOut,
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [],
        isReadOnly: true,
      };
    }

    // Mutating upstream MCP tools are staged until Action PR merge
    const diff: McpUpstreamOpDiff = {
      kind: 'mcp_upstream',
      server: serverName,
      tool: upstreamTool,
      arguments: rawArgs,
    };

    return {
      reversibilityTier: tool.reversibility_tier,
      virtualOutput: {
        staged: true,
        server: serverName,
        tool: upstreamTool,
        arguments: rawArgs,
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
    _sessionId: string,
  ): Promise<ConnectorCommitBatchResult> {
    const results: ConnectorCommitBatchResult['results'] = [];
    for (const op of ops) {
      const input = resolvedInputsByOpId.get(op.id) ?? op.input_json;
      const serverName = String(input.server ?? '');
      const upstreamTool = String(input.tool ?? '');
      const args =
        input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
          ? (input.arguments as Record<string, unknown>)
          : {};
      const { server } = this.lookupTool(serverName, upstreamTool);
      const liveOut = await this.invoker(server, upstreamTool, args);
      results.push({
        opId: op.id,
        liveOutput: liveOut,
        producedRefs: {},
      });
    }
    return { results };
  }

  async compensate(_op: StagedOpRecord, _sessionId: string): Promise<void> {
    // Generic upstream MCP tools have no automatic compensator
  }
}
