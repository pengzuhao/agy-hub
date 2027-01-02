import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { normalizeDirPath } from '../core/config.js';
import { uriToLocalPath } from '../core/workspace-scanner.js';

const gunzipAsync = promisify(zlib.gunzip);
const gzipAsync = promisify(zlib.gzip);

export interface LoopbackProxyOptions {
  listenPort: number;
  upstreamPort: number;
  hubCsrfToken: string;
  /** Returns whether per-window notification isolation is enabled (default true). */
  isWorkspaceIsolationEnabled?: () => boolean;
  /** Returns currently open IDE window workspace directories (for nested/orphan disambiguation). */
  getActiveWindowDirs?: () => Promise<string[]>;
  /** Called whenever a /main.js bundle is fetched and evaluated for the notification guard patch. */
  onMainJsPatchStatus?: (info: { patched: boolean; url: string }) => void;
  /** Handles local Streamable HTTP MCP mux endpoints (`/__agy_hub__/mcp/<serverId>`). */
  handleMcpMuxRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    serverId: string
  ) => Promise<void> | void;
  onError?: (message: string) => void;
}

export interface LoopbackProxyHandle {
  listenPort: number;
  upstreamPort: number;
  getNotificationGuardStatus: () => { patched: boolean | null; url: string | null };
  close: () => Promise<void>;
}

export interface NotificationOwnershipDecision {
  allow: boolean;
  reason: string;
}

