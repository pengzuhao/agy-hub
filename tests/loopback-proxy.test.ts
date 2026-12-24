import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allocateFreeLoopbackPort,
  isAllowedLoopbackHost,
  isAllowedOrigin,
  isCsrfBridgeAllowedPath,
  startLoopbackProxy,
  type LoopbackProxyHandle,
} from '../src/daemon/loopback-proxy.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function startMockHub(expectedCsrf: string): Promise<{
  port: number;
  receivedRequests: Array<{ url: string; host?: string; origin?: string; csrf?: string }>;
}> {
  const receivedRequests: Array<{ url: string; host?: string; origin?: string; csrf?: string }> = [];
  const openSockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const csrf =
      typeof req.headers['x-codeium-csrf-token'] === 'string'
        ? req.headers['x-codeium-csrf-token']
        : undefined;
    receivedRequests.push({
      url: req.url || '/',
      host: req.headers.host,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      csrf,
    });

    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (
      req.url === '/exa.language_server_pb.LanguageServerService/GenerateCommitMessage' ||
      req.url === '/product.v1.ConversationService/ListConversations'
    ) {
      if (!csrf) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated', message: 'missing CSRF token' }));
        return;
      }
      if (csrf !== expectedCsrf) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated', message: 'invalid CSRF token' }));
        return;
      }
      const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'application/json' };
      if (typeof req.headers.origin === 'string') {
        headers['Access-Control-Allow-Origin'] = req.headers.origin;
      }
      res.writeHead(200, headers);
      res.end(
        JSON.stringify(
          req.url.includes('ConversationService')
            ? { conversations: [] }
            : { commitMessage: { commitMessageSummary: 'feat: test commit' } }
        )
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>hub</body></html>');
  });

  server.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });

  server.on('upgrade', (req, socket) => {
    openSockets.add(socket as net.Socket);
    socket.on('close', () => openSockets.delete(socket as net.Socket));
    receivedRequests.push({
      url: req.url || '/',
      host: req.headers.host,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      csrf:
        typeof req.headers['x-codeium-csrf-token'] === 'string'
          ? req.headers['x-codeium-csrf-token']
          : undefined,
    });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
    );
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('no address'));
    });
  });

  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of openSockets) s.destroy();
        openSockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );

  return { port, receivedRequests };
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\r\n\r\n')) {
        sock.end();
      }
    });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
}

