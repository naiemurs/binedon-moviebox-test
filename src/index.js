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

async function movieboxSearch(title, year = 0, mediaType = "") {
  const errors = [];
  const hosts = getAvailableMovieboxHosts();
  if (!hosts.length) {
    const nextAvailable = Math.min(...MOVIEBOX_HOSTS.map(host => movieboxHostCooldowns.get(host) || Date.now()));
    const waitSeconds = Math.max(1, Math.ceil((nextAvailable - Date.now()) / 1000));
    throw new Error(`MovieBox mirrors are temporarily cooling down. Please retry in ${waitSeconds} seconds.`);
  }
  let rateLimitError = null;
  for (const host of hosts) {
    try {
      const payload = await movieboxRequest(host, "/subject/search", {
        method: "POST",
        body: { search: title, keyword: title, page: 1, perPage: 24 }
      });
      const items = unwrapItems(payload).map(normalizeMovieBoxSubject).filter(x => x.subject_id);
      const query = titleKey(title);
      const ranked = items.map(item => {
        const candidate = titleKey(item.title);
        let score = candidate === query ? 100 : candidate.includes(query) || query.includes(candidate) ? 70 : 0;
        if (year && item.year) score += Math.max(0, 18 - Math.abs(year - item.year) * 5);
        if (mediaType && item.media_type === mediaType) score += 8;
        return { ...item, match_score: score };
      }).sort((a, b) => b.match_score - a.match_score);
      return { host, results: ranked.slice(0, 16) };
    } catch (error) {
      errors.push(`${new URL(host).hostname}: ${error.message}`);
      // All mirrors share the upstream service. Once it returns 429, stop the
      // fan-out instead of immediately sending six more requests from the same Worker.
      if (error?.status === 429) {
        rateLimitError = error;
        break;
      }
    }
  }
  if (rateLimitError) {
    const waitSeconds = Math.max(1, Math.ceil((rateLimitError.retryAfterMs || 60000) / 1000));
    throw new Error(`MovieBox is rate-limiting guest access. Please wait ${waitSeconds} seconds before trying again. ${rateLimitError.message}`);
  }
  console.warn("MovieBox search failed across configured hosts", JSON.stringify(errors));
  throw new Error(errors.length ? `All ${errors.length} available MovieBox host attempts failed: ${errors.join(" | ")}` : "All MovieBox API hosts failed.");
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

async function movieboxResolve(subjectId, season = 0, episode = 0, detailPath = "", env) {
  const gateway = await gatewayDownloads(subjectId, season, episode, env);
  if (gateway?.streams?.length) {
    return { ...gateway, streams: gateway.streams.sort((a, b) => b.height - a.height), method: "gateway" };
  }

  const errors = [];
  const hosts = getAvailableMovieboxHosts();
  if (!hosts.length) {
    const nextAvailable = Math.min(...MOVIEBOX_HOSTS.map(host => movieboxHostCooldowns.get(host) || Date.now()));
    const waitSeconds = Math.max(1, Math.ceil((nextAvailable - Date.now()) / 1000));
    throw new Error(`MovieBox mirrors are temporarily cooling down. Please retry in ${waitSeconds} seconds.`);
  }
  let rateLimitError = null;
  for (const host of hosts) {
    try {
      const query = new URLSearchParams({
        subjectId: String(subjectId),
        se: String(season),
        ep: String(episode)
      });
      if (detailPath) query.set("detailPath", detailPath);
      const play = await movieboxRequest(host, `/subject/play?${query.toString()}`, { playbackRequest: true });
      const data = play?.data || play;
      let rawStreams = [];
      if (Array.isArray(data?.streams)) rawStreams.push(...data.streams);
      if (Array.isArray(data?.hls)) rawStreams.push(...data.hls);
      if (data?.hls && typeof data.hls === "object" && !Array.isArray(data.hls)) rawStreams.push(data.hls);
      if (Array.isArray(data?.dash)) rawStreams.push(...data.dash);
      if (Array.isArray(data?.downloads)) rawStreams.push(...data.downloads);
      let streams = rawStreams.map(normalizeStream).filter(Boolean);
      let captions = normalizeCaptions(data?.captions || data?.subtitles || data?.subtitleTracks || []);

      if (!streams.length || !captions.length) {
        try {
          const download = await movieboxRequest(host, `/subject/download?${query.toString()}`, { playbackRequest: true });
          const downloadData = download?.data || download;
          const more = [
            ...(Array.isArray(downloadData?.streams) ? downloadData.streams : []),
            ...(Array.isArray(downloadData?.downloads) ? downloadData.downloads : []),
            ...(Array.isArray(downloadData?.hls) ? downloadData.hls : []),
            ...(Array.isArray(downloadData?.dash) ? downloadData.dash : [])
          ].map(normalizeStream).filter(Boolean);
          streams.push(...more);
          captions = captions.concat(normalizeCaptions(downloadData?.captions || downloadData?.subtitles || []));
        } catch { /* play endpoint can still have valid streams */ }
      }
      const seen = new Set();
      streams = streams.filter(s => !seen.has(s.url) && seen.add(s.url));
      if (streams.length) {
        return { host, streams: streams.sort((a, b) => b.height - a.height), captions, method: "moviebox-direct" };
      }
      errors.push(`${new URL(host).hostname}: no playable stream`);
    } catch (error) {
      errors.push(`${new URL(host).hostname}: ${error.message}`);
      if (error?.status === 429) {
        rateLimitError = error;
        break;
      }
    }
  }
  if (rateLimitError) {
    const waitSeconds = Math.max(1, Math.ceil((rateLimitError.retryAfterMs || 60000) / 1000));
    throw new Error(`MovieBox is rate-limiting guest access. Please wait ${waitSeconds} seconds before trying again. ${rateLimitError.message}`);
  }
  throw new Error(errors[0] || "MovieBox did not return a playable stream.");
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
    return json({ ok: true, tmdbConfigured: Boolean(env.TMDB_API_KEY), movieboxHosts: MOVIEBOX_HOSTS.length, kdramaEnabled: true });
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
    const result = await movieboxSearch(title, Number(q.get("year") || 0), cleanText(q.get("type"), 8));
    return json(result);
  }

  if (p === "/api/moviebox/seasons") {
    const subjectId = cleanText(q.get("subject_id"), 80);
    if (!subjectId) return json({ error: "MovieBox subject_id is required." }, 400);
    const seasons = await gatewaySeasons(subjectId, env);
    return json({ seasons: seasons || [], gatewayAvailable: Boolean(seasons) });
  }

  if (p === "/api/moviebox/resolve") {
    const subjectId = cleanText(q.get("subject_id"), 80);
    if (!subjectId) return json({ error: "MovieBox subject_id is required." }, 400);
    const result = await movieboxResolve(
      subjectId,
      Number(q.get("season") || 0),
      Number(q.get("episode") || 0),
      cleanText(q.get("detail_path"), 220),
      env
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