interface TrajectoryEntry {
  workspaces: string[];
  parentId?: string;
  rootId?: string;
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

const VSCODE_ORIGIN_RE = /^vscode-(?:webview|file):\/\/[a-z0-9._-]+$/;

/**
 * Strict Origin header validation to block cross-site browser requests (including
 * empty `Origin:` and sandboxed `Origin: null` iframes) while allowing local IDE
 * webviews and same-origin UI. Node.js RPC clients (e.g. Antigravity IDE extension
 * host) omit Origin altogether (`undefined`).
 */
export function isAllowedOrigin(
  originHeader: string | undefined,
  listenPort: number
): boolean {
  if (originHeader === undefined) return true;
  const normalized = originHeader.trim().toLowerCase();
  if (!normalized || normalized === 'null') return false;
  if (
    normalized === `http://127.0.0.1:${listenPort}` ||
    normalized === `http://localhost:${listenPort}` ||
    normalized === `http://[::1]:${listenPort}`
  ) {
    return true;
  }
  if (VSCODE_ORIGIN_RE.test(normalized)) {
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
  const rawPath = rawUrl.split(/[?#]/, 1)[0] ?? '';
  if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('%2e') || rawPath.includes('%2E')) {
    return false;
  }
  return BRIDGEABLE_RPC_PATH_RE.test(rawPath);
}

function isPathInsideOrEqual(childPath: string, parentPath: string): boolean {
  if (childPath === parentPath) return true;
  if (parentPath === '/') return childPath.startsWith('/');
  return childPath.startsWith(`${parentPath}/`);
}

/**
 * Pure decision helper: determines whether a notification for `cascadeWorkspaces`
 * should pop up inside an IDE window opened on `windowWorkspace`.
 *
 * Rules:
 * - Exact workspace match -> allow.
 * - Parent window match (e.g. `/devops` for `/devops/agy-pet`) -> allow ONLY if no more
 *   specific open window (e.g. `/devops/agy-pet`) is already active in `activeWindowDirs`.
 * - Non-matching workspace -> suppress when another window owns it or when `activeWindowDirs`
 *   is empty; if NO open window owns it (e.g. background CLI conversation), allow only on
 *   the first sorted active window so at most one window notifies instead of all windows.
 */
export function evaluateNotificationOwnership(options: {
  cascadeWorkspaces: string[];
  windowWorkspace: string | null;
  activeWindowDirs: string[];
}): NotificationOwnershipDecision {
  const windowDir = options.windowWorkspace ? uriToLocalPath(options.windowWorkspace) : null;
  if (!windowDir) {
    return { allow: true, reason: 'no-window-workspace' };
  }

  const cascadeDirs = options.cascadeWorkspaces
    .map((w) => uriToLocalPath(w))
    .filter((p): p is string => Boolean(p));

  if (cascadeDirs.length === 0) {
    return { allow: true, reason: 'no-cascade-workspace' };
  }

  const normalizedActive = Array.from(
    new Set(
      options.activeWindowDirs
        .map((d) => uriToLocalPath(d) ?? (d.startsWith('/') ? normalizeDirPath(d) : null))
        .filter((p): p is string => Boolean(p))
    )
  ).sort();

  // 1. Exact workspace match always wins
  if (cascadeDirs.some((cd) => cd === windowDir)) {
    return { allow: true, reason: 'exact-match' };
  }

  // 2. Ancestor window match (e.g. window on /devops, conversation on /devops/agy-pet)
  const matchedSubdirs = cascadeDirs.filter((cd) => isPathInsideOrEqual(cd, windowDir));
  if (matchedSubdirs.length > 0) {
    const allCoveredByMoreSpecificWindow = matchedSubdirs.every((cd) =>
      normalizedActive.some(
        (otherDir) =>
          otherDir !== windowDir &&
          otherDir.length > windowDir.length &&
          isPathInsideOrEqual(cd, otherDir)
      )
    );
    if (allCoveredByMoreSpecificWindow) {
      return { allow: false, reason: 'more-specific-window-open' };
    }
    return { allow: true, reason: 'ancestor-match' };
  }

  // 3. Conversation belongs to another workspace; check if any open window owns it
  if (normalizedActive.length > 0) {
    const anyWindowOwnsCascade = cascadeDirs.some((cd) =>
      normalizedActive.some((dir) => isPathInsideOrEqual(cd, dir))
    );
    if (!anyWindowOwnsCascade) {
      // Orphan/CLI conversation with no matching open window: elect a single deterministic window
      if (normalizedActive[0] === windowDir) {
        return { allow: true, reason: 'orphan-elected-window' };
      }
      return { allow: false, reason: 'orphan-suppressed-other-window' };
    }
  }

  return { allow: false, reason: 'workspace-mismatch' };
}

const PARENT_POST_MESSAGE_RE =
  /window\.parent\.postMessage\(\{\.\.\.([\w$]+),source:"antigravity-iframe"\},"\*"\)/;

/**
 * Patches only the single `source:"antigravity-iframe"` bridge call in `main.js`
 * to delegate through `window.__AGY_HUB_POST_PARENT__` when present.
 * Behavior is 100% identical to original code whenever the guard hook is absent.
 */
export function patchMainJsForNotificationGuard(source: string): {
  code: string;
  patched: boolean;
} {
  if (!PARENT_POST_MESSAGE_RE.test(source)) {
    return { code: source, patched: false };
  }
  const code = source.replace(
    PARENT_POST_MESSAGE_RE,
    '(window.__AGY_HUB_POST_PARENT__?window.__AGY_HUB_POST_PARENT__({...$1,source:"antigravity-iframe"},"*"):window.parent.postMessage({...$1,source:"antigravity-iframe"},"*"))'
  );
  return { code, patched: true };
}

/**
 * Compact inline script injected into IDE sidebar webview HTML (`extensionView=true&workspaceUri=...`)
 * when workspace isolation is enabled. Intercepts ONLY `ExtensionApi/ShowBrowserNotification`
 * postMessage RPCs and suppresses notifications belonging to other workspaces without affecting
 * sound playback or any other extension RPC.
 */
export function buildNotificationGuardScript(): string {
  return `<script data-agy-hub-guard="1">(function(){try{var p=new URLSearchParams(window.location.search);if(p.get("extensionView")!=="true")return;var ws=p.get("workspaceUri")||p.get("ws")||"";if(!ws)return;window.__AGY_HUB_POST_PARENT__=function(msg,targetOrigin){try{if(msg&&msg.type==="postmessage-rpc"&&msg.channel==="agy-ext-extension-api"&&typeof msg.rpcPath==="string"&&msg.rpcPath.endsWith("/ShowBrowserNotification")){var cid=(msg.payload&&msg.payload.payload&&msg.payload.payload.cascadeId)||(msg.payload&&msg.payload.cascadeId)||"";if(cid){var reqId=msg.requestId,rpcPath=msg.rpcPath,ch=msg.channel;fetch("/__agy_hub__/should-notify?cascadeId="+encodeURIComponent(cid)+"&workspaceUri="+encodeURIComponent(ws),{credentials:"same-origin"}).then(function(r){return r.ok?r.json():{allow:true};}).then(function(res){if(res&&res.allow===false){window.postMessage({type:"postmessage-rpc",channel:ch,requestId:reqId,rpcPath:rpcPath,payload:{},source:"antigravity-extension",error:false},window.location.origin);return;}window.parent.postMessage(msg,targetOrigin);}).catch(function(){window.parent.postMessage(msg,targetOrigin);});return;}}}catch(_){}window.parent.postMessage(msg,targetOrigin);};}catch(_){}})();</script>`;
}

export function injectNotificationGuardIntoHtml(html: string): string {
  const script = buildNotificationGuardScript();
  if (html.includes('</head>')) {
    return html.replace('</head>', `${script}\n</head>`);
  }
  return `${script}\n${html}`;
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

function isIdeExtensionRootHtmlRequest(req: http.IncomingMessage): boolean {
  if ((req.method || 'GET').toUpperCase() !== 'GET') return false;
  try {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsed.pathname !== '/' && parsed.pathname !== '/index.html') return false;
    return (
      parsed.searchParams.get('extensionView') === 'true' &&
      Boolean(parsed.searchParams.get('workspaceUri') || parsed.searchParams.get('ws'))
    );
  } catch {
    return false;
  }
}

function isMainJsBundleRequest(req: http.IncomingMessage): boolean {
  if ((req.method || 'GET').toUpperCase() !== 'GET') return false;
  try {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    return parsed.pathname === '/main.js';
  } catch {
    return false;
  }
}

function collectStreamBuffer(stream: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function appendEtagSuffix(etag: string | undefined, suffix: string): string | undefined {
  if (!etag) return undefined;
  if (etag.endsWith('"')) {
    return `${etag.slice(0, -1)}${suffix}"`;
  }
  return `${etag}${suffix}`;
}

/**
 * Starts a local-only (127.0.0.1) HTTP/1.1 + WebSocket reverse proxy in front of
 * the internal `agy --hub` process so Antigravity IDE windows can use a clean
 * fragment-free `antigravity.serverUrl` (`http://127.0.0.1:<listenPort>`) for
 * Webview UI, Generate Commit Message, Inline Completion RPCs, and workspace-scoped
 * desktop notifications simultaneously.
 */
export async function startLoopbackProxy(
  options: LoopbackProxyOptions
): Promise<LoopbackProxyHandle> {
  const {
    listenPort,
    upstreamPort,
    hubCsrfToken,
    isWorkspaceIsolationEnabled = () => true,
    getActiveWindowDirs = async () => [],
    onMainJsPatchStatus,
    handleMcpMuxRequest,
    onError,
  } = options;
  const activeSockets = new Set<net.Socket>();
  let notificationGuardPatched: boolean | null = null;
  let lastMainJsUrl: string | null = null;

  // Bounded short-TTL cache of cascadeId -> workspace URIs from GetAllCascadeTrajectories
  let trajectoryCache = new Map<string, TrajectoryEntry>();
  let trajectoryCacheUpdatedAt = 0;
  let trajectoryFetchInFlight: Promise<Map<string, TrajectoryEntry>> | null = null;
  const TRAJECTORY_CACHE_TTL_MS = 2500;

  // Bounded cache (max 2 versioned URLs) of patched main.js buffers + in-flight coalescing
  interface PatchedMainJsEntry {
    raw: Buffer;
    gzipped: Buffer;
    etag?: string;
    contentType: string;
    cacheControl?: string;
    upstreamAcao?: string;
  }
  const patchedMainJsCache = new Map<string, PatchedMainJsEntry>();
  const patchedMainJsInFlight = new Map<
    string,
    Promise<
      | { kind: 'ok'; entry: PatchedMainJsEntry }
      | { kind: 'passthrough'; status: number; headers: http.IncomingHttpHeaders; body: Buffer }
    >
  >();
  const PATCHED_ETAG_SUFFIX = '-agyhub1';

  const fetchTrajectories = async (forceRefresh: boolean): Promise<Map<string, TrajectoryEntry>> => {
    const now = Date.now();
    if (!forceRefresh && now - trajectoryCacheUpdatedAt < TRAJECTORY_CACHE_TTL_MS && trajectoryCache.size > 0) {
      return trajectoryCache;
    }
    if (trajectoryFetchInFlight) return trajectoryFetchInFlight;

    trajectoryFetchInFlight = (async () => {
      try {
        const res = await fetch(
          `http://127.0.0.1:${upstreamPort}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-codeium-csrf-token': hubCsrfToken,
            },
            body: '{}',
            signal: AbortSignal.timeout(2500),
          }
        );
        if (!res.ok) return trajectoryCache;
        const data = (await res.json()) as {
          trajectorySummaries?: Record<
            string,
            {
              workspaces?: Array<{ workspaceFolderAbsoluteUri?: string }>;
              trajectoryMetadata?: {
                parentConversationId?: string;
                rootConversationId?: string;
              };
            }
          >;
        };
        const next = new Map<string, TrajectoryEntry>();
        const summaries = data.trajectorySummaries ?? {};
        for (const [id, item] of Object.entries(summaries)) {
          const workspaces = Array.isArray(item?.workspaces)
            ? item.workspaces
                .map((w) => w?.workspaceFolderAbsoluteUri)
                .filter((u): u is string => typeof u === 'string' && u.length > 0)
            : [];
          next.set(id, {
            workspaces,
            parentId: item?.trajectoryMetadata?.parentConversationId,
            rootId: item?.trajectoryMetadata?.rootConversationId,
          });
        }
        trajectoryCache = next;
        trajectoryCacheUpdatedAt = Date.now();
        return trajectoryCache;
      } catch {
        return trajectoryCache;
      } finally {
        trajectoryFetchInFlight = null;
      }
    })();

    return trajectoryFetchInFlight;
  };

  const resolveCascadeWorkspaces = async (cascadeId: string): Promise<string[]> => {
    let map = await fetchTrajectories(false);
    if (!map.has(cascadeId)) {
      map = await fetchTrajectories(true);
    }
    const visited = new Set<string>();
    let currentId: string | undefined = cascadeId;
    for (let depth = 0; depth < 5 && currentId; depth++) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const entry = map.get(currentId);
      if (!entry) break;
      if (entry.workspaces.length > 0) return entry.workspaces;
      currentId = entry.parentId || entry.rootId;
    }
    return [];
  };

  const handleShouldNotify = async (
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse
  ): Promise<void> => {
    try {
      const parsed = new URL(clientReq.url || '/', 'http://127.0.0.1');
      if (!isWorkspaceIsolationEnabled()) {
        clientRes.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        clientRes.end(JSON.stringify({ allow: true, reason: 'isolation-disabled' }));
        return;
      }

      const cascadeId = parsed.searchParams.get('cascadeId')?.trim() || '';
      const workspaceUri = parsed.searchParams.get('workspaceUri')?.trim() || null;
      if (!cascadeId || !workspaceUri) {
        clientRes.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        clientRes.end(JSON.stringify({ allow: true, reason: 'missing-params' }));
        return;
      }

      const [cascadeWorkspaces, activeWindowDirs] = await Promise.all([
        resolveCascadeWorkspaces(cascadeId),
        getActiveWindowDirs().catch(() => []),
      ]);

      const decision = evaluateNotificationOwnership({
        cascadeWorkspaces,
        windowWorkspace: workspaceUri,
        activeWindowDirs,
      });

      clientRes.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      clientRes.end(JSON.stringify(decision));
    } catch {
      clientRes.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      clientRes.end(JSON.stringify({ allow: true, reason: 'error-fallback' }));
    }
  };

  const sendCachedMainJs = (
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    entry: PatchedMainJsEntry,
    callerOrigin: string | undefined
  ): void => {
    if (entry.etag && clientReq.headers['if-none-match'] === entry.etag) {
      clientRes.writeHead(304, { ETag: entry.etag });
      clientRes.end();
      return;
    }
    const acceptsGzip = String(clientReq.headers['accept-encoding'] || '')
      .toLowerCase()
      .includes('gzip');
    const body = acceptsGzip ? entry.gzipped : entry.raw;
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': entry.contentType,
      'Content-Length': String(body.byteLength),
      Vary: 'Accept-Encoding',
    };
    if (entry.cacheControl) headers['Cache-Control'] = entry.cacheControl;
    if (acceptsGzip) headers['Content-Encoding'] = 'gzip';
    if (entry.etag) headers.ETag = entry.etag;
    if (entry.upstreamAcao) {
      headers['Access-Control-Allow-Origin'] =
        callerOrigin && isSameLoopbackOrigin(entry.upstreamAcao, upstreamPort)
          ? callerOrigin
          : entry.upstreamAcao;
    }
    clientRes.writeHead(200, headers);
    clientRes.end(body);
  };

  const fetchAndPatchMainJs = (
    cacheKey: string,
    incomingHeaders: http.IncomingHttpHeaders
  ): Promise<
    | { kind: 'ok'; entry: PatchedMainJsEntry }
    | { kind: 'passthrough'; status: number; headers: http.IncomingHttpHeaders; body: Buffer }
  > => {
    const existing = patchedMainJsInFlight.get(cacheKey);
    if (existing) return existing;

    const task = new Promise<
      | { kind: 'ok'; entry: PatchedMainJsEntry }
      | { kind: 'passthrough'; status: number; headers: http.IncomingHttpHeaders; body: Buffer }
    >((resolve, reject) => {
      const forwardedHeaders = buildUpstreamHeaders(
        incomingHeaders,
        listenPort,
        upstreamPort,
        hubCsrfToken,
        { requestUrl: cacheKey }
      );
      delete forwardedHeaders['if-none-match'];
      delete forwardedHeaders['if-modified-since'];
      forwardedHeaders['accept-encoding'] = 'gzip, identity';

      const upstreamReq = http.request(
        {
          hostname: '127.0.0.1',
          port: upstreamPort,
          method: 'GET',
          path: cacheKey,
          headers: forwardedHeaders,
          agent: false,
          timeout: 15000,
        },
        (upstreamRes) => {
          void (async () => {
            try {
              const rawBuf = await collectStreamBuffer(upstreamRes);
              const status = upstreamRes.statusCode ?? 502;
              if (status !== 200) {
                resolve({
                  kind: 'passthrough',
                  status,
                  headers: upstreamRes.headers,
                  body: rawBuf,
                });
                return;
              }

              const encoding = String(upstreamRes.headers['content-encoding'] || '').toLowerCase();
              const plainBuf = encoding === 'gzip' ? await gunzipAsync(rawBuf) : rawBuf;
              const plainText = plainBuf.toString('utf8');
              const { code, patched } = patchMainJsForNotificationGuard(plainText);
              notificationGuardPatched = patched;
              lastMainJsUrl = cacheKey;
              onMainJsPatchStatus?.({ patched, url: cacheKey });
              if (!patched) {
                onError?.(
                  `main.js notification guard pattern did not match (${cacheKey}); per-window notification isolation may be inactive.`
                );
              }
              const finalRaw = patched ? Buffer.from(code, 'utf8') : plainBuf;
              const finalGzipped = patched
                ? await gzipAsync(finalRaw)
                : encoding === 'gzip'
                  ? rawBuf
                  : await gzipAsync(finalRaw);
              const contentType =
                typeof upstreamRes.headers['content-type'] === 'string'
                  ? upstreamRes.headers['content-type']
                  : 'text/javascript; charset=utf-8';
              const upstreamEtag =
                typeof upstreamRes.headers.etag === 'string'
                  ? upstreamRes.headers.etag
                  : undefined;
              const finalEtag = patched
                ? appendEtagSuffix(upstreamEtag, PATCHED_ETAG_SUFFIX)
                : upstreamEtag;
              const cacheControl =
                typeof upstreamRes.headers['cache-control'] === 'string'
                  ? upstreamRes.headers['cache-control']
                  : undefined;
              const upstreamAcao =
                typeof upstreamRes.headers['access-control-allow-origin'] === 'string'
                  ? upstreamRes.headers['access-control-allow-origin']
                  : undefined;

              const entry: PatchedMainJsEntry = {
                raw: finalRaw,
                gzipped: finalGzipped,
                etag: finalEtag,
                contentType,
                cacheControl,
                upstreamAcao,
              };

              if (patchedMainJsCache.size >= 2) {
                const oldestKey = patchedMainJsCache.keys().next().value;
                if (oldestKey !== undefined) patchedMainJsCache.delete(oldestKey);
              }
              patchedMainJsCache.set(cacheKey, entry);
              resolve({ kind: 'ok', entry });
            } catch (err) {
              reject(err);
            }
          })();
        }
      );

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream timeout fetching main.js'));
      });
      upstreamReq.on('error', reject);
      upstreamReq.end();
    }).finally(() => {
      patchedMainJsInFlight.delete(cacheKey);
    });

    patchedMainJsInFlight.set(cacheKey, task);
    return task;
  };

  const handlePatchedMainJs = async (
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    callerOrigin: string | undefined
  ): Promise<void> => {
    const cacheKey = clientReq.url || '/main.js';
    const cached = patchedMainJsCache.get(cacheKey);
    if (cached) {
      sendCachedMainJs(clientReq, clientRes, cached, callerOrigin);
      return;
    }

    try {
      const result = await fetchAndPatchMainJs(cacheKey, clientReq.headers);
      if (clientRes.destroyed || clientRes.writableEnded) return;
      if (result.kind === 'passthrough') {
        const resHeaders = rewriteResponseHeaders(
          result.headers,
          listenPort,
          upstreamPort,
          callerOrigin
        );
        clientRes.writeHead(result.status, resHeaders);
        clientRes.end(result.body);
        return;
      }
      sendCachedMainJs(clientReq, clientRes, result.entry, callerOrigin);
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException)?.code;
      onError?.(`Failed patching main.js: ${err instanceof Error ? err.message : String(err)}`);
      if (!clientRes.headersSent && !clientRes.destroyed) {
        clientRes.writeHead(errCode === 'ECONNREFUSED' ? 503 : 502, {
          'Content-Type': 'application/json',
        });
        clientRes.end(
          JSON.stringify({
            code: 'unavailable',
            message: err instanceof Error ? err.message : 'proxy error',
          })
        );
      } else if (!clientRes.destroyed) {
        clientRes.destroy();
      }
    }
  };

  const handleIdeRootHtml = (
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    callerOrigin: string | undefined
  ): void => {
    const forwardedHeaders = buildUpstreamHeaders(
      clientReq.headers,
      listenPort,
      upstreamPort,
      hubCsrfToken,
      { requestUrl: clientReq.url }
    );
    delete forwardedHeaders['if-none-match'];
    delete forwardedHeaders['if-modified-since'];
    forwardedHeaders['accept-encoding'] = 'identity';

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        method: 'GET',
        path: clientReq.url || '/',
        headers: forwardedHeaders,
        agent: false,
        timeout: 15000,
      },
      (upstreamRes) => {
        void (async () => {
          try {
            const rawBuf = await collectStreamBuffer(upstreamRes);
            if (clientRes.destroyed || clientRes.writableEnded) return;
            const status = upstreamRes.statusCode ?? 502;
            const outHeaders = rewriteResponseHeaders(
              upstreamRes.headers,
              listenPort,
              upstreamPort,
              callerOrigin
            );
            const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();

            if (status === 200 && contentType.includes('text/html')) {
              const encoding = String(upstreamRes.headers['content-encoding'] || '').toLowerCase();
              const html = (encoding === 'gzip' ? await gunzipAsync(rawBuf) : rawBuf).toString('utf8');
              const injected = Buffer.from(injectNotificationGuardIntoHtml(html), 'utf8');
              delete outHeaders['transfer-encoding'];
              delete outHeaders['content-encoding'];
              delete outHeaders.etag;
              delete outHeaders['last-modified'];
              outHeaders['cache-control'] = 'no-store';
              outHeaders['content-length'] = String(injected.byteLength);
              clientRes.writeHead(200, outHeaders);
              clientRes.end(injected);
              return;
            }

            clientRes.writeHead(status, outHeaders);
            clientRes.end(rawBuf);
          } catch (err) {
            onError?.(
              `Failed injecting notification guard: ${err instanceof Error ? err.message : String(err)}`
            );
            if (!clientRes.headersSent && !clientRes.destroyed) {
              clientRes.writeHead(502, { 'Content-Type': 'application/json' });
              clientRes.end(JSON.stringify({ code: 'unavailable', message: 'proxy error' }));
            } else if (!clientRes.destroyed) {
              clientRes.destroy();
            }
          }
        })();
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream timeout fetching IDE HTML'));
    });
    upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
      if (!clientRes.headersSent && !clientRes.destroyed) {
        clientRes.writeHead(err.code === 'ECONNREFUSED' ? 503 : 502, {
          'Content-Type': 'application/json',
        });
        clientRes.end(JSON.stringify({ code: 'unavailable', message: err.message }));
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
    upstreamReq.end();
  };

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

    // Internal loopback helper for workspace-scoped notification filtering
    const reqUrl = clientReq.url || '';
    if (
      (clientReq.method || 'GET').toUpperCase() === 'GET' &&
      (reqUrl === '/__agy_hub__/should-notify' || reqUrl.startsWith('/__agy_hub__/should-notify?'))
    ) {
      void handleShouldNotify(clientReq, clientRes);
      return;
    }

    // Internal loopback Streamable HTTP MCP multiplexer endpoints (`/__agy_hub__/mcp/<serverId>`)
    if (reqUrl.startsWith('/__agy_hub__/mcp/')) {
      const pathOnly = reqUrl.split(/[?#]/, 1)[0] ?? '';
      const serverId = pathOnly.slice('/__agy_hub__/mcp/'.length).replace(/\/+$/, '');
      if (!/^[A-Za-z0-9._-]+$/.test(serverId)) {
        clientRes.writeHead(400, { 'Content-Type': 'application/json' });
        clientRes.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32600, message: 'Invalid MCP server id' },
            id: null,
          })
        );
        return;
      }
      if (!handleMcpMuxRequest) {
        clientRes.writeHead(404, { 'Content-Type': 'application/json' });
        clientRes.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'MCP mux is not enabled on this proxy' },
            id: null,
          })
        );
        return;
      }
      Promise.resolve(handleMcpMuxRequest(clientReq, clientRes, serverId)).catch((err) => {
        onError?.(
          `[mcp-mux] unhandled error for "${serverId}": ${err instanceof Error ? err.message : String(err)}`
        );
        if (!clientRes.headersSent && !clientRes.destroyed) {
          clientRes.writeHead(500, { 'Content-Type': 'application/json' });
          clientRes.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal MCP mux error' },
              id: null,
            })
          );
        } else if (!clientRes.destroyed) {
          clientRes.destroy();
        }
      });
      return;
    }

    // Workspace notification guard injection (active only when isolateByWorkspace=true)
    if (isWorkspaceIsolationEnabled()) {
      if (isIdeExtensionRootHtmlRequest(clientReq)) {
        handleIdeRootHtml(clientReq, clientRes, callerOrigin);
        return;
      }
      if (isMainJsBundleRequest(clientReq)) {
        void handlePatchedMainJs(clientReq, clientRes, callerOrigin);
        return;
      }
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
        upstreamRes.on('error', (err) => {
          onError?.(`Upstream response stream error: ${err.message}`);
          if (!clientRes.destroyed) clientRes.destroy();
        });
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
      if (!clientRes.headersSent && !clientRes.destroyed) {
        const statusCode = err.code === 'ECONNREFUSED' ? 503 : 502;
        clientRes.writeHead(statusCode, { 'Content-Type': 'application/json' });
        clientRes.end(
          JSON.stringify({
            code: 'unavailable',
            message: `AGY Hub upstream unavailable (${err.code ?? err.message})`,
          })
        );
      } else if (!clientRes.destroyed) {
        clientRes.destroy();
      }
    });

    clientReq.on('error', () => {
      upstreamReq.destroy();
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

    const upgradeMethod = clientReq.method || 'GET';
    const upgradeUrl = clientReq.url || '/';
    if (/[\r\n]/.test(upgradeMethod) || /[\r\n]/.test(upgradeUrl)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const forwardedHeaders = buildUpstreamHeaders(
      clientReq.headers,
      listenPort,
      upstreamPort,
      hubCsrfToken,
      { preserveUpgrade: true, requestUrl: upgradeUrl }
    );

    const upstreamSocket = net.connect({ host: '127.0.0.1', port: upstreamPort }, () => {
      if (clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      const reqLines: string[] = [
        `${upgradeMethod} ${upgradeUrl} HTTP/${clientReq.httpVersion || '1.1'}`,
      ];
      for (const [k, v] of Object.entries(forwardedHeaders)) {
        if (v === undefined) continue;
        if (/[\r\n]/.test(k)) continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            if (!/[\r\n]/.test(String(item))) reqLines.push(`${k}: ${item}`);
          }
        } else if (!/[\r\n]/.test(String(v))) {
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
    getNotificationGuardStatus: () => ({
      patched: notificationGuardPatched,
      url: lastMainJsUrl,
    }),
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