describe('loopback proxy host/origin guards and CSRF bridging', () => {
  it('validates Host and Origin headers strictly', () => {
    expect(isAllowedLoopbackHost('127.0.0.1:4400', 4400)).toBe(true);
    expect(isAllowedLoopbackHost('localhost:4400', 4400)).toBe(true);
    expect(isAllowedLoopbackHost('evil.example:4400', 4400)).toBe(false);
    expect(isAllowedLoopbackHost('127.0.0.1:9999', 4400)).toBe(false);

    expect(isAllowedOrigin(undefined, 4400)).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:4400', 4400)).toBe(true);
    expect(isAllowedOrigin('vscode-webview://abc123', 4400)).toBe(true);
    expect(isAllowedOrigin('null', 4400)).toBe(false);
    expect(isAllowedOrigin('https://evil.example', 4400)).toBe(false);

    expect(isCsrfBridgeAllowedPath('/exa.language_server_pb.LanguageServerService/GenerateCommitMessage')).toBe(true);
    expect(isCsrfBridgeAllowedPath('/exa.language_server_pb.LanguageServerService/GetAuthStatus')).toBe(true);
    expect(isCsrfBridgeAllowedPath('/product.v1.ConversationService/ListConversations')).toBe(false);
    expect(isCsrfBridgeAllowedPath('/auth/mint')).toBe(false);
    expect(isCsrfBridgeAllowedPath('/exa.language_server_pb.LanguageServerService/../product.v1.ConversationService/ListConversations')).toBe(false);
    expect(isCsrfBridgeAllowedPath('/exa.language_server_pb.LanguageServerService/%2e%2e/foo')).toBe(false);
  });

  it('bridges per-window IDE CSRF tokens to the shared hub while rejecting missing CSRF and bad Origin/Host', async () => {
    const realHubCsrf = 'real-hub-csrf-uuid-9999';
    const upstream = await startMockHub(realHubCsrf);
    const listenPort = await allocateFreeLoopbackPort(upstream.port);

    const proxy: LoopbackProxyHandle = await startLoopbackProxy({
      listenPort,
      upstreamPort: upstream.port,
      hubCsrfToken: realHubCsrf,
    });
    cleanups.push(() => proxy.close());

    // 1. Healthz works without CSRF header
    const healthRes = await fetch(`http://127.0.0.1:${listenPort}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: 'ok' });

    // 2. Positive: IDE extension ConnectRPC with its own window-random CSRF token succeeds
    const rpcRes = await fetch(
      `http://127.0.0.1:${listenPort}/exa.language_server_pb.LanguageServerService/GenerateCommitMessage`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': 'window-local-random-uuid',
        },
        body: '{}',
      }
    );
    expect(rpcRes.status).toBe(200);
    expect(await rpcRes.json()).toEqual({
      commitMessage: { commitMessageSummary: 'feat: test commit' },
    });
    expect(upstream.receivedRequests.at(-1)?.csrf).toBe(realHubCsrf);
    expect(upstream.receivedRequests.at(-1)?.host).toBe(`127.0.0.1:${upstream.port}`);

    // 3. Positive: Same-origin webview request rewrites Origin for upstream & ACAO back to caller
    const webviewRes = await fetch(
      `http://127.0.0.1:${listenPort}/exa.language_server_pb.LanguageServerService/GenerateCommitMessage`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${listenPort}`,
          'x-codeium-csrf-token': 'webview-csrf',
        },
        body: '{}',
      }
    );
    expect(webviewRes.status).toBe(200);
    expect(webviewRes.headers.get('access-control-allow-origin')).toBe(
      `http://127.0.0.1:${listenPort}`
    );
    expect(upstream.receivedRequests.at(-1)?.origin).toBe(`http://127.0.0.1:${upstream.port}`);

    // 4. Negative: High-privilege ConversationService is NEVER CSRF-bridged for unknown tokens
    const convForgedRes = await fetch(
      `http://127.0.0.1:${listenPort}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': 'window-local-random-uuid',
        },
        body: '{}',
      }
    );
    expect(convForgedRes.status).toBe(401);

    // 4b. Positive: Authentic hubCsrfToken passes straight through to ConversationService
    const convRealRes = await fetch(
      `http://127.0.0.1:${listenPort}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': realHubCsrf,
        },
        body: '{}',
      }
    );
    expect(convRealRes.status).toBe(200);

    // 4c. Negative: Missing CSRF header is NOT auto-injected -> upstream rejects with 401
    const noCsrfRes = await fetch(
      `http://127.0.0.1:${listenPort}/exa.language_server_pb.LanguageServerService/GenerateCommitMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }
    );
    expect(noCsrfRes.status).toBe(401);

    // 5. Negative: Cross-site browser Origin rejected with 403 before touching upstream
    const countBeforeEvil = upstream.receivedRequests.length;
    const evilOriginRes = await fetch(
      `http://127.0.0.1:${listenPort}/exa.language_server_pb.LanguageServerService/GenerateCommitMessage`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'x-codeium-csrf-token': 'forged',
        },
        body: '{}',
      }
    );
    expect(evilOriginRes.status).toBe(403);
    expect(upstream.receivedRequests.length).toBe(countBeforeEvil);

    // 6. Negative: DNS rebinding Host rejected with 403 before touching upstream
    const badHostRaw = await sendRawHttp(
      listenPort,
      `GET /healthz HTTP/1.1\r\nHost: evil.example:${listenPort}\r\nConnection: close\r\n\r\n`
    );
    expect(badHostRaw).toContain('403 Forbidden');
    expect(upstream.receivedRequests.length).toBe(countBeforeEvil);
  });

  it('tunnels WebSocket upgrades for allowed origins and blocks disallowed upgrade origins', async () => {
    const realHubCsrf = 'real-ws-csrf-7777';
    const upstream = await startMockHub(realHubCsrf);
    const listenPort = await allocateFreeLoopbackPort(upstream.port);

    const proxy = await startLoopbackProxy({
      listenPort,
      upstreamPort: upstream.port,
      hubCsrfToken: realHubCsrf,
    });
    cleanups.push(() => proxy.close());

    // Negative: disallowed Origin on upgrade -> 403
    const blockedWs = await sendRawHttp(
      listenPort,
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${listenPort}\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
    );
    expect(blockedWs).toContain('403 Forbidden');

    // Positive: allowed Origin on upgrade -> 101 + bidirectional echo
    const echoed = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: listenPort }, () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${listenPort}\r\nOrigin: http://127.0.0.1:${listenPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
        );
      });
      let buf = '';
      let sentPing = false;
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        buf += chunk;
        if (!sentPing && buf.includes('101 Switching Protocols')) {
          sentPing = true;
          sock.write('ping-agy');
        }
        if (buf.includes('echo:ping-agy')) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on('error', reject);
    });
    expect(echoed).toContain('101 Switching Protocols');
    expect(echoed).toContain('echo:ping-agy');
  });
});
