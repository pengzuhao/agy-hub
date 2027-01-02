import { spawn, type ChildProcess } from 'node:child_process';
import type http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { SharedMcpRuntimeStatus, SharedMcpServerConfig } from '../types.js';
import { redactSensitive } from '../core/config.js';
import { createAgyHubMcpServer } from '../mcp/server.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const INIT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MIN = 30;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: http.OutgoingHttpHeaders
): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': String(payload.byteLength),
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentLen = req.headers['content-length'];
    if (typeof contentLen === 'string' && Number(contentLen) > MAX_BODY_BYTES) {
      const err = new Error('Request body too large') as Error & { statusCode?: number };
      err.statusCode = 413;
      reject(err);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error('Request body too large') as Error & { statusCode?: number };
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          resolve(undefined);
          return;
        }
        resolve(JSON.parse(text));
      } catch (err) {
        const parseErr = new Error(
          `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`
        ) as Error & { statusCode?: number };
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });
    req.on('error', reject);
  });
}

function configFingerprint(cfg: SharedMcpServerConfig): string {
  return JSON.stringify({
    command: cfg.command,
    args: cfg.args,
    env: cfg.env ?? {},
    cwd: cfg.cwd ?? '',
    enabled: cfg.enabled,
    idleTimeoutMin: cfg.idleTimeoutMin ?? DEFAULT_IDLE_TIMEOUT_MIN,
  });
}

class StdioMcpUpstream {
  config: SharedMcpServerConfig;
  private child: ChildProcess | null = null;
  private initPromise: Promise<Record<string, unknown>> | null = null;
  private cachedInitResult: Record<string, unknown> | null = null;
  private stdoutBuf = '';
  private nextUpstreamId = 1;
  private pending = new Map<number, PendingRpc>();
  private requestCount = 0;
  private startedAt: string | null = null;
  private lastUsedAt: string | null = null;
  private lastError: string | null = null;
  private closed = false;
  private readonly onLog?: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;

  constructor(
    config: SharedMcpServerConfig,
    onLog?: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void
  ) {
    this.config = config;
    this.onLog = onLog;
  }

  get idleTimeoutMin(): number {
    return this.config.idleTimeoutMin ?? DEFAULT_IDLE_TIMEOUT_MIN;
  }

