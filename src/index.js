const TMDB_BASE = "https://api.themoviedb.org/3";
const MOVIEBOX_HOSTS = [
  "https://api6.aoneroom.com/wefeed-h5api-bff",
  "https://i-api.aoneroom.com/wefeed-h5api-bff",
  "https://h5-api.aoneroom.com/wefeed-h5api-bff",
  "https://api.inmoviebox.com/wefeed-h5api-bff",
  "https://api3.aoneroom.com/wefeed-h5api-bff",
  "https://api4.aoneroom.com/wefeed-h5api-bff",
  "https://api5.aoneroom.com/wefeed-h5api-bff"
];
const GATEWAY_BASES = [
  "https://swapnofilx.duckdns.org",
  "https://swapno.duckdns.org"
];

// Match the APK cache model: token and player origin are cached per upstream host.
const guestTokenCache = new Map();
// Avoid repeatedly hitting mirrors that returned 404/429 or a temporary upstream error.
const movieboxHostCooldowns = new Map();

function retryAfterMs(value, fallbackMs = 60000) {
  const raw = String(value || "").trim();
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(1000, Math.min(seconds * 1000, 60 * 60 * 1000));
  }
  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    return Math.max(1000, Math.min(date - Date.now(), 60 * 60 * 1000));
  }
  return fallbackMs;
}

function movieboxHostError(message, status = 0, retryMs = 0) {
  const error = new Error(message);
  error.status = status;
  error.retryAfterMs = retryMs;
  return error;
}

function setMovieboxHostCooldown(host, waitMs) {
  if (waitMs > 0) movieboxHostCooldowns.set(host, Date.now() + waitMs);
}

function getAvailableMovieboxHosts() {
  const now = Date.now();
  return MOVIEBOX_HOSTS.filter(host => (movieboxHostCooldowns.get(host) || 0) <= now);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders
    }
  });
}

function cleanText(value, max = 180) {
  return String(value ?? "").trim().slice(0, max);
}

function getYear(value) {
  const match = String(value || "").match(/(19|20)\d{2}/);
  return match ? Number(match[0]) : 0;
}

function titleKey(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\u0980-\u09ff]+/g, " ")
    .trim();
}

function tokenExpiry(token) {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="));
    const data = JSON.parse(decoded);
    return Number(data.exp || 0) * 1000;
  } catch {
    return 0;
  }
}

