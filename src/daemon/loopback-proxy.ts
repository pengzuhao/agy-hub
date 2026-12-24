import http from 'node:http';
import net from 'node:net';

export interface LoopbackProxyOptions {
  listenPort: number;
  upstreamPort: number;
  hubCsrfToken: string;
  onError?: (message: string) => void;
}

export interface LoopbackProxyHandle {
  listenPort: number;
  upstreamPort: number;
  close: () => Promise<void>;
}

/**
 * Allocates an ephemeral free TCP port bound to 127.0.0.1 for the internal
 * `agy --hub` child process so the public loopback port can host the proxy.
 */
export async function allocateFreeLoopbackPort(excludePort?: number): Promise<number> {
  const tryOnce = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        srv.close((closeErr) => {
          if (closeErr) reject(closeErr);
          else if (port > 0) resolve(port);
          else reject(new Error('Failed to allocate an ephemeral loopback port.'));
        });
      });
    });

  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await tryOnce();
    if (port !== excludePort) return port;
  }
  throw new Error('Failed to allocate a distinct internal loopback port.');
}

/**
 * Strict Host header validation to prevent DNS rebinding attacks against 127.0.0.1.
 */
export function isAllowedLoopbackHost(
  hostHeader: string | undefined,
  listenPort: number
): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (
    normalized === `127.0.0.1:${listenPort}` ||
    normalized === `localhost:${listenPort}` ||
    normalized === `[::1]:${listenPort}`
  ) {
    return true;
  }
  if (
    listenPort === 80 &&
    (normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]')
  ) {
    return true;
  }
  return false;
}

/**
 * Strict Origin header validation to block cross-site browser requests (including
 * sandboxed `Origin: null` iframes) while allowing local IDE webviews and same-origin UI.
 * Node.js RPC clients (e.g. Antigravity IDE extension host) omit Origin altogether.
 */
export function isAllowedOrigin(
  originHeader: string | undefined,
  listenPort: number
): boolean {
  if (originHeader === undefined || originHeader === '') return true;
  const normalized = originHeader.trim().toLowerCase();
  if (!normalized || normalized === 'null') return false;
  if (
    normalized === `http://127.0.0.1:${listenPort}` ||
    normalized === `http://localhost:${listenPort}` ||
    normalized === `http://[::1]:${listenPort}`
  ) {
    return true;
  }
  if (normalized.startsWith('vscode-webview://') || normalized.startsWith('vscode-file://')) {
    return true;
  }
  return false;
}

function rewriteLoopbackUrlPort(raw: string, fromPort: number, toPort: number): string {
  return raw.replace(
    new RegExp(`^(https?:\\/\\/(?:127\\.0\\.0\\.1|localhost|\\[::1\\])):${fromPort}(?=[/?#]|$)`, 'i'),
    `$1:${toPort}`
  );
}

function isSameLoopbackOrigin(origin: string, listenPort: number): boolean {
  const norm = origin.trim().toLowerCase();
  return (
    norm === `http://127.0.0.1:${listenPort}` ||
    norm === `http://localhost:${listenPort}` ||
    norm === `http://[::1]:${listenPort}`
  );
}

function hasNonEmptyHeader(value: string | string[] | undefined): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((v) => v.trim().length > 0);
  return false;
}

const BRIDGEABLE_RPC_PATH_RE = /^\/exa\.language_server_pb\.LanguageServerService\/[A-Za-z0-9_]+$/;

/**
 * Only Antigravity IDE's LanguageServerService ConnectRPC methods (GenerateCommitMessage,
 * inline completions, GetAuthStatus, etc.) need per-window random CSRF bridging.
 * High-privilege agent control APIs (e.g. ConversationService, /auth/mint) are NEVER
 * bridged for unknown CSRF tokens.
 */
export function isCsrfBridgeAllowedPath(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  // Reject path-traversal or backslash tricks before URL normalization
  const rawPath = rawUrl.split(/[?#]/, 1)[0] ?? '';
  if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('%2e') || rawPath.includes('%2E')) {
    return false;
  }
  return BRIDGEABLE_RPC_PATH_RE.test(rawPath);
}

/**
 * Builds forwarded request headers for the internal `agy --hub` process:
 * - Rewrites Host (and matching loopback Origin/Referer) to `127.0.0.1:<upstreamPort>`.
 * - Bridges per-window IDE CSRF headers (`x-codeium-csrf-token`) to the shared hub's real
 *   in-memory CSRF token ONLY when:
 *     1) it is a normal HTTP request (not WebSocket upgrade),
 *     2) the request path is strictly under `/exa.language_server_pb.LanguageServerService/<Method>`, AND
 *     3) the caller already presented a non-empty `x-codeium-csrf-token` header.
 * - Requests carrying the real `hubCsrfToken` (e.g. authenticated Webview) pass through untouched.
 */
export function buildUpstreamHeaders(
  incomingHeaders: http.IncomingHttpHeaders,
  listenPort: number,
  upstreamPort: number,
  hubCsrfToken: string,
  options: { preserveUpgrade?: boolean; requestUrl?: string } = {}
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  const hopByHop = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
  ]);

  for (const [rawKey, value] of Object.entries(incomingHeaders)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (!options.preserveUpgrade && hopByHop.has(key)) continue;
    out[key] = value;
  }

  out.host = `127.0.0.1:${upstreamPort}`;

  if (typeof out.origin === 'string' && isSameLoopbackOrigin(out.origin, listenPort)) {
    out.origin = `http://127.0.0.1:${upstreamPort}`;
  }

  if (typeof out.referer === 'string') {
    out.referer = rewriteLoopbackUrlPort(out.referer, listenPort, upstreamPort);
  }

  const hasCodeiumCsrf = hasNonEmptyHeader(incomingHeaders['x-codeium-csrf-token']);
  if (!options.preserveUpgrade && hasCodeiumCsrf && isCsrfBridgeAllowedPath(options.requestUrl)) {
    out['x-codeium-csrf-token'] = hubCsrfToken;
  }

  return out;
}