  getStatus(): SharedMcpRuntimeStatus {
    return {
      id: this.config.id,
      running: Boolean(this.child && this.child.exitCode === null && !this.child.killed),
      pid: this.child && this.child.exitCode === null ? (this.child.pid ?? null) : null,
      footprintMb: null,
      requestCount: this.requestCount,
      lastUsedAt: this.lastUsedAt,
      startedAt: this.startedAt,
      lastError: this.lastError,
      idleTimeoutMin: this.idleTimeoutMin,
    };
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuf += chunk;
    if (this.stdoutBuf.length > MAX_LINE_BYTES && !this.stdoutBuf.includes('\n')) {
      this.stdoutBuf = '';
      this.lastError = `Upstream ${this.config.id} emitted an oversized line (>16MB)`;
      return;
    }
    const lines = this.stdoutBuf.split(/\r?\n/);
    this.stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const msgId = msg.id;
      if (typeof msgId === 'number' && this.pending.has(msgId)) {
        const entry = this.pending.get(msgId)!;
        clearTimeout(entry.timer);
        this.pending.delete(msgId);
        entry.resolve(msg);
      }
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`Upstream MCP "${this.config.id}" stdin is not writable`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRpcRaw(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const upstreamId = this.nextUpstreamId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(upstreamId);
        reject(new Error(`Upstream MCP "${this.config.id}" timed out on "${method}" (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(upstreamId, { resolve, reject, timer });
      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id: upstreamId,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(upstreamId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureReady(requestedProtocolVersion?: string): Promise<Record<string, unknown>> {
    if (this.closed) {
      throw new Error(`Upstream MCP "${this.config.id}" is closed`);
    }
    if (this.child && this.child.exitCode === null && this.cachedInitResult) {
      return this.cachedInitResult;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      this.stdoutBuf = '';
      this.lastError = null;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(this.config.env ?? {}),
      };

      const child = spawn(this.config.command, this.config.args, {
        env,
        cwd: this.config.cwd || undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      this.startedAt = new Date().toISOString();

      this.onLog?.(
        'INFO',
        `[mcp-mux] Spawned shared upstream "${this.config.id}" (pid=${child.pid ?? 'unknown'})`
      );

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => this.handleStdoutChunk(chunk));

      child.stderr?.setEncoding('utf8');
      let stderrRemainder = '';
      child.stderr?.on('data', (chunk: string) => {
        stderrRemainder += chunk;
        const lines = stderrRemainder.split(/\r?\n/);
        stderrRemainder = lines.pop() ?? '';
        for (const l of lines) {
          const trimmed = l.trim();
          if (trimmed) {
            this.onLog?.('WARN', `[mcp-mux:${this.config.id}] ${redactSensitive(trimmed)}`);
          }
        }
      });

      const resetState = (reason: string) => {
        if (this.child === child) {
          this.child = null;
          this.cachedInitResult = null;
          this.initPromise = null;
        }
        this.lastError = redactSensitive(reason);
        this.rejectAllPending(reason);
      };

      child.once('error', (err) => {
        const msg = `Upstream MCP "${this.config.id}" spawn error: ${err.message}`;
        this.onLog?.('ERROR', `[mcp-mux] ${msg}`);
        resetState(msg);
      });

      child.once('exit', (code, signal) => {
        const msg = `Upstream MCP "${this.config.id}" exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
        if (!this.closed) {
          this.onLog?.('WARN', `[mcp-mux] ${msg}`);
        }
        resetState(msg);
      });

      const initResp = await this.sendRpcRaw(
        'initialize',
        {
          protocolVersion: requestedProtocolVersion || '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'agy-hub-mcp-mux', version: '0.1.0' },
        },
        INIT_TIMEOUT_MS
      );

      if (initResp.error) {
        const errObj = initResp.error as { message?: string };
        const msg = errObj?.message || 'Upstream initialize returned error';
        await this.stop();
        throw new Error(`Upstream MCP "${this.config.id}" initialize failed: ${msg}`);
      }

      this.sendRaw({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      });

      const initResult = (initResp.result ?? {}) as Record<string, unknown>;
      this.cachedInitResult = initResult;
      return initResult;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  async handleRpcMessage(msg: JsonRpcRequest): Promise<{ status: number; body?: unknown }> {
    this.lastUsedAt = new Date().toISOString();
    const method = typeof msg.method === 'string' ? msg.method : '';
    const hasId = msg.id !== undefined;

    if (!method) {
      return {
        status: 400,
        body: {
          jsonrpc: '2.0',
          id: msg.id ?? null,
          error: { code: -32600, message: 'Invalid JSON-RPC request: missing method' },
        },
      };
    }

    // Notifications (no id) -> 202 Accepted; never re-send notifications/initialized
    if (!hasId) {
      if (method === 'notifications/initialized') {
        return { status: 202 };
      }
      if (this.child && this.child.exitCode === null && this.cachedInitResult) {
        try {
          this.sendRaw({
            jsonrpc: '2.0',
            method,
            ...(msg.params !== undefined ? { params: msg.params } : {}),
          });
        } catch {
          // ignore transient notification failure
        }
      }
      return { status: 202 };
    }

    if (method === 'ping') {
      return {
        status: 200,
        body: { jsonrpc: '2.0', id: msg.id, result: {} },
      };
    }

    this.requestCount++;
    try {
      const requestedProto =
        method === 'initialize' && typeof msg.params?.protocolVersion === 'string'
          ? msg.params.protocolVersion
          : undefined;
      const initResult = await this.ensureReady(requestedProto);

      if (method === 'initialize') {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            result: initResult,
          },
        };
      }

      const upstreamResp = await this.sendRpcRaw(method, msg.params, REQUEST_TIMEOUT_MS);
      const clientResp: Record<string, unknown> = {
        jsonrpc: '2.0',
        id: msg.id,
      };
      if ('error' in upstreamResp && upstreamResp.error !== undefined) {
        clientResp.error = upstreamResp.error;
      } else {
        clientResp.result = upstreamResp.result ?? null;
      }
      return { status: 200, body: clientResp };
    } catch (err) {
      const message = redactSensitive(err instanceof Error ? err.message : String(err));
      this.lastError = message;
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message },
        },
      };
    }
  }

  async stopIfIdle(nowMs = Date.now()): Promise<boolean> {
    if (!this.child || this.child.exitCode !== null) return false;
    const idleMin = this.idleTimeoutMin;
    if (idleMin <= 0) return false;
    if (this.pending.size > 0 || this.initPromise) return false;
    const lastMs = this.lastUsedAt ? Date.parse(this.lastUsedAt) : 0;
    if (!lastMs || nowMs - lastMs < idleMin * 60 * 1000) return false;
    this.onLog?.(
      'INFO',
      `[mcp-mux] Stopping idle upstream "${this.config.id}" (idle >= ${idleMin}m)`
    );
    await this.stop();
    return true;
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.cachedInitResult = null;
    this.initPromise = null;
    this.rejectAllPending(`Upstream MCP "${this.config.id}" stopped`);
    if (!child || child.exitCode !== null) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stop();
  }
}

export interface McpMuxManagerOptions {
  onLog?: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;
}

/**
 * Hosts both the built-in AGY Hub MCP server (zero child process) and shared
 * singleton stdio MCP upstreams behind local Streamable HTTP endpoints
 * (`/__agy_hub__/mcp/<serverId>`).
 */
