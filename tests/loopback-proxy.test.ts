import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allocateFreeLoopbackPort,
  evaluateNotificationOwnership,
  isAllowedLoopbackHost,
  isAllowedOrigin,
  isCsrfBridgeAllowedPath,
  patchMainJsForNotificationGuard,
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

    if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
      if (csrf !== expectedCsrf) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated', message: 'invalid CSRF token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          trajectorySummaries: {
            'c-repo-a': {
              workspaces: [{ workspaceFolderAbsoluteUri: 'file:///tmp/devops/repo-a' }],
            },
            'c-subagent': {
              workspaces: [],
              trajectoryMetadata: { parentConversationId: 'c-repo-a' },
            },
            'c-orphan': {
              workspaces: [{ workspaceFolderAbsoluteUri: 'file:///tmp/other/closed-repo' }],
            },
          },
        })
      );
      return;
    }

    if (req.url?.startsWith('/main.js')) {
      const sampleBundle =
        'function AKe(){return Tie(b=>{window.parent.postMessage({...b,source:"antigravity-iframe"},"*")},()=>{});}';
      const gz = zlib.gzipSync(Buffer.from(sampleBundle, 'utf8'));
      const headers: http.OutgoingHttpHeaders = {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'public, max-age=600',
        ETag: '"abc123"',
      };
      if (typeof req.headers.origin === 'string') {
        headers['Access-Control-Allow-Origin'] = req.headers.origin;
      }
      res.writeHead(200, headers);
      res.end(gz);
      return;
    }

    if (req.url === '/reset-mid-stream') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
      res.write('partial');
      setTimeout(() => {
        res.socket?.destroy();
      }, 10);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      ETag: '"orig-html-etag"',
    });
    res.end('<html><head><title>Antigravity</title></head><body>hub</body></html>');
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
    expect(isAllowedOrigin('vscode-file://vscode-app', 4400)).toBe(true);
    expect(isAllowedOrigin('', 4400)).toBe(false);
    expect(isAllowedOrigin('   ', 4400)).toBe(false);
    expect(isAllowedOrigin('null', 4400)).toBe(false);
    expect(isAllowedOrigin('vscode-webview://evil.example/path', 4400)).toBe(false);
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

  it('evaluates workspace notification ownership accurately including nested and orphan windows', () => {
    // Exact match
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/devops/agy-pet'],
        windowWorkspace: 'file:///tmp/devops/agy-pet',
        activeWindowDirs: ['/tmp/devops/agy-pet', '/tmp/devops/mymacs'],
      })
    ).toEqual({ allow: true, reason: 'exact-match' });

    // Unrelated repo suppressed
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/devops/agy-pet'],
        windowWorkspace: 'file:///tmp/devops/mymacs',
        activeWindowDirs: ['/tmp/devops/agy-pet', '/tmp/devops/mymacs'],
      })
    ).toEqual({ allow: false, reason: 'workspace-mismatch' });

    // Parent window (/tmp/devops) suppressed when child window (/tmp/devops/agy-pet) is open
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/devops/agy-pet'],
        windowWorkspace: 'file:///tmp/devops',
        activeWindowDirs: ['/tmp/devops', '/tmp/devops/agy-pet'],
      })
    ).toEqual({ allow: false, reason: 'more-specific-window-open' });

    // Parent window allowed when child window is NOT open
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/devops/agy-pet'],
        windowWorkspace: 'file:///tmp/devops',
        activeWindowDirs: ['/tmp/devops', '/tmp/devops/mymacs'],
      })
    ).toEqual({ allow: true, reason: 'ancestor-match' });

    // Orphan/CLI conversation notifies only ONE elected active window
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/closed-repo'],
        windowWorkspace: 'file:///tmp/a-repo',
        activeWindowDirs: ['/tmp/b-repo', '/tmp/a-repo'],
      })
    ).toEqual({ allow: true, reason: 'orphan-elected-window' });

    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/closed-repo'],
        windowWorkspace: 'file:///tmp/b-repo',
        activeWindowDirs: ['/tmp/b-repo', '/tmp/a-repo'],
      })
    ).toEqual({ allow: false, reason: 'orphan-suppressed-other-window' });

    // Root "/" ancestor match works cleanly
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/devops/agy-pet'],
        windowWorkspace: 'file:///',
        activeWindowDirs: ['/'],
      })
    ).toEqual({ allow: true, reason: 'ancestor-match' });

    // Multi-workspace conversation: parent stays allowed when one subdir has no dedicated open window
    expect(
      evaluateNotificationOwnership({
        cascadeWorkspaces: ['file:///tmp/devops/agy-pet', 'file:///tmp/devops/unopened'],
        windowWorkspace: 'file:///tmp/devops',
        activeWindowDirs: ['/tmp/devops', '/tmp/devops/agy-pet'],
      })
    ).toEqual({ allow: true, reason: 'ancestor-match' });
  });

  it('injects notification guard for IDE webviews, patches main.js, and answers should-notify accurately', async () => {
    const realHubCsrf = 'real-notify-csrf-5555';
    const upstream = await startMockHub(realHubCsrf);
    const listenPort = await allocateFreeLoopbackPort(upstream.port);

    const proxy = await startLoopbackProxy({
      listenPort,
      upstreamPort: upstream.port,
      hubCsrfToken: realHubCsrf,
      isWorkspaceIsolationEnabled: () => true,
      getActiveWindowDirs: async () => ['/tmp/devops/repo-a', '/tmp/devops/repo-b'],
    });
    cleanups.push(() => proxy.close());

    // 1. IDE sidebar HTML request gets guard script injected, strips ETag, and sets Cache-Control: no-store
    const ideHtmlRes = await fetch(
      `http://127.0.0.1:${listenPort}/?extensionView=true&workspaceUri=${encodeURIComponent('file:///tmp/devops/repo-a')}`,
      { headers: { 'If-None-Match': '"orig-html-etag"' } }
    );
    expect(ideHtmlRes.status).toBe(200);
    expect(ideHtmlRes.headers.get('etag')).toBeNull();
    expect(ideHtmlRes.headers.get('cache-control')).toBe('no-store');
    const ideHtml = await ideHtmlRes.text();
    expect(ideHtml).toContain('data-agy-hub-guard="1"');
    expect(ideHtml).toContain('__AGY_HUB_POST_PARENT__');

    // 2. Ordinary browser GET / does NOT inject guard script
    const plainHtml = await (await fetch(`http://127.0.0.1:${listenPort}/`)).text();
    expect(plainHtml).not.toContain('data-agy-hub-guard="1"');

    // 3. Concurrent main.js requests coalesce to a single upstream fetch and preserve Cache-Control & ACAO
    const beforeMainJsCount = upstream.receivedRequests.filter((r) => r.url.startsWith('/main.js')).length;
    const [mainJsRes1, mainJsRes2] = await Promise.all([
      fetch(`http://127.0.0.1:${listenPort}/main.js?v=test1`, {
        headers: { Origin: `http://127.0.0.1:${listenPort}` },
      }),
      fetch(`http://127.0.0.1:${listenPort}/main.js?v=test1`, {
        headers: { Origin: `http://127.0.0.1:${listenPort}` },
      }),
    ]);
    const afterMainJsCount = upstream.receivedRequests.filter((r) => r.url.startsWith('/main.js')).length;
    expect(afterMainJsCount - beforeMainJsCount).toBe(1);
    expect(mainJsRes1.status).toBe(200);
    expect(mainJsRes2.status).toBe(200);
    expect(mainJsRes1.headers.get('etag')).toBe('"abc123-agyhub1"');
    expect(mainJsRes1.headers.get('cache-control')).toBe('public, max-age=600');
    expect(mainJsRes2.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${listenPort}`);
    const mainJsText = await mainJsRes1.text();
    expect(mainJsText).toContain('window.__AGY_HUB_POST_PARENT__');
    expect(patchMainJsForNotificationGuard('no match here').patched).toBe(false);

    // 3b. Prefix-similar path `/__agy_hub__/should-notify-extra` is NOT hijacked by should-notify
    const extraPathText = await (
      await fetch(`http://127.0.0.1:${listenPort}/__agy_hub__/should-notify-extra`)
    ).text();
    expect(extraPathText).toContain('<html>');

    // 3c. Abrupt upstream mid-stream reset does NOT crash the proxy
    await fetch(`http://127.0.0.1:${listenPort}/reset-mid-stream`).then((r) => r.text()).catch(() => {});
    const healthAfterReset = await fetch(`http://127.0.0.1:${listenPort}/healthz`);
    expect(healthAfterReset.status).toBe(200);

    // 4. should-notify allows matching workspace, blocks unrelated workspace, inherits parent for subagents
    const allowRes = await (
      await fetch(
        `http://127.0.0.1:${listenPort}/__agy_hub__/should-notify?cascadeId=c-repo-a&workspaceUri=${encodeURIComponent('file:///tmp/devops/repo-a')}`
      )
    ).json();
    expect(allowRes).toEqual({ allow: true, reason: 'exact-match' });

    const blockRes = await (
      await fetch(
        `http://127.0.0.1:${listenPort}/__agy_hub__/should-notify?cascadeId=c-repo-a&workspaceUri=${encodeURIComponent('file:///tmp/devops/repo-b')}`
      )
    ).json();
    expect(blockRes).toEqual({ allow: false, reason: 'workspace-mismatch' });

    const subagentAllow = await (
      await fetch(
        `http://127.0.0.1:${listenPort}/__agy_hub__/should-notify?cascadeId=c-subagent&workspaceUri=${encodeURIComponent('file:///tmp/devops/repo-a')}`
      )
    ).json();
    expect(subagentAllow).toEqual({ allow: true, reason: 'exact-match' });

    const subagentBlock = await (
      await fetch(
        `http://127.0.0.1:${listenPort}/__agy_hub__/should-notify?cascadeId=c-subagent&workspaceUri=${encodeURIComponent('file:///tmp/devops/repo-b')}`
      )
    ).json();
    expect(subagentBlock).toEqual({ allow: false, reason: 'workspace-mismatch' });

    // 5. Negative: should-notify rejects disallowed Origin with 403
    const evilNotify = await fetch(
      `http://127.0.0.1:${listenPort}/__agy_hub__/should-notify?cascadeId=c-repo-a&workspaceUri=file:///tmp/devops/repo-a`,
      { headers: { Origin: 'https://evil.example' } }
    );
    expect(evilNotify.status).toBe(403);
  });

  it('reports notificationGuardPatched status accurately for matched and unmatched main.js bundles', async () => {
    const matchedUpstream = await startMockHub('csrf-match');
    const matchedPort = await allocateFreeLoopbackPort(matchedUpstream.port);
    const matchEvents: Array<{ patched: boolean; url: string }> = [];
    const matchedProxy = await startLoopbackProxy({
      listenPort: matchedPort,
      upstreamPort: matchedUpstream.port,
      hubCsrfToken: 'csrf-match',
      onMainJsPatchStatus: (info) => matchEvents.push(info),
    });
    cleanups.push(() => matchedProxy.close());

    expect(matchedProxy.getNotificationGuardStatus()).toEqual({ patched: null, url: null });
    const resMatched = await fetch(`http://127.0.0.1:${matchedPort}/main.js?v=m1`);
    expect(resMatched.status).toBe(200);
    expect(matchEvents).toEqual([{ patched: true, url: '/main.js?v=m1' }]);
    expect(matchedProxy.getNotificationGuardStatus()).toEqual({
      patched: true,
      url: '/main.js?v=m1',
    });

    // Unmatched main.js upstream (simulates official agy bundle rename/change)
    const unmatchedServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/main.js')) {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end('console.log("changed bundle layout");');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    const unmatchedUpstreamPort = await new Promise<number>((resolve, reject) => {
      unmatchedServer.once('error', reject);
      unmatchedServer.listen(0, '127.0.0.1', () => {
        const addr = unmatchedServer.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('no address'));
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          unmatchedServer.closeAllConnections();
          unmatchedServer.close(() => resolve());
        })
    );

    const unmatchedPort = await allocateFreeLoopbackPort(unmatchedUpstreamPort);
    const missEvents: Array<{ patched: boolean; url: string }> = [];
    const missErrors: string[] = [];
    const unmatchedProxy = await startLoopbackProxy({
      listenPort: unmatchedPort,
      upstreamPort: unmatchedUpstreamPort,
      hubCsrfToken: 'csrf-miss',
      onMainJsPatchStatus: (info) => missEvents.push(info),
      onError: (msg) => missErrors.push(msg),
    });
    cleanups.push(() => unmatchedProxy.close());

    const resMiss = await fetch(`http://127.0.0.1:${unmatchedPort}/main.js?v=m2`);
    expect(resMiss.status).toBe(200);
    expect(missEvents).toEqual([{ patched: false, url: '/main.js?v=m2' }]);
    expect(unmatchedProxy.getNotificationGuardStatus()).toEqual({
      patched: false,
      url: '/main.js?v=m2',
    });
    expect(missErrors.some((m) => m.includes('did not match'))).toBe(true);
  });
});