function rewriteResponseHeaders(
  upstreamHeaders: http.IncomingHttpHeaders,
  listenPort: number,
  upstreamPort: number,
  callerOrigin: string | undefined
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'location' && typeof value === 'string') {
      out[key] = rewriteLoopbackUrlPort(value, upstreamPort, listenPort);
    } else if (
      lower === 'access-control-allow-origin' &&
      typeof value === 'string' &&
      callerOrigin &&
      isSameLoopbackOrigin(value, upstreamPort)
    ) {
      out[key] = callerOrigin;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Starts a local-only (127.0.0.1) HTTP/1.1 + WebSocket reverse proxy in front of
 * the internal `agy --hub` process so Antigravity IDE windows can use a clean
 * fragment-free `antigravity.serverUrl` (`http://127.0.0.1:<listenPort>`) for
 * Webview UI, Generate Commit Message, and Inline Completion RPCs simultaneously.
 */
export async function startLoopbackProxy(
  options: LoopbackProxyOptions
): Promise<LoopbackProxyHandle> {
  const { listenPort, upstreamPort, hubCsrfToken, onError } = options;
  const activeSockets = new Set<net.Socket>();

  const server = http.createServer((clientReq, clientRes) => {
    if (!isAllowedLoopbackHost(clientReq.headers.host, listenPort)) {
      clientRes.writeHead(403, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ code: 'permission_denied', message: 'forbidden host' }));
      return;
    }

    const callerOrigin =
      typeof clientReq.headers.origin === 'string' ? clientReq.headers.origin : undefined;
    if (!isAllowedOrigin(callerOrigin, listenPort)) {
      clientRes.writeHead(403, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ code: 'permission_denied', message: 'forbidden origin' }));
      return;
    }

    const forwardedHeaders = buildUpstreamHeaders(
      clientReq.headers,
      listenPort,
      upstreamPort,
      hubCsrfToken,
      { requestUrl: clientReq.url }
    );

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        method: clientReq.method,
        path: clientReq.url || '/',
        headers: forwardedHeaders,
        agent: false,
      },
      (upstreamRes) => {
        const resHeaders = rewriteResponseHeaders(
          upstreamRes.headers,
          listenPort,
          upstreamPort,
          callerOrigin
        );
        clientRes.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.pipe(clientRes);
      }
    );

    upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
      if (!clientRes.headersSent) {
        const statusCode = err.code === 'ECONNREFUSED' ? 503 : 502;
        clientRes.writeHead(statusCode, { 'Content-Type': 'application/json' });
        clientRes.end(
          JSON.stringify({
            code: 'unavailable',
            message: `AGY Hub upstream unavailable (${err.code ?? err.message})`,
          })
        );
      } else {
        clientRes.destroy();
      }
    });

    clientReq.on('aborted', () => {
      upstreamReq.destroy();
    });
    clientRes.on('close', () => {
      if (!clientRes.writableEnded) {
        upstreamReq.destroy();
      }
    });

    clientReq.pipe(upstreamReq);
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  });

  server.on('upgrade', (clientReq, clientSocket, head) => {
    if (
      !isAllowedLoopbackHost(clientReq.headers.host, listenPort) ||
      !isAllowedOrigin(
        typeof clientReq.headers.origin === 'string' ? clientReq.headers.origin : undefined,
        listenPort
      )
    ) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const forwardedHeaders = buildUpstreamHeaders(
      clientReq.headers,
      listenPort,
      upstreamPort,
      hubCsrfToken,
      { preserveUpgrade: true, requestUrl: clientReq.url }
    );

    const upstreamSocket = net.connect({ host: '127.0.0.1', port: upstreamPort }, () => {
      const reqLines: string[] = [
        `${clientReq.method || 'GET'} ${clientReq.url || '/'} HTTP/${clientReq.httpVersion || '1.1'}`,
      ];
      for (const [k, v] of Object.entries(forwardedHeaders)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) reqLines.push(`${k}: ${item}`);
        } else {
          reqLines.push(`${k}: ${v}`);
        }
      }
      reqLines.push('', '');
      upstreamSocket.write(reqLines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    activeSockets.add(upstreamSocket);
    const cleanup = () => {
      activeSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.on('error', (err) => {
      onError?.(`WebSocket upstream error: ${err.message}`);
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      cleanup();
    });
    clientSocket.on('error', cleanup);
    upstreamSocket.on('close', cleanup);
    clientSocket.on('close', cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  return {
    listenPort,
    upstreamPort,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of activeSockets) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        activeSockets.clear();
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      }),
  };
}