export class McpMuxManager {
  private readonly homeDir: string;
  private readonly onLog?: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void;
  private upstreams = new Map<string, { upstream: StdioMcpUpstream; fingerprint: string }>();
  private hubRequestCount = 0;
  private hubLastUsedAt: string | null = null;
  private hubLastError: string | null = null;

  constructor(
    homeDir: string,
    initialServers: SharedMcpServerConfig[] = [],
    options: McpMuxManagerOptions = {}
  ) {
    this.homeDir = homeDir;
    this.onLog = options.onLog;
    this.reloadServers(initialServers);
  }

  reloadServers(configs: SharedMcpServerConfig[]): void {
    const nextIds = new Set<string>();
    for (const cfg of configs) {
      if (!cfg.enabled || cfg.id === 'hub') continue;
      nextIds.add(cfg.id);
      const fp = configFingerprint(cfg);
      const existing = this.upstreams.get(cfg.id);
      if (existing && existing.fingerprint === fp) continue;
      if (existing) {
        void existing.upstream.close().catch(() => {});
      }
      this.upstreams.set(cfg.id, {
        upstream: new StdioMcpUpstream(cfg, this.onLog),
        fingerprint: fp,
      });
    }

    for (const [id, entry] of this.upstreams.entries()) {
      if (!nextIds.has(id)) {
        void entry.upstream.close().catch(() => {});
        this.upstreams.delete(id);
      }
    }
  }

  getStatuses(): SharedMcpRuntimeStatus[] {
    const list: SharedMcpRuntimeStatus[] = [
      {
        id: 'hub',
        running: true,
        pid: process.pid,
        footprintMb: null,
        requestCount: this.hubRequestCount,
        lastUsedAt: this.hubLastUsedAt,
        startedAt: null,
        lastError: this.hubLastError,
        idleTimeoutMin: 0,
      },
    ];
    for (const entry of this.upstreams.values()) {
      list.push(entry.upstream.getStatus());
    }
    return list;
  }

  async sweepIdleUpstreams(nowMs = Date.now()): Promise<number> {
    let stopped = 0;
    for (const entry of this.upstreams.values()) {
      if (await entry.upstream.stopIfIdle(nowMs)) {
        stopped++;
      }
    }
    return stopped;
  }

  private async handleBuiltinHub(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed; use POST for stateless Streamable HTTP MCP.' },
        id: null,
      });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      const code = (err as { statusCode?: number })?.statusCode ?? 400;
      sendJson(res, code, {
        jsonrpc: '2.0',
        error: { code: -32700, message: err instanceof Error ? err.message : 'Bad request' },
        id: null,
      });
      return;
    }

    this.hubRequestCount++;
    this.hubLastUsedAt = new Date().toISOString();

    // Ensure Accept header satisfies StreamableHTTPServerTransport strict check
    if (!req.headers.accept || !req.headers.accept.includes('text/event-stream')) {
      req.headers.accept = 'application/json, text/event-stream';
    }

    const server = createAgyHubMcpServer(this.homeDir);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      const msg = redactSensitive(err instanceof Error ? err.message : String(err));
      this.hubLastError = msg;
      this.onLog?.('ERROR', `[mcp-mux:hub] ${msg}`);
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: msg },
          id: null,
        });
      }
    } finally {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  }

  async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    serverId: string
  ): Promise<void> {
    if (serverId === 'hub') {
      await this.handleBuiltinHub(req, res);
      return;
    }

    const entry = this.upstreams.get(serverId);
    if (!entry) {
      sendJson(res, 404, {
        jsonrpc: '2.0',
        error: { code: -32001, message: `Unknown shared MCP server "${serverId}".` },
        id: null,
      });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== 'POST') {
      sendJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed; use POST for stateless Streamable HTTP MCP.' },
        id: null,
      });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      const code = (err as { statusCode?: number })?.statusCode ?? 400;
      sendJson(res, code, {
        jsonrpc: '2.0',
        error: { code: -32700, message: err instanceof Error ? err.message : 'Bad request' },
        id: null,
      });
      return;
    }

    if (Array.isArray(parsedBody)) {
      const results = await Promise.all(
        parsedBody.map((item) => entry.upstream.handleRpcMessage((item ?? {}) as JsonRpcRequest))
      );
      const bodies = results.filter((r) => r.body !== undefined).map((r) => r.body);
      if (bodies.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, bodies);
      return;
    }

    if (!parsedBody || typeof parsedBody !== 'object') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Invalid JSON-RPC payload' },
        id: null,
      });
      return;
    }

    const result = await entry.upstream.handleRpcMessage(parsedBody as JsonRpcRequest);
    if (result.body === undefined) {
      res.writeHead(result.status);
      res.end();
      return;
    }
    sendJson(res, result.status, result.body);
  }

  async closeAll(): Promise<void> {
    const closes = Array.from(this.upstreams.values()).map((e) =>
      e.upstream.close().catch(() => {})
    );
    await Promise.all(closes);
  }
}
