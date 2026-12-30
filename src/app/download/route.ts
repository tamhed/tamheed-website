import { after, NextRequest, NextResponse } from "next/server";
import { recordDownload } from "@/lib/analytics";
import { getAppConfig } from "@/lib/env";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Platform = "android" | "desktop";

const UPSTREAM_CONNECT_TIMEOUT_MS = 20_000;
const RESOLVE_TIMEOUT_MS = 8_000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min
const MAX_CACHE_TTL_MS = 40 * 60 * 1000; // 40 min
const EXPIRY_SAFETY_BUFFER_MS = 5 * 60 * 1000; // 5 min safety buffer
const MAX_CACHE_ENTRIES = 10;
const RANGE_HEADER_REGEX = /^\s*bytes=\d*-\d*(,\s*\d*-\d*)*\s*$/i;
const DOWNLOAD_CACHE_CONTROL =
  "public, max-age=300, s-maxage=0, must-revalidate, no-transform";

interface CachedResolvedUrl {
  targetUrl: string;
  expiresAt: number;
  isDirect: boolean;
}

const resolvedUrlCache = new Map<string, CachedResolvedUrl>();
const inFlightResolutions = new Map<string, Promise<CachedResolvedUrl | null>>();

function jsonError(message: string, status: number): NextResponse {
  return NextResponse.json(
    { error: message },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    }
  );
}

function sanitizeFilename(raw: string, fallback: string): string {
  const withoutPath = raw.split(/[\\/]/).pop() ?? "";
  let decoded = withoutPath;
  try {
    decoded = decodeURIComponent(withoutPath);
  } catch {
    decoded = withoutPath;
  }
  const cleaned = decoded
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "");

  return cleaned || fallback;
}

function getBasenameFromUrl(sourceUrl: string): string {
  try {
    const pathname = new URL(sourceUrl).pathname;
    const segments = pathname.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? "";
  } catch {
    return "";
  }
}

function resolveFilename(
  platform: Platform,
  configuredName: string,
  sourceUrl: string
): string {
  if (platform === "android") {
    const urlBase = getBasenameFromUrl(sourceUrl);
    const preferred =
      configuredName ||
      (urlBase.toLowerCase().endsWith(".apk") ? urlBase : "Tamheed.apk");
    const safe = sanitizeFilename(preferred, "Tamheed.apk");
    return safe.toLowerCase().endsWith(".apk") ? safe : `${safe}.apk`;
  }

  const urlBase = getBasenameFromUrl(sourceUrl);
  const preferred = configuredName || urlBase || "Tamheed-Desktop.zip";
  return sanitizeFilename(preferred, "Tamheed-Desktop.zip");
}

function resolveContentType(platform: Platform, filename: string): string {
  if (platform === "android") {
    return "application/vnd.android.package-archive";
  }

  const lower = filename.toLowerCase();
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  if (lower.endsWith(".msi")) return "application/x-msi";
  if (lower.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
  return "application/octet-stream";
}

function isGitHubApiOrWebHost(sourceUrl: string): boolean {
  try {
    const host = new URL(sourceUrl).hostname.toLowerCase();
    return host === "github.com" || host === "api.github.com";
  } catch {
    return false;
  }
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function parseSignedExpiryMs(targetUrl: string): number {
  const now = Date.now();
  const maxExpiry = now + MAX_CACHE_TTL_MS;

  try {
    const parsed = new URL(targetUrl);
    const candidates: number[] = [];

    for (const param of ["se", "ske"]) {
      const value = parsed.searchParams.get(param);
      if (!value) continue;
      const ts = Date.parse(value);
      if (Number.isFinite(ts) && ts > now) {
        candidates.push(ts - EXPIRY_SAFETY_BUFFER_MS);
      }
    }

    if (candidates.length > 0) {
      const earliest = Math.min(...candidates);
      if (earliest <= now) return 0;
      return Math.min(earliest, maxExpiry);
    }

    const jwt = parsed.searchParams.get("jwt");
    if (jwt) {
      const parts = jwt.split(".");
      if (parts.length === 3) {
        const payload = JSON.parse(
          Buffer.from(parts[1], "base64url").toString("utf8")
        ) as { exp?: number };
        if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
          const expMs = payload.exp * 1000 - EXPIRY_SAFETY_BUFFER_MS;
          if (expMs <= now) return 0;
          return Math.min(expMs, maxExpiry);
        }
      }
    }
  } catch {
    // Fall back to default TTL if query/JWT cannot be parsed
  }

  return now + DEFAULT_CACHE_TTL_MS;
}

function getCachedResolvedUrl(sourceUrl: string): CachedResolvedUrl | null {
  const entry = resolvedUrlCache.get(sourceUrl);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    resolvedUrlCache.delete(sourceUrl);
    return null;
  }
  return entry;
}