function movieboxHeaders(
  token = "",
  playerDomain = "https://moviebox.ph",
  jsonBody = false,
  playbackRequest = false
) {
  const origin = playerDomain.replace(/\/$/, "");
  const headers = {
    accept: "application/json",
    // MovieBoxApiClient's JSON API calls use OkHttp's default user agent.
    "user-agent": playbackRequest
      ? "Mozilla/5.0 (Linux; Android 11; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
      : "okhttp/4.12.0",
    referer: `${origin}/`,
    origin,
    "x-client-info": JSON.stringify({ timezone: "Asia/Dhaka" }),
    "x-request-lang": "en"
  };
  if (jsonBody) headers["content-type"] = "application/json; charset=utf-8";
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function harvestGuestToken(host, force = false) {
  const now = Date.now();
  const cached = guestTokenCache.get(host);
  if (!force && cached && cached.expiresAt > now + 60000) return cached;

  // Guest-token bootstrap must use a clean request with only the native client
  // User-Agent and the MovieBox player Referer. Do not add Origin, Authorization,
  // x-client-info, x-request-lang, or browser sec-fetch headers at this stage.
  const response = await fetch(`${host}/media-player/get-domain`, {
    method: "GET",
    headers: {
      "user-agent": "okhttp/4.12.0",
      "referer": "https://moviebox.ph/"
    },
    cache: "no-store",
    signal: AbortSignal.timeout(12000)
  });

  const xUser = response.headers.get("x-user");
  const responseText = await response.text();
  let token = "";
  if (xUser) {
    try {
      const parsed = JSON.parse(xUser);
      token = String(parsed.token || parsed.accessToken || "");
    } catch {
      token = xUser;
    }
  }

  let playerDomain = "https://moviebox.ph";
  try {
    const payload = responseText ? JSON.parse(responseText) : {};
    const data = payload?.data || payload;
    const candidate = data?.http || data?.set || data?.domain || data?.url;
    if (typeof candidate === "string" && /^https:\/\//i.test(candidate)) playerDomain = candidate;
  } catch {
    // The APK obtains the guest token from x-user; an empty/non-JSON body is allowed.
  }

  if (response.status === 429) {
    const waitMs = retryAfterMs(response.headers.get("retry-after"));
    setMovieboxHostCooldown(host, waitMs);
    throw movieboxHostError(
      `MovieBox guest-token request was rate-limited (HTTP 429; retry in ${Math.ceil(waitMs / 1000)}s; x-user=${xUser ? "present" : "missing"}).`,
      429,
      waitMs
    );
  }

  if (response.status === 404) {
    const waitMs = 5 * 60 * 1000;
    setMovieboxHostCooldown(host, waitMs);
    throw movieboxHostError(
      `MovieBox guest-token endpoint is unavailable on this mirror (HTTP 404; retry in 300s; x-user=${xUser ? "present" : "missing"}).`,
      404,
      waitMs
    );
  }

  if (!response.ok || !token) {
    const contentType = response.headers.get("content-type") || "unknown";
    const hasXUser = Boolean(xUser);
    const waitMs = response.status >= 500 ? 30000 : 60000;
    setMovieboxHostCooldown(host, waitMs);
    throw movieboxHostError(
      `MovieBox guest-token request failed (HTTP ${response.status || 0}; content-type=${contentType}; x-user=${hasXUser ? "present" : "missing"}; retry in ${Math.ceil(waitMs / 1000)}s).`,
      response.status || 0,
      waitMs
    );
  }

  movieboxHostCooldowns.delete(host);
  const session = {
    token,
    expiresAt: tokenExpiry(token) || now + 10 * 60 * 1000,
    playerDomain
  };
  guestTokenCache.set(host, session);
  return session;
}

async function movieboxRequest(host, path, options = {}, retry = true) {
  const session = await harvestGuestToken(host, options.forceToken === true);
  const method = options.method || "GET";
  const body = options.body ? JSON.stringify(options.body) : undefined;
  const url = `${host}${path}`;
  const response = await fetch(url, {
    method,
    headers: movieboxHeaders(session.token, session.playerDomain, Boolean(body), options.playbackRequest === true),
    body,
    signal: AbortSignal.timeout(12000)
  });
  if ((response.status === 401 || response.status === 403) && retry) {
    guestTokenCache.delete(host);
    return movieboxRequest(host, path, options, false);
  }
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; }
  catch {
    if (response.status === 429) {
      const waitMs = retryAfterMs(response.headers.get("retry-after"));
      setMovieboxHostCooldown(host, waitMs);
      throw movieboxHostError(`MovieBox returned a non-JSON rate-limit response (HTTP 429; retry in ${Math.ceil(waitMs / 1000)}s).`, 429, waitMs);
    }
    if (response.status === 404) {
      const waitMs = 5 * 60 * 1000;
      setMovieboxHostCooldown(host, waitMs);
      throw movieboxHostError("MovieBox API route is unavailable on this mirror (HTTP 404).", 404, waitMs);
    }
    throw new Error(`MovieBox returned a non-JSON response (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const message = payload?.message || payload?.msg || payload?.error || `HTTP ${response.status}`;
    if (response.status === 429) {
      const waitMs = retryAfterMs(response.headers.get("retry-after"));
      setMovieboxHostCooldown(host, waitMs);
      throw movieboxHostError(`MovieBox API rate-limited this mirror (retry in ${Math.ceil(waitMs / 1000)}s): ${message}`, 429, waitMs);
    }
    if (response.status === 404) {
      const waitMs = 5 * 60 * 1000;
      setMovieboxHostCooldown(host, waitMs);
      throw movieboxHostError(`MovieBox API route is unavailable on this mirror (HTTP 404): ${message}`, 404, waitMs);
    }
    throw movieboxHostError(`MovieBox API error: ${message}`, response.status || 0, 0);
  }
  return payload;
}

function unwrapItems(payload) {
  const data = payload?.data ?? payload;
  const items = data?.items || data?.list || data?.subjects || [];
  return Array.isArray(items) ? items : [];
}

function normalizeMovieBoxSubject(item) {
  const subject = item?.subject || item?.item || item;
  const title = subject?.title || subject?.name || subject?.subjectName || "Untitled";
  const releaseDate = subject?.releaseDate || subject?.release_date || subject?.year || "";
  const subjectType = Number(subject?.subjectType ?? subject?.type ?? 1);
  return {
    subject_id: String(subject?.subjectId ?? subject?.subject_id ?? subject?.id ?? ""),
    title,
    subject_type: subjectType,
    media_type: subjectType === 1 ? "movie" : "tv",
    release_date: String(releaseDate),
    year: getYear(releaseDate),
    detail_path: String(subject?.detailPath || subject?.detail_path || ""),
    poster: subject?.cover?.url || subject?.coverUrl || subject?.poster || subject?.image || "",
    overview: subject?.description || subject?.overview || "",
    rating: subject?.imdbRatingValue || subject?.rating || null,
    raw: subject
  };
}


// MovieBox Signed API compatibility layer extracted from the authorized NETIPTV APK.
// Keep MOVIEBOX_SIGN_KEY_BASE64 in Cloudflare Secrets; never commit it to GitHub.
const MOVIEBOX_SIGNED_HOSTS = [
  "https://i-api.aoneroom.com",
  "https://subject-api.aoneroom.com",
  "https://wefeed-mobile-bff.aoneroom.com",
  "https://moviebox.ph"
];
const MOVIEBOX_APP_SIGNATURE_HASH = "03D4B741632D136BC23E2DE4C6ADCDB7712F1980B619C183221801730BBD0410";
const MOVIEBOX_APP_PACKAGE = "com.swapnosteam";
const MOVIEBOX_SIGNED_INIT_BODY = '{"sourceVersions":[{"sourceType":0}]}';
const MOVIEBOX_SIGNED_INIT_CONTENT_TYPE = "application/json; charset=utf-8";
const MOVIEBOX_SIGNED_UA = "okhttp/4.10.0";
// Cloudflare Workers disallow random generation during module initialization.
// Lazily create one stable per-isolate VAID on the first signed API request.
let movieboxVaid = "";
function getMovieboxVaid() {
  if (!movieboxVaid) movieboxVaid = crypto.randomUUID();
  return movieboxVaid;
}
const movieboxSignedInitCache = new Map();
const movieboxSignedCooldowns = new Map();
const movieboxEncoder = new TextEncoder();

function movieboxBase64Bytes(value) {
  const clean = String(value || "").trim();
  if (!clean) throw new Error("MOVIEBOX_SIGN_KEY_BASE64 Cloudflare Secret is missing.");
  const padded = clean + "=".repeat((4 - clean.length % 4) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function movieboxBytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function movieboxMd5(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  const originalLength = bytes.length;
  const paddedLength = Math.ceil((originalLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[originalLength] = 0x80;
  const bitLength = BigInt(originalLength) * 8n;
  for (let i = 0; i < 8; i++) padded[paddedLength - 8 + i] = Number((bitLength >> BigInt(i * 8)) & 0xffn);

  const shifts = [
    7,12,17,22, 7,12,17,22, 7,12,17,22, 7,12,17,22,
    5,9,14,20, 5,9,14,20, 5,9,14,20, 5,9,14,20,
    4,11,16,23, 4,11,16,23, 4,11,16,23, 4,11,16,23,
    6,10,15,21, 6,10,15,21, 6,10,15,21, 6,10,15,21
  ];
  const constants = new Uint32Array(64);
  for (let i = 0; i < 64; i++) constants[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const words = new Uint32Array(16);
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      words[i] = (padded[p] | (padded[p + 1] << 8) | (padded[p + 2] << 16) | (padded[p + 3] << 24)) >>> 0;
    }
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const sum = (a + (f >>> 0) + constants[i] + words[g]) >>> 0;
      const nextB = (b + rotl(sum, shifts[i])) >>> 0;
      a = d; d = c; c = b; b = nextB;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((word, i) => {
    digest[i * 4] = word & 0xff;
    digest[i * 4 + 1] = (word >>> 8) & 0xff;
    digest[i * 4 + 2] = (word >>> 16) & 0xff;
    digest[i * 4 + 3] = (word >>> 24) & 0xff;
  });
  return digest;
}

function movieboxHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function movieboxHmacMd5(keyBytes, messageBytes) {
  let key = keyBytes;
  if (key.length > 64) key = movieboxMd5(key);
  const block = new Uint8Array(64);
  block.set(key);
  const innerPad = new Uint8Array(64);
  const outerPad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    innerPad[i] = block[i] ^ 0x36;
    outerPad[i] = block[i] ^ 0x5c;
  }
  const inner = new Uint8Array(64 + messageBytes.length);
  inner.set(innerPad);
  inner.set(messageBytes, 64);
  const innerHash = movieboxMd5(inner);
  const outer = new Uint8Array(80);
  outer.set(outerPad);
  outer.set(innerHash, 64);
  return movieboxMd5(outer);
}

function movieboxSignedSignature(method, contentType, bodyBytes, url, env) {
  const key = movieboxBase64Bytes(env.MOVIEBOX_SIGN_KEY_BASE64);
  const timestamp = String(Date.now());
  const bodyHash = bodyBytes && bodyBytes.length ? movieboxHex(movieboxMd5(bodyBytes)) : "";
  const pathAndQuery = url.pathname + url.search;
  // Exact canonical field order used by the APK's signatureHeader():
  // method, blank line, content type, zero, timestamp, MD5(body), encoded path+query.
  const canonical = `${method}\n\n${contentType || ""}\n0\n${timestamp}\n${bodyHash}\n${pathAndQuery}`;
  const mac = movieboxHmacMd5(key, movieboxEncoder.encode(canonical));
  return `${timestamp}|2|${movieboxBytesToBase64(mac)}`;
}

function movieboxSignedHeaders(signature, request) {
  const country = String(request?.cf?.country || "BD").toUpperCase().slice(0, 2);
  const acceptLanguage = request?.headers?.get("accept-language") || "en";
  const language = (acceptLanguage.split(",")[0].split("-")[0] || "en").toLowerCase().slice(0, 8);
  const browserUa = request?.headers?.get("user-agent") || "";
  const modelMatch = browserUa.match(/Android[^;]*;\s*([^;)]+)/i);
  const deviceModel = (modelMatch?.[1] || "Android").replace(/\s+Build\/.*/i, "").trim().slice(0, 48) || "Android";
  return {
    "m-country-alpha2": country,
    "m-os": "android",
    "m-language": language,
    "m-phone-model": `Android ${deviceModel}`,
    "m-device-model": deviceModel,
    "m-mcc": "000",
    "m-mnc": "0",
    "m-nettype": "UNKNOWN",
    "m-app-ver": "1.106",
    "m-fw-ver": "1.0.0",
    "m-mnsdk-ver": "1.0.0",
    "m-mnsdk-num": "1",
    "m-mini-sdk-mode": "online",
    "m-app-pkg": MOVIEBOX_APP_PACKAGE,
    "m-app": MOVIEBOX_APP_PACKAGE,
    "m-vaid": getMovieboxVaid(),
    "m-signature": MOVIEBOX_APP_SIGNATURE_HASH,
    "x-tr-signature": signature,
    "user-agent": MOVIEBOX_SIGNED_UA
  };
}

function movieboxQueryEncode(value) {
  return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function movieboxSignedUrl(host, path, pairs = []) {
  const url = new URL(host.replace(/\/+$/, "") + path);
  const query = pairs
    .filter(pair => pair && pair.length >= 2 && pair[1] !== null && pair[1] !== undefined && String(pair[1]) !== "")
    .map(([key, value]) => `${movieboxQueryEncode(key)}=${movieboxQueryEncode(value)}`)
    .join("&");
  if (query) url.search = `?${query}`;
  return url;
}

function movieboxSignedRetryMs(response) {
  return retryAfterMs(response.headers.get("retry-after"), 60000);
}

async function movieboxSignedRawRequest(host, path, pairs, options, env, request, retry401 = true) {
  const method = options?.method || "GET";
  const bodyText = options?.bodyText ?? null;
  const bodyBytes = bodyText === null ? null : movieboxEncoder.encode(bodyText);
  const contentType = bodyText === null ? "" : MOVIEBOX_SIGNED_INIT_CONTENT_TYPE;
  const url = movieboxSignedUrl(host, path, pairs);
  const signature = movieboxSignedSignature(method, contentType, bodyBytes, url, env);
  const headers = movieboxSignedHeaders(signature, request);
  if (bodyText !== null) headers["content-type"] = contentType;

  const response = await fetch(url.toString(), {
    method,
    headers,
    body: bodyText === null ? undefined : bodyText,
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });

  if (response.status === 401 && retry401) {
    await response.body?.cancel().catch(() => {});
    return movieboxSignedRawRequest(host, path, pairs, options, env, request, false);
  }

  const responseText = await response.text();
  let payload = {};
  try { payload = responseText ? JSON.parse(responseText) : {}; }
  catch {
    const retryMs = response.status === 429 ? movieboxSignedRetryMs(response) : 0;
    if (retryMs) movieboxSignedCooldowns.set(host, Date.now() + retryMs);
    throw movieboxHostError(
      `MovieBox Signed API ${path} returned non-JSON HTTP ${response.status}.`,
      response.status || 0,
      retryMs
    );
  }

  if (response.status === 429) {
    const retryMs = movieboxSignedRetryMs(response);
    movieboxSignedCooldowns.set(host, Date.now() + retryMs);
    throw movieboxHostError(
      `MovieBox Signed API rate-limited ${new URL(host).hostname}; retry in ${Math.ceil(retryMs / 1000)}s.`,
      429,
      retryMs
    );
  }
  if (!response.ok) {
    throw movieboxHostError(
      `MovieBox Signed API ${path} failed with HTTP ${response.status}: ${cleanText(payload?.message || payload?.msg || payload?.error || "", 180)}`,
      response.status || 0,
      0
    );
  }

  const code = payload?.code === undefined ? 200 : Number(payload.code);
  if (code !== 200) {
    throw movieboxHostError(
      `MovieBox Signed API ${path} returned code ${code}: ${cleanText(payload?.msg || payload?.message || "", 180)}`,
      code,
      0
    );
  }
  return payload;
}

async function movieboxSignedData(host, path, pairs, options, env, request) {
  const payload = await movieboxSignedRawRequest(host, path, pairs, options, env, request);
  if (payload?.data === undefined || payload?.data === null) {
    throw movieboxHostError(`MovieBox Signed API ${path} returned code 200 without data.`, 200, 0);
  }
  return payload.data;
}

async function movieboxSignedInit(host, env, request) {
  const cachedUntil = movieboxSignedInitCache.get(host) || 0;
  if (cachedUntil > Date.now()) return true;
  const cooldownUntil = movieboxSignedCooldowns.get(host) || 0;
  if (cooldownUntil > Date.now()) {
    throw movieboxHostError(`MovieBox Signed API host is cooling down for ${Math.ceil((cooldownUntil - Date.now()) / 1000)}s.`, 429, cooldownUntil - Date.now());
  }
  const payload = await movieboxSignedRawRequest(
    host,
    "/infras-mobile-bff/v1/init",
    [],
    { method: "POST", bodyText: MOVIEBOX_SIGNED_INIT_BODY },
    env,
    request
  );
  const code = payload?.code === undefined ? 200 : Number(payload.code);
  if (code !== 200) throw new Error(`MovieBox initialization returned code ${code}.`);
  movieboxSignedInitCache.set(host, Date.now() + 10 * 60 * 1000);
  return true;
}

function movieboxSignedSubject(item) {
  const subject = item?.subject || item?.item || item;
  const title = subject?.title || subject?.name || subject?.subjectName || "Untitled";
  const releaseDate = subject?.releaseDate || subject?.release_date || subject?.year || "";
  const subjectType = Number(subject?.subjectType ?? subject?.type ?? 1);
  return {
    subject_id: String(subject?.subjectId ?? subject?.subject_id ?? subject?.id ?? ""),
    title: String(title),
    subject_type: subjectType,
    media_type: subjectType === 1 ? "movie" : "tv",
    release_date: String(releaseDate),
    year: getYear(releaseDate),
    detail_path: String(subject?.detailPath || subject?.detail_path || ""),
    poster: subject?.cover?.url || subject?.coverUrl || subject?.poster || subject?.image || "",
    overview: subject?.description || subject?.overview || "",
    rating: subject?.imdbRatingValue || subject?.rating || null,
    raw: subject
  };
}

async function movieboxSignedSearch(title, year, mediaType, env, request) {
  const errors = [];
  const query = titleKey(title);
  const expectedType = mediaType === "tv" ? 2 : mediaType === "movie" ? 1 : 0;

  for (const host of MOVIEBOX_SIGNED_HOSTS) {
    const cooling = movieboxSignedCooldowns.get(host) || 0;
    if (cooling > Date.now()) {
      errors.push(`${new URL(host).hostname}: cooling down`);
      continue;
    }
    try {
      try { await movieboxSignedInit(host, env, request); }
      catch (initError) { console.warn("MovieBox signed init:", new URL(host).hostname, initError.message); }

      const data = await movieboxSignedData(
        host,
        "/wefeed-mobile-bff/subject-api/search/v2",
        [["keyword", title], ["page", "1"]],
        { method: "GET" },
        env,
        request
      );
      const items = Array.isArray(data?.items) ? data.items : unwrapItems(data);
      let results = items.map(movieboxSignedSubject).filter(item => item.subject_id);
      if (expectedType) results = results.filter(item => item.subject_type === expectedType);
      const ranked = results.map(item => {
        const candidate = titleKey(item.title);
        let score = candidate === query ? 100 : candidate.includes(query) || query.includes(candidate) ? 70 : 0;
        if (year && item.year) score += Math.max(0, 18 - Math.abs(year - item.year) * 5);
        if (expectedType && item.subject_type === expectedType) score += 8;
        return { ...item, match_score: score };
      }).sort((a, b) => b.match_score - a.match_score);

      if (ranked.length) return { host, results: ranked.slice(0, 16), method: "moviebox-signed" };
      errors.push(`${new URL(host).hostname}: no search items`);
    } catch (error) {
      errors.push(`${new URL(host).hostname}: ${error.message}`);
      if (error?.status === 429) break;
    }
  }
  throw new Error(errors.length ? `MovieBox Signed API search failed: ${errors.join(" | ")}` : "MovieBox Signed API returned no results.");
}

function movieboxReadNumber(object, keys, fallback = 0) {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && value !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallback;
}

function movieboxSeasonArray(data) {
  if (Array.isArray(data?.seasons)) return data.seasons;
  if (Array.isArray(data?.seasonList)) return data.seasonList;
  if (Array.isArray(data?.items)) return data.items;
  return [];
}

function movieboxMapSeasons(data) {
  return movieboxSeasonArray(data).map((seasonItem, index) => {
    const season = movieboxReadNumber(seasonItem, ["season", "seasonNumber", "seasonNo", "se", "number"], index + 1);
    const episodes = Array.isArray(seasonItem?.episodes) ? seasonItem.episodes :
      Array.isArray(seasonItem?.episodeList) ? seasonItem.episodeList : [];
    return {
      season,
      name: String(seasonItem?.name || seasonItem?.title || `Season ${season}`),
      episode_count: episodes.length || movieboxReadNumber(seasonItem, ["episodeCount", "totalEpisodes"], 1)
    };
  }).filter(item => item.season > 0);
}

function movieboxFindEpisodePostId(data, seasonNumber, episodeNumber) {
  const seasons = movieboxSeasonArray(data);
  if (!seasons.length) return "";
  let selectedSeason = seasons.find((item, index) =>
    movieboxReadNumber(item, ["season", "seasonNumber", "seasonNo", "se", "number"], index + 1) === seasonNumber
  );
  if (!selectedSeason && seasons[seasonNumber - 1]) selectedSeason = seasons[seasonNumber - 1];
  if (!selectedSeason) return "";

  const episodes = Array.isArray(selectedSeason?.episodes) ? selectedSeason.episodes :
    Array.isArray(selectedSeason?.episodeList) ? selectedSeason.episodeList : [];
  if (!episodes.length) return "";
  let selectedEpisode = episodes.find((item, index) =>
    movieboxReadNumber(item, ["episode", "episodeNumber", "episodeNo", "ep", "number"], index + 1) === episodeNumber
  );
  if (!selectedEpisode && episodes[episodeNumber - 1]) selectedEpisode = episodes[episodeNumber - 1];
  return String(selectedEpisode?.postId || selectedEpisode?.post_id || selectedEpisode?.id || "");
}

function movieboxSignedCaptions(data) {
  const lists = [];
  for (const key of ["extSubtitle", "extCaptions", "captions", "subtitles"]) {
    if (Array.isArray(data?.[key])) lists.push(...data[key]);
  }
  const normalized = lists.map(item => {
    const url = movieboxSignedCandidateUrl(item);
    return url ? { ...item, url } : item;
  });
  return normalizeCaptions(normalized);
}

function movieboxSignedCandidateUrl(item) {
  if (typeof item === "string") return /^https?:\/\//i.test(item) ? item : "";
  if (!item || typeof item !== "object") return "";
  for (const key of ["url", "sourceUrl", "downloadUrl", "resourceLink", "file", "src"]) {
    const value = item[key];
    if (typeof value === "string" && /^https?:\/\//i.test(value)) return value;
  }
  if (typeof item.http === "string" && /^https?:\/\//i.test(item.http)) return item.http;
  if (Array.isArray(item.http)) {
    for (const candidate of item.http) {
      const url = movieboxSignedCandidateUrl(candidate);
      if (url) return url;
    }
  }
  if (item.http && typeof item.http === "object") return movieboxSignedCandidateUrl(item.http);
  return "";
}

function movieboxParseSignedDetectors(detectors) {
  const streams = [];
  const captions = [];
  const list = Array.isArray(detectors) ? detectors : [];
  for (let detectorIndex = 0; detectorIndex < list.length; detectorIndex++) {
    const detector = list[detectorIndex] || {};
    captions.push(...movieboxSignedCaptions(detector));
    const resolutions = Array.isArray(detector.resolutionList) ? detector.resolutionList :
      Array.isArray(detector.resolutions) ? detector.resolutions : [];
    if (resolutions.length) {
      for (let i = 0; i < resolutions.length; i++) {
        const item = resolutions[i] || {};
        const url = movieboxSignedCandidateUrl(item) || movieboxSignedCandidateUrl(detector);
        if (!url) continue;
        const normalized = normalizeStream({
          ...item,
          url,
          resolution: item.resolution || item.quality || item.definition || detector.resolution,
          size: item.size || detector.firstSize || detector.totalSize || detector.size
        }, streams.length);
        if (normalized) streams.push(normalized);
      }
    } else {
      const url = movieboxSignedCandidateUrl(detector);
      if (url) {
        const normalized = normalizeStream({
          ...detector,
          url,
          resolution: detector.resolution || detector.quality || detector.definition,
          size: detector.firstSize || detector.totalSize || detector.size
        }, streams.length);
        if (normalized) streams.push(normalized);
      }
    }
  }
  const seen = new Set();
  return {
    streams: streams.filter(item => !seen.has(item.url) && seen.add(item.url)),
    captions: normalizeCaptions(captions)
  };
}

async function movieboxSignedSeasons(subjectId, env, request) {
  const errors = [];
  for (const host of MOVIEBOX_SIGNED_HOSTS) {
    if ((movieboxSignedCooldowns.get(host) || 0) > Date.now()) continue;
    try {
      try { await movieboxSignedInit(host, env, request); } catch (initError) {
        console.warn("MovieBox signed init:", new URL(host).hostname, initError.message);
      }
      const data = await movieboxSignedData(
        host,
        "/wefeed-mobile-bff/subject-api/season-info",
        [["subjectId", subjectId]],
        { method: "GET" },
        env,
        request
      );
      return movieboxMapSeasons(data);
    } catch (error) {
      errors.push(`${new URL(host).hostname}: ${error.message}`);
      if (error?.status === 429) break;
    }
  }
  throw new Error(errors.join(" | ") || "MovieBox Signed API season information is unavailable.");
}

async function movieboxSignedResolve(subjectId, season, episode, env, request) {
  const errors = [];
  for (const host of MOVIEBOX_SIGNED_HOSTS) {
    if ((movieboxSignedCooldowns.get(host) || 0) > Date.now()) continue;
    try {
      try { await movieboxSignedInit(host, env, request); } catch (initError) {
        console.warn("MovieBox signed init:", new URL(host).hostname, initError.message);
      }

      let postId = "";
      if (season > 0 && episode > 0) {
        const seasonData = await movieboxSignedData(
          host,
          "/wefeed-mobile-bff/subject-api/season-info",
          [["subjectId", subjectId]],
          { method: "GET" },
          env,
          request
        );
        postId = movieboxFindEpisodePostId(seasonData, season, episode);
        if (!postId) throw new Error(`No MovieBox postId found for season ${season}, episode ${episode}.`);
      }

      const query = [["subjectId", subjectId]];
      if (postId) query.push(["postId", postId]);
      const resourceData = await movieboxSignedData(
        host,
        "/wefeed-mobile-bff/subject-api/resource",
        query,
        { method: "GET" },
        env,
        request
      );
      let parsed = movieboxParseSignedDetectors(resourceData?.resourceDetectors || resourceData?.resource?.resourceDetectors || []);
      if (!parsed.streams.length) {
        const getData = await movieboxSignedData(
          host,
          "/wefeed-mobile-bff/subject-api/get",
          [["subjectId", subjectId]],
          { method: "GET" },
          env,
          request
        );
        const getDetectors = Array.isArray(getData?.resourceDetectors) ? getData.resourceDetectors : Array.isArray(getData?.resource?.resourceDetectors) ? getData.resource.resourceDetectors : [];
        parsed = movieboxParseSignedDetectors(getDetectors);
        const dl = getData?.dl || getData?.download || getData?.resource?.dl || {};
        const directUrl = movieboxSignedCandidateUrl(dl) || movieboxSignedCandidateUrl(getData);
        if (directUrl) {
          const direct = normalizeStream({
            ...dl,
            url: directUrl,
            resolution: dl.resolution || getData?.resolution,
            size: dl.size || getData?.size
          }, parsed.streams.length);
          if (direct) parsed.streams.push(direct);
        }
        parsed.captions = normalizeCaptions([
          ...parsed.captions,
          ...movieboxSignedCaptions(getData)
        ]);
      }

      if (parsed.streams.length) {
        return {
          host,
          streams: parsed.streams.sort((a, b) => b.height - a.height),
          captions: parsed.captions,
          method: "moviebox-signed",
          headers: {
            Referer: "https://moviebox.ph/",
            Origin: "https://moviebox.ph",
            "User-Agent": "Mozilla/5.0 (Linux; Android 11; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
          }
        };
      }
      errors.push(`${new URL(host).hostname}: no playable resource returned`);
    } catch (error) {
      errors.push(`${new URL(host).hostname}: ${error.message}`);
      if (error?.status === 429) break;
    }
  }
  throw new Error(errors.length ? `MovieBox Signed API playback failed: ${errors.join(" | ")}` : "MovieBox Signed API returned no playable resource.");
}

async function movieboxSearch(title, year = 0, mediaType = "", env, request) {
  if (!env?.MOVIEBOX_SIGN_KEY_BASE64) {
    throw new Error("MovieBox Signed API is not configured. Add MOVIEBOX_SIGN_KEY_BASE64 as a Cloudflare Secret.");
  }
  return movieboxSignedSearch(title, year, mediaType, env, request);
}

function parseHeight(value) {
  const text = String(value || "");
  const match = text.match(/(2160|1440|1080|720|480|360|240)\s*p?/i);
  return match ? Number(match[1]) : 0;
}

function normalizeStream(item, index = 0) {
  const url = item?.url || item?.file || item?.src || item?.downloadUrl || item?.resourceLink || "";
  if (!/^https?:\/\//i.test(url)) return null;
  const qualityText = item?.resolutions || item?.resolution || item?.definition || item?.quality || item?.resolution_num || "";
  const format = String(item?.format || (url.includes(".m3u8") ? "HLS" : url.includes(".mpd") ? "DASH" : "MP4")).toUpperCase();
  const height = parseHeight(qualityText) || Number(item?.resolution_num || 0);
  return {
    id: String(item?.id || index),
    url,
    format,
    quality: height ? `${height}p` : String(qualityText || format),
    height,
    size_bytes: Number(item?.size || item?.size_bytes || 0),
    duration_seconds: Number(item?.duration || 0),
    codec: String(item?.codecName || item?.codec || ""),
    headers: item?.headers || {}
  };
}

function normalizeCaptions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.map((item, index) => {
    const url = item?.url || item?.file || item?.src || "";
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return null;
    seen.add(url);
    const language = item?.language || item?.lanName || item?.name || item?.label || item?.lang || "Subtitle";
    return { id: String(item?.id || index), language: String(language), code: String(item?.lan || item?.code || ""), url };
  }).filter(Boolean);
}

async function gatewayJson(base, path) {
  const response = await fetch(`${base}${path}`, {
    headers: { accept: "application/json", "user-agent": "okhttp/4.10.0" },
    signal: AbortSignal.timeout(6500)
  });
  if (!response.ok) throw new Error(`Gateway HTTP ${response.status}`);
  return response.json();
}

async function gatewaySeasons(subjectId, env) {
  if (String(env.MOVIEBOX_GATEWAY_ENABLED ?? "true").toLowerCase() === "false") return null;
  for (const base of GATEWAY_BASES) {
    try {
      const payload = await gatewayJson(base, `/api/external/series-detail?subject_id=${encodeURIComponent(subjectId)}`);
      const data = payload?.data || payload;
      const seasons = data?.seasons || [];
      if (Array.isArray(seasons) && seasons.length) return seasons.map((s, i) => ({
        season: Number(s.se ?? s.season ?? i + 1),
        episode_count: Number(s.max_ep ?? s.maxEp ?? s.all_ep ?? s.episode_count ?? 1),
        name: String(s.name || s.title || `Season ${s.se ?? s.season ?? i + 1}`)
      }));
    } catch { /* try next gateway */ }
  }
  return null;
}

async function gatewayDownloads(subjectId, season, episode, env) {
  if (String(env.MOVIEBOX_GATEWAY_ENABLED ?? "true").toLowerCase() === "false") return null;
  for (const base of GATEWAY_BASES) {
    try {
      const payload = await gatewayJson(base, `/api/external/downloads?subject_id=${encodeURIComponent(subjectId)}&se=${encodeURIComponent(season)}&ep=${encodeURIComponent(episode)}`);
      const data = payload?.data || payload;
      const downloads = data?.downloads || data?.items || [];
      if (!Array.isArray(downloads) || !downloads.length) continue;
      const streams = downloads.map((item, index) => {
        const direct = item?.raw_url || item?.direct_url || item?.url || "";
        const proxy = item?.proxy_url || (direct ? `${base}/api/external/stream?url=${encodeURIComponent(direct)}` : "");
        const normalized = normalizeStream({
          ...item,
          url: proxy || direct,
          resolution: item?.resolution || item?.resolution_num,
          format: item?.format || "MP4"
        }, index);
        if (normalized) normalized.source = "MovieBox Gateway";
        return normalized;
      }).filter(Boolean);
      const captions = normalizeCaptions(data?.captions || data?.subtitles || []);
      if (streams.length) return { streams, captions, gateway: base };
    } catch { /* try next gateway */ }
  }
  return null;
}

async function movieboxResolve(subjectId, season = 0, episode = 0, detailPath = "", env, request) {
  if (!env?.MOVIEBOX_SIGN_KEY_BASE64) {
    throw new Error("MovieBox Signed API is not configured. Add MOVIEBOX_SIGN_KEY_BASE64 as a Cloudflare Secret.");
  }
  try {
    return await movieboxSignedResolve(subjectId, season, episode, env, request);
  } catch (signedError) {
    // Keep the existing optional gateway as a secondary fallback, not as the primary MovieBox resolver.
    try {
      const gateway = await gatewayDownloads(subjectId, season, episode, env);
      if (gateway?.streams?.length) {
        return { ...gateway, streams: gateway.streams.sort((a, b) => b.height - a.height), method: "gateway-fallback" };
      }
    } catch (gatewayError) {
      console.warn("MovieBox gateway fallback:", gatewayError.message);
    }
    throw signedError;
  }
}

async function tmdbFetch(path, env, params = {}) {
  if (!env.TMDB_API_KEY) throw new Error("TMDB_API_KEY is not configured on the server.");
  const url = new URL(`${TMDB_BASE}${path}`);
  url.searchParams.set("api_key", env.TMDB_API_KEY);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url.toString(), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.status_message || `TMDB returned HTTP ${response.status}.`);
  return payload;
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const p = url.pathname;
  const q = url.searchParams;

  if (p === "/api/health") {
    return json({ ok: true, tmdbConfigured: Boolean(env.TMDB_API_KEY), movieboxSignedConfigured: Boolean(env.MOVIEBOX_SIGN_KEY_BASE64), movieboxSignedHosts: MOVIEBOX_SIGNED_HOSTS.length, kdramaEnabled: true });
  }

  if (p === "/api/tmdb/search") {
    const query = cleanText(q.get("query"), 120);
    if (!query) return json({ results: [] });
    const data = await tmdbFetch("/search/multi", env, { query, include_adult: false, page: 1 });
    return json({ results: (data.results || []).filter(x => ["movie", "tv"].includes(x.media_type) && !x.adult) });
  }

  if (p === "/api/tmdb/trending") {
    const kind = q.get("kind") === "tv" ? "tv" : q.get("kind") === "movie" ? "movie" : "all";
    const data = await tmdbFetch(`/trending/${kind}/week`, env, { page: q.get("page") || 1 });
    return json({ results: data.results || [] });
  }

  if (p === "/api/tmdb/kdrama") {
    const data = await tmdbFetch("/discover/tv", env, {
      with_original_language: "ko",
      sort_by: "popularity.desc",
      include_adult: false,
      "vote_count.gte": 5,
      page: q.get("page") || 1
    });
    return json({ results: data.results || [] });
  }

  if (p === "/api/tmdb/korean-movies") {
    const data = await tmdbFetch("/discover/movie", env, {
      with_original_language: "ko",
      sort_by: "popularity.desc",
      include_adult: false,
      "vote_count.gte": 5,
      page: q.get("page") || 1
    });
    return json({ results: data.results || [] });
  }

  if (p === "/api/tmdb/category") {
    const category = cleanText(q.get("category"), 30).toLowerCase();
    const config = {
      cdrama: { type: "tv", language: "zh" },
      bollywood: { type: "movie", language: "hi" },
      hollywood: { type: "movie", language: "en" },
      anime: { type: "tv", language: "ja" },
      movies: { type: "movie" },
      series: { type: "tv" }
    }[category];
    if (!config) return json({ error: "Unknown category." }, 400);
    const data = await tmdbFetch(`/discover/${config.type}`, env, {
      ...(config.language ? { with_original_language: config.language } : {}),
      sort_by: "popularity.desc",
      include_adult: false,
      "vote_count.gte": 5,
      page: q.get("page") || 1
    });
    return json({ results: data.results || [] });
  }

  if (p === "/api/tmdb/details") {
    const type = q.get("type") === "tv" ? "tv" : "movie";
    const id = cleanText(q.get("id"), 30);
    if (!id) return json({ error: "TMDB id is required." }, 400);
    const data = await tmdbFetch(`/${type}/${encodeURIComponent(id)}`, env, { append_to_response: "credits,videos,external_ids" });
    return json({ ...data, media_type: type });
  }

  if (p === "/api/moviebox/search") {
    const title = cleanText(q.get("title"), 120);
    if (!title) return json({ error: "Movie or series title is required." }, 400);
    const result = await movieboxSearch(title, Number(q.get("year") || 0), cleanText(q.get("type"), 8), env, request);
    return json(result);
  }

  if (p === "/api/moviebox/seasons") {
    const subjectId = cleanText(q.get("subject_id"), 80);
    if (!subjectId) return json({ error: "MovieBox subject_id is required." }, 400);
    let seasons = [];
    let signedError = "";
    if (env.MOVIEBOX_SIGN_KEY_BASE64) {
      try { seasons = await movieboxSignedSeasons(subjectId, env, request); }
      catch (error) { signedError = error.message; }
    }
    if (!seasons.length) {
      try { seasons = await gatewaySeasons(subjectId, env) || []; }
      catch (error) { console.warn("MovieBox season gateway fallback:", error.message); }
    }
    return json({ seasons, signedConfigured: Boolean(env.MOVIEBOX_SIGN_KEY_BASE64), error: seasons.length ? undefined : signedError || undefined });
  }

  if (p === "/api/moviebox/resolve") {
    const subjectId = cleanText(q.get("subject_id"), 80);
    if (!subjectId) return json({ error: "MovieBox subject_id is required." }, 400);
    const result = await movieboxResolve(
      subjectId,
      Number(q.get("season") || 0),
      Number(q.get("episode") || 0),
      cleanText(q.get("detail_path"), 220),
      env,
      request
    );
    return json(result);
  }

  return json({ error: "API route not found." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env);
      } catch (error) {
        return json({ error: error?.message || "Unexpected server error." }, 502);
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Binedon MovieBox Test", { headers: { "content-type": "text/plain" } });
  }
};