function setCachedResolvedUrl(sourceUrl: string, entry: CachedResolvedUrl): void {
  if (entry.expiresAt <= Date.now()) return;
  if (resolvedUrlCache.size >= MAX_CACHE_ENTRIES && !resolvedUrlCache.has(sourceUrl)) {
    const oldestKey = resolvedUrlCache.keys().next().value;
    if (oldestKey) resolvedUrlCache.delete(oldestKey);
  }
  resolvedUrlCache.set(sourceUrl, entry);
}

function shouldCountDownload(
  method: "GET" | "HEAD",
  status: number,
  rangeHeader: string | null
): boolean {
  if (method !== "GET") return false;
  if (status === 200) return true;
  if (status === 206 && rangeHeader && /^\s*bytes=0-/i.test(rangeHeader)) {
    return true;
  }
  return false;
}

async function cancelUpstreamBody(response: Response): Promise<void> {
  if (response.body) {
    try {
      await response.body.cancel();
    } catch {
      // Ignore cancel errors while cleaning up upstream responses
    }
  }
}

async function resolveDownloadTarget(
  sourceUrl: string,
  githubToken: string
): Promise<CachedResolvedUrl | null> {
  const existing = inFlightResolutions.get(sourceUrl);
  if (existing) return existing;

  const task = (async (): Promise<CachedResolvedUrl | null> => {
    const headers = new Headers({
      "User-Agent": "Tamheed-Download-Proxy/1.0",
      Accept: "*/*",
      "Accept-Encoding": "identity",
    });

    if (githubToken && isGitHubApiOrWebHost(sourceUrl)) {
      headers.set("Authorization", `Bearer ${githubToken}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Resolve timeout"));
    }, RESOLVE_TIMEOUT_MS);

    try {
      const response = await fetch(sourceUrl, {
        method: "HEAD",
        headers,
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
      });
      await cancelUpstreamBody(response);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return null;
        const resolved = new URL(location, sourceUrl).toString();
        if (!isHttpUrl(resolved)) return null;

        const entry: CachedResolvedUrl = {
          targetUrl: resolved,
          expiresAt: parseSignedExpiryMs(resolved),
          isDirect: false,
        };
        setCachedResolvedUrl(sourceUrl, entry);
        return entry;
      }

      if (response.status === 200) {
        const entry: CachedResolvedUrl = {
          targetUrl: sourceUrl,
          expiresAt: Date.now() + DEFAULT_CACHE_TTL_MS,
          isDirect: true,
        };
        setCachedResolvedUrl(sourceUrl, entry);
        return entry;
      }

      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      inFlightResolutions.delete(sourceUrl);
    }
  })();

  inFlightResolutions.set(sourceUrl, task);
  return task;
}

async function fetchUpstream(
  targetUrl: string,
  method: "GET" | "HEAD",
  baseHeaders: Headers,
  githubToken: string,
  clientSignal: AbortSignal
): Promise<{ response: Response; timedOut: boolean; aborted: boolean }> {
  const headers = new Headers(baseHeaders);
  if (githubToken && isGitHubApiOrWebHost(targetUrl)) {
    headers.set("Authorization", `Bearer ${githubToken}`);
  }

  const controller = new AbortController();
  let timedOut = false;

  const onClientAbort = () => {
    controller.abort(clientSignal.reason);
  };

  if (clientSignal.aborted) {
    return { response: new Response(null, { status: 499 }), timedOut: false, aborted: true };
  }
  clientSignal.addEventListener("abort", onClientAbort, { once: true });

  const connectTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Upstream connection timeout"));
  }, UPSTREAM_CONNECT_TIMEOUT_MS);

  try {
    const response = await fetch(targetUrl, {
      method,
      headers,
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal,
    });
    return { response, timedOut: false, aborted: false };
  } catch (error) {
    if (clientSignal.aborted && !timedOut) {
      return { response: new Response(null, { status: 499 }), timedOut: false, aborted: true };
    }
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      __timedOut: timedOut,
    });
  } finally {
    // Clear connection-only timeout immediately once response headers arrive
    // so multi-minute large file streams are never aborted mid-transfer.
    clearTimeout(connectTimer);
    clientSignal.removeEventListener("abort", onClientAbort);
  }
}

async function handleDownload(
  request: NextRequest,
  method: "GET" | "HEAD"
): Promise<Response> {
  const startedAt = Date.now();
  const rawPlatform = request.nextUrl.searchParams
    .get("platform")
    ?.trim()
    .toLowerCase();

  let platform: Platform;
  if (!rawPlatform || rawPlatform === "android") {
    platform = "android";
  } else if (rawPlatform === "desktop") {
    platform = "desktop";
  } else {
    return jsonError("Unsupported download platform.", 400);
  }

  const config = getAppConfig();
  const sourceUrl =
    platform === "android" ? config.androidAppUrl : config.desktopAppUrl;

  if (!sourceUrl) {
    console.error(
      `[download-proxy] Missing source URL env var for platform="${platform}"`
    );
    return jsonError("Download source is not configured.", 503);
  }

  const filename = resolveFilename(
    platform,
    platform === "android" ? config.androidFilename : config.desktopFilename,
    sourceUrl
  );
  const contentType = resolveContentType(platform, filename);

  const baseHeaders = new Headers({
    "User-Agent": "Tamheed-Download-Proxy/1.0",
    Accept: "application/octet-stream, */*",
    "Accept-Encoding": "identity",
  });

  const rangeHeader = request.headers.get("range");
  if (rangeHeader && RANGE_HEADER_REGEX.test(rangeHeader)) {
    baseHeaders.set("Range", rangeHeader);
  }

  for (const headerName of [
    "if-range",
    "if-none-match",
    "if-modified-since",
  ]) {
    const value = request.headers.get(headerName);
    if (value) {
      baseHeaders.set(headerName, value);
    }
  }

  if (request.signal.aborted) {
    return new Response(null, { status: 499 });
  }

  // Fast path: reuse cached signed asset URL to skip GitHub's 302 hop
  let cacheState: "hit" | "miss" | "bypass" = "bypass";
  let cachedEntry = getCachedResolvedUrl(sourceUrl);
  if (cachedEntry) {
    cacheState = "hit";
  } else if (isGitHubApiOrWebHost(sourceUrl)) {
    cachedEntry = await resolveDownloadTarget(sourceUrl, config.githubToken);
    cacheState = cachedEntry ? "miss" : "bypass";
  }

  const initialTargetUrl = cachedEntry ? cachedEntry.targetUrl : sourceUrl;

  let upstream: Response;
  try {
    let result = await fetchUpstream(
      initialTargetUrl,
      method,
      baseHeaders,
      config.githubToken,
      request.signal
    );
    if (result.aborted) return result.response;
    upstream = result.response;

    // If a cached signed URL expired/rotated early, evict it and retry once via sourceUrl
    if (
      cachedEntry &&
      !cachedEntry.isDirect &&
      (upstream.status === 401 ||
        upstream.status === 403 ||
        upstream.status === 404 ||
        upstream.status === 410)
    ) {
      await cancelUpstreamBody(upstream);
      resolvedUrlCache.delete(sourceUrl);
      cacheState = "bypass";
      result = await fetchUpstream(
        sourceUrl,
        method,
        baseHeaders,
        config.githubToken,
        request.signal
      );
      if (result.aborted) return result.response;
      upstream = result.response;
    }
  } catch (error) {
    const timedOut =
      typeof error === "object" &&
      error !== null &&
      "__timedOut" in error &&
      Boolean((error as { __timedOut?: boolean }).__timedOut);

    if (timedOut) {
      console.error(
        `[download-proxy] Connection timeout for platform="${platform}"`
      );
      return jsonError("Download server timed out.", 504);
    }

    console.error(
      `[download-proxy] Upstream fetch failed for platform="${platform}":`,
      error instanceof Error ? error.message : String(error)
    );
    return jsonError("Unable to reach download source.", 502);
  }

  const serverTiming = `resolve;desc="${cacheState}", total;dur=${Date.now() - startedAt}`;

  if (upstream.status === 304) {
    await cancelUpstreamBody(upstream);
    const headers = new Headers({
      "Cache-Control": DOWNLOAD_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
      "Server-Timing": serverTiming,
    });
    const etag = upstream.headers.get("etag");
    const lastModified = upstream.headers.get("last-modified");
    if (etag) headers.set("ETag", etag);
    if (lastModified) headers.set("Last-Modified", lastModified);
    return new Response(null, { status: 304, headers });
  }

  if (upstream.status === 416) {
    await cancelUpstreamBody(upstream);
    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Server-Timing": serverTiming,
    });
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) headers.set("Content-Range", contentRange);
    return new Response(null, { status: 416, headers });
  }

  if (upstream.status === 404 || upstream.status === 410) {
    await cancelUpstreamBody(upstream);
    console.error(
      `[download-proxy] Upstream file missing (${upstream.status}) for platform="${platform}"`
    );
    return jsonError("Requested file was not found.", 404);
  }

  if (upstream.status !== 200 && upstream.status !== 206) {
    await cancelUpstreamBody(upstream);
    console.error(
      `[download-proxy] Unexpected upstream status (${upstream.status}) for platform="${platform}"`
    );
    return jsonError("Download source returned an error.", 502);
  }

  const upstreamContentType = (
    upstream.headers.get("content-type") ?? ""
  ).toLowerCase();
  if (upstreamContentType.includes("text/html")) {
    await cancelUpstreamBody(upstream);
    console.error(
      `[download-proxy] Upstream returned text/html instead of binary for platform="${platform}"`
    );
    return jsonError("Download source returned an invalid response.", 502);
  }

  const responseHeaders = new Headers({
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
    "Cache-Control": DOWNLOAD_CACHE_CONTROL,
    "X-Content-Type-Options": "nosniff",
    "Server-Timing": serverTiming,
  });

  const contentLength = upstream.headers.get("content-length");
  if (contentLength) {
    responseHeaders.set("Content-Length", contentLength);
  }

  const contentRange = upstream.headers.get("content-range");
  if (upstream.status === 206 && contentRange) {
    responseHeaders.set("Content-Range", contentRange);
  }

  const etag = upstream.headers.get("etag");
  if (etag) {
    responseHeaders.set("ETag", etag);
  }

  const lastModified = upstream.headers.get("last-modified");
  if (lastModified) {
    responseHeaders.set("Last-Modified", lastModified);
  }

  if (method === "HEAD") {
    await cancelUpstreamBody(upstream);
    return new Response(null, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  if (shouldCountDownload(method, upstream.status, rangeHeader)) {
    after(async () => {
      await recordDownload(platform);
    });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export async function GET(request: NextRequest): Promise<Response> {
  return handleDownload(request, "GET");
}

export async function HEAD(request: NextRequest): Promise<Response> {
  return handleDownload(request, "HEAD");
}
