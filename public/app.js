const API = "";
const state = {
  category: "home",
  currentItems: [],
  selectedTmdb: null,
  selectedDetails: null,
  selectedMovieBox: null,
  seasons: [],
  streams: [],
  captions: [],
  hls: null,
  dash: null,
  toastTimer: null
};

const $ = (id) => document.getElementById(id);
const grid = $("movieGrid");

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
function titleOf(item) { return item?.title || item?.name || "Untitled"; }
function dateOf(item) { return item?.release_date || item?.first_air_date || ""; }
function yearOf(item) { return dateOf(item).slice(0, 4); }
function posterOf(item) { return item?.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : ""; }
function backdropOf(item) { return item?.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : posterOf(item); }
function mediaTypeOf(item) { return item?.media_type || (item?.first_air_date || item?.name ? "tv" : "movie"); }
function scoreOf(item) { return Number(item?.vote_average || 0).toFixed(1); }

async function api(path) {
  const response = await fetch(`${API}${path}`, { headers: { accept: "application/json" } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("show"), 3000);
}

function setLoading(on) {
  $("loadingState").classList.toggle("hidden", !on);
  if (on) {
    grid.innerHTML = "";
    $("emptyState").classList.add("hidden");
    $("resultCount").textContent = "";
  }
}

function renderCards(items) {
  state.currentItems = items || [];
  setLoading(false);
  $("resultCount").textContent = `${state.currentItems.length} titles`;
  $("emptyState").classList.toggle("hidden", state.currentItems.length > 0);
  grid.innerHTML = state.currentItems.map((item, index) => {
    const title = titleOf(item);
    const poster = posterOf(item);
    const type = mediaTypeOf(item);
    const year = yearOf(item);
    const rating = item.vote_average ? scoreOf(item) : "";
    return `<article class="movie-card" data-index="${index}" tabindex="0" role="button" aria-label="Open ${escapeHtml(title)}">
      <div class="poster-wrap">
        ${poster ? `<img loading="lazy" src="${escapeHtml(poster)}" alt="${escapeHtml(title)} poster" onerror="this.style.display='none'">` : ""}
        <div class="poster-overlay"></div>
        <span class="poster-badge">${type === "tv" ? "SERIES" : "MOVIE"}</span>
        ${rating ? `<span class="poster-rating">★ ${rating}</span>` : ""}
      </div>
      <div class="card-info"><h3 class="card-title">${escapeHtml(title)}</h3><div class="card-meta"><span>${escapeHtml(year || "—")}</span><span>·</span><span>${type === "tv" ? "TV Series" : "Film"}</span></div></div>
    </article>`;
  }).join("");
}

async function loadHome() {
  state.category = "home";
  setActiveNav("home");
  $("catalogKicker").textContent = "CURATED FOR YOU";
  $("catalogTitle").textContent = "Trending now";
  setLoading(true);
  try {
    const data = await api("/api/tmdb/trending?kind=all");
    renderCards((data.results || []).filter(x => x.poster_path).slice(0, 24));
    const first = state.currentItems.find(x => x.backdrop_path) || state.currentItems[0];
    if (first) {
      $("heroBackdrop").style.backgroundImage = `url('${backdropOf(first)}')`;
      $("heroTitle").innerHTML = `Discover your<br><span>next favourite.</span>`;
      $("heroOverview").textContent = "Search movies and series, match them with MovieBox sources, and test playback from one place.";
    }
  } catch (error) {
    renderCards([]);
    showToast(error.message);
  }
}

function setActiveNav(category) {
  document.querySelectorAll(".nav-link").forEach(button => button.classList.toggle("active", button.dataset.category === category));
}

async function loadCategory(category) {
  if (category === "home") return loadHome();
  state.category = category;
  setActiveNav(category);
  const labels = {
    movies: ["MOVIE COLLECTION", "Popular Movies"],
    series: ["SERIES COLLECTION", "Popular Series"],
    kdrama: ["KOREAN STORIES · 한국 드라마", "K-Drama"],
    "korean-movies": ["KOREAN CINEMA · 한국 영화", "Korean Movies"],
    cdrama: ["CHINESE STORIES", "C-Drama"],
    bollywood: ["INDIAN CINEMA", "Bollywood"],
    hollywood: ["ENGLISH-LANGUAGE CINEMA", "Hollywood"],
    anime: ["JAPANESE ANIMATION", "Anime"]
  };
  const [kicker, title] = labels[category] || ["BROWSE", "Titles"];
  $("catalogKicker").textContent = kicker;
  $("catalogTitle").textContent = title;
  setLoading(true);
  try {
    let path;
    if (category === "kdrama") path = "/api/tmdb/kdrama";
    else if (category === "korean-movies") path = "/api/tmdb/korean-movies";
    else path = `/api/tmdb/category?category=${encodeURIComponent(category)}`;
    const data = await api(path);
    const type = category === "movies" || category === "korean-movies" || category === "bollywood" || category === "hollywood" ? "movie" : "tv";
    renderCards((data.results || []).map(item => ({ ...item, media_type: type })).filter(x => x.poster_path).slice(0, 30));
  } catch (error) {
    renderCards([]);
    showToast(error.message);
  }
}

async function searchTitles(query) {
  const value = query.trim();
  if (!value) return;
  state.category = "search";
  document.querySelectorAll(".nav-link").forEach(button => button.classList.remove("active"));
  $("catalogKicker").textContent = "SEARCH RESULTS";
  $("catalogTitle").textContent = `Results for “${value}”`;
  setLoading(true);
  try {
    const data = await api(`/api/tmdb/search?query=${encodeURIComponent(value)}`);
    renderCards((data.results || []).filter(x => x.poster_path).slice(0, 30));
    document.getElementById("catalogSection").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    renderCards([]);
    showToast(error.message);
  }
}

function openModal(id) { $(id).classList.remove("hidden"); document.body.style.overflow = "hidden"; }
function closeModal(id) {
  $(id).classList.add("hidden");
  if ($("detailModal").classList.contains("hidden") && $("playerModal").classList.contains("hidden")) document.body.style.overflow = "";
  if (id === "playerModal") stopPlayer();
}

async function openDetails(item) {
  const type = mediaTypeOf(item);
  state.selectedTmdb = { ...item, media_type: type };
  state.selectedDetails = item;
  state.selectedMovieBox = null;
  state.seasons = [];
  state.streams = [];
  $("sourceResults").innerHTML = `<div class="source-placeholder">Choose “Find MovieBox source” to search this title on MovieBox.</div>`;
  $("sourceStatus").textContent = "Not searched";
  $("episodePanel").classList.add("hidden");
  $("detailTitle").textContent = titleOf(item);
  $("detailKicker").textContent = type === "tv" ? "SERIES DETAILS" : "MOVIE DETAILS";
  $("detailMeta").innerHTML = `<span>${escapeHtml(yearOf(item) || "Year unknown")}</span><span>·</span><span>${type === "tv" ? "TV Series" : "Movie"}</span>${item.vote_average ? `<span>·</span><span>★ ${scoreOf(item)}</span>` : ""}`;
  $("detailOverview").textContent = item.overview || "No overview available.";
  const backdrop = backdropOf(item);
  $("detailHero").style.backgroundImage = backdrop ? `url('${backdrop}')` : "none";
  openModal("detailModal");
  try {
    const detail = await api(`/api/tmdb/details?type=${type}&id=${encodeURIComponent(item.id)}`);
    state.selectedDetails = { ...item, ...detail, media_type: type };
    $("detailOverview").textContent = detail.overview || item.overview || "No overview available.";
    const date = detail.release_date || detail.first_air_date || yearOf(item);
    const genres = (detail.genres || []).slice(0, 3).map(g => g.name).join(" · ");
    $("detailMeta").innerHTML = `<span>${escapeHtml(String(date || "").slice(0, 4) || "Year unknown")}</span><span>·</span><span>${type === "tv" ? "TV Series" : "Movie"}</span>${detail.vote_average ? `<span>·</span><span>★ ${Number(detail.vote_average).toFixed(1)}</span>` : ""}${genres ? `<span>·</span><span>${escapeHtml(genres)}</span>` : ""}`;
  } catch (error) {
    console.warn("TMDB detail lookup:", error.message);
  }
}

async function findMovieBoxSource() {
  const item = state.selectedDetails || state.selectedTmdb;
  if (!item) return;
  const title = titleOf(item);
  const year = Number((item.release_date || item.first_air_date || "").slice(0, 4)) || 0;
  $("sourceStatus").textContent = "Searching…";
  $("sourceResults").innerHTML = `<div class="source-placeholder"><span class="loader"></span> Searching MovieBox for ${escapeHtml(title)}…</div>`;
  $("episodePanel").classList.add("hidden");
  try {
    const type = item.media_type || "movie";
    const data = await api(`/api/moviebox/search?title=${encodeURIComponent(title)}&year=${year}&type=${type}`);
    const results = data.results || [];
    $("sourceStatus").textContent = `${results.length} match(es)`;
    if (!results.length) {
      $("sourceResults").innerHTML = `<div class="source-placeholder">No MovieBox match found for this title. Try searching a shorter or alternate title.</div>`;
      return;
    }
    $("sourceResults").innerHTML = results.map((result, index) => `
      <div class="source-result">
        <div class="source-result-main"><div class="source-result-title">${escapeHtml(result.title)}</div><div class="source-result-meta">${escapeHtml(result.year || "Year unknown")} · ${result.media_type === "tv" ? "Series" : "Movie"} · ${escapeHtml(result.subject_id)}</div></div>
        <button class="use-source-button" data-source-index="${index}">Use this source</button>
      </div>`).join("");
    state.movieBoxResults = results;
  } catch (error) {
    $("sourceStatus").textContent = "API error";
    $("sourceResults").innerHTML = `<div class="source-placeholder">${escapeHtml(error.message)}</div>`;
  }
}

async function selectMovieBoxSource(index) {
  const source = state.movieBoxResults?.[index];
  if (!source) return;
  state.selectedMovieBox = source;
  $("episodePanel").classList.remove("hidden");
  $("streamResults").innerHTML = "";
  if (source.media_type === "tv" || state.selectedDetails?.media_type === "tv") {
    await setupEpisodeSelectors(source);
  } else {
    state.seasons = [{ season: 0, episode_count: 1, name: "Movie" }];
    $("seasonSelect").innerHTML = `<option value="0">Movie</option>`;
    $("episodeSelect").innerHTML = `<option value="0">Full movie</option>`;
    $("seasonSelect").closest("label").classList.add("hidden");
    $("episodeSelect").closest("label").classList.add("hidden");
  }
  $("episodePanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
  showToast(`MovieBox source selected: ${source.title}`);
}

async function setupEpisodeSelectors(source) {
  $("seasonSelect").closest("label").classList.remove("hidden");
  $("episodeSelect").closest("label").classList.remove("hidden");
  let seasons = [];
  try {
    const data = await api(`/api/moviebox/seasons?subject_id=${encodeURIComponent(source.subject_id)}`);
    seasons = data.seasons || [];
  } catch (error) {
    console.warn("MovieBox season lookup:", error.message);
  }
  if (!seasons.length) {
    const tmdbSeasons = (state.selectedDetails?.seasons || []).filter(s => Number(s.season_number) > 0);
    seasons = tmdbSeasons.map(s => ({ season: Number(s.season_number), episode_count: Number(s.episode_count || 1), name: s.name || `Season ${s.season_number}` }));
  }
  if (!seasons.length) seasons = [{ season: 1, episode_count: 1, name: "Season 1 (metadata unavailable)" }];
  state.seasons = seasons;
  $("seasonSelect").innerHTML = seasons.map((s, i) => `<option value="${s.season}" ${i === 0 ? "selected" : ""}>${escapeHtml(s.name || `Season ${s.season}`)}</option>`).join("");
  updateEpisodeOptions();
}

function updateEpisodeOptions() {
  const seasonNo = Number($("seasonSelect").value || 1);
  const season = state.seasons.find(s => Number(s.season) === seasonNo) || state.seasons[0];
  const count = Math.max(1, Math.min(Number(season?.episode_count || 1), 100));
  $("episodeSelect").innerHTML = Array.from({ length: count }, (_, i) => `<option value="${i + 1}">Episode ${i + 1}</option>`).join("");
}

async function resolveStreams() {
  const source = state.selectedMovieBox;
  if (!source) return;
  const season = Number($("seasonSelect").value || 0);
  const episode = Number($("episodeSelect").value || 0);
  $("streamResults").innerHTML = `<div class="source-placeholder"><span class="loader"></span> Resolving video sources…</div>`;
  try {
    const params = new URLSearchParams({ subject_id: source.subject_id, season: String(season), episode: String(episode), detail_path: source.detail_path || "" });
    const data = await api(`/api/moviebox/resolve?${params.toString()}`);
    state.streams = data.streams || [];
    state.captions = data.captions || [];
    if (!state.streams.length) throw new Error("No playable streams returned.");
    $("streamResults").innerHTML = state.streams.map((stream, index) => `
      <div class="stream-result"><div><strong>${escapeHtml(stream.quality || stream.format || "Stream")}</strong><small>${escapeHtml(stream.format || "Video")} · ${escapeHtml(stream.source || data.method || "MovieBox")}${stream.size_bytes ? ` · ${(stream.size_bytes / 1048576).toFixed(1)} MB` : ""}</small></div><button data-play-index="${index}">Play source</button></div>`).join("");
    showToast(`${state.streams.length} stream source(s) found`);
  } catch (error) {
    $("streamResults").innerHTML = `<div class="source-placeholder">${escapeHtml(error.message)}</div>`;
  }
}

function resetPlaybackEngine() {
  const video = $("videoPlayer");
  if (state.hls) { try { state.hls.destroy(); } catch {} state.hls = null; }
  if (state.dash) { try { state.dash.reset(); } catch {} state.dash = null; }
  video.removeAttribute("src");
  video.load();
}

function stopPlayer() {
  const video = $("videoPlayer");
  try { video.pause(); } catch {}
  resetPlaybackEngine();
  video.querySelectorAll("track").forEach(track => track.remove());
}

function showPlayer(index) {
  const stream = state.streams[index];
  if (!stream) return;
  stopPlayer();
  const video = $("videoPlayer");
  $("playerTitle").textContent = `${titleOf(state.selectedDetails || state.selectedTmdb)} · ${stream.quality || stream.format}`;
  $("playerFormat").textContent = String(stream.format || "SOURCE").toUpperCase();
  $("playerError").classList.add("hidden");
  $("qualitySelect").innerHTML = state.streams.map((s, i) => `<option value="${i}" ${i === index ? "selected" : ""}>${escapeHtml(s.quality || s.format || `Source ${i + 1}`)}</option>`).join("");
  $("subtitleSelect").innerHTML = `<option value="">Off</option>` + state.captions.map((caption, i) => `<option value="${i}">${escapeHtml(caption.language)}</option>`).join("");
  state.captions.forEach((caption, i) => {
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = caption.language;
    track.srclang = caption.code || "und";
    track.src = caption.url;
    track.dataset.captionIndex = String(i);
    video.appendChild(track);
  });
  openModal("playerModal");
  playStream(index);
}

function playStream(index) {
  const stream = state.streams[index];
  if (!stream) return;
  resetPlaybackEngine();
  const video = $("videoPlayer");
  const url = stream.url;
  const format = String(stream.format || "").toUpperCase();
  const isHls = format.includes("HLS") || url.includes(".m3u8");
  const isDash = format.includes("DASH") || url.includes(".mpd");
  $("playerFormat").textContent = format || (isHls ? "HLS" : isDash ? "DASH" : "MP4");
  $("playerError").classList.add("hidden");
  if (isHls && window.Hls && Hls.isSupported()) {
    state.hls = new Hls({
      enableWorker: true,
      xhrSetup: (xhr) => {
        Object.entries(stream.headers || {}).forEach(([key, value]) => { try { xhr.setRequestHeader(key, value); } catch {} });
      }
    });
    state.hls.loadSource(url);
    state.hls.attachMedia(video);
    state.hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    state.hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data?.fatal) showPlayerError("HLS playback failed. Try another source or quality.");
    });
  } else if (isDash && window.dashjs) {
    state.dash = dashjs.MediaPlayer().create();
    state.dash.initialize(video, url, true);
    state.dash.on(dashjs.MediaPlayer.events.ERROR, () => showPlayerError("DASH playback failed. Try another source or quality."));
  } else {
    video.src = url;
    video.play().catch(() => showPlayerError("The browser could not start this stream. Try another source."));
  }
  $("playerTitle").textContent = `${titleOf(state.selectedDetails || state.selectedTmdb)} · ${stream.quality || stream.format}`;
}

function showPlayerError(message) {
  $("playerError").textContent = message;
  $("playerError").classList.remove("hidden");
}

async function checkHealth() {
  const status = $("apiStatus");
  try {
    const data = await api("/api/health");
    if (data.tmdbConfigured) {
      status.className = "api-status ok";
      status.innerHTML = "<i></i> API connected";
    } else {
      status.className = "api-status bad";
      status.innerHTML = "<i></i> TMDB key missing";
    }
  } catch {
    status.className = "api-status bad";
    status.innerHTML = "<i></i> API offline";
  }
}

// Main interactions
$("mainNav").addEventListener("click", (event) => {
  const button = event.target.closest("[data-category]");
  if (button) loadCategory(button.dataset.category);
});
$("searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  searchTitles($("searchInput").value);
});
$("movieGrid").addEventListener("click", (event) => {
  const card = event.target.closest(".movie-card");
  if (card) openDetails(state.currentItems[Number(card.dataset.index)]);
});
$("movieGrid").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target.closest(".movie-card");
  if (card) { event.preventDefault(); openDetails(state.currentItems[Number(card.dataset.index)]); }
});
$("heroExplore").addEventListener("click", () => $("searchInput").focus());
$("heroKDrama").addEventListener("click", () => loadCategory("kdrama"));
$("kdramaFeatureButton").addEventListener("click", () => loadCategory("kdrama"));
$("refreshButton").addEventListener("click", () => state.category === "search" ? searchTitles($("searchInput").value) : loadCategory(state.category));
$("findMovieBoxButton").addEventListener("click", findMovieBoxSource);
$("sourceResults").addEventListener("click", (event) => {
  const button = event.target.closest("[data-source-index]");
  if (button) selectMovieBoxSource(Number(button.dataset.sourceIndex));
});
$("seasonSelect").addEventListener("change", updateEpisodeOptions);
$("resolveButton").addEventListener("click", resolveStreams);
$("streamResults").addEventListener("click", (event) => {
  const button = event.target.closest("[data-play-index]");
  if (button) showPlayer(Number(button.dataset.playIndex));
});
$("qualitySelect").addEventListener("change", () => playStream(Number($("qualitySelect").value)));
$("subtitleSelect").addEventListener("change", () => {
  const selected = $("subtitleSelect").value;
  const tracks = $("videoPlayer").textTracks;
  for (let i = 0; i < tracks.length; i++) tracks[i].mode = selected !== "" && i === Number(selected) ? "showing" : "disabled";
});
document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => closeModal(button.dataset.close)));
document.querySelectorAll(".modal-backdrop").forEach(backdrop => backdrop.addEventListener("click", (event) => {
  if (event.target === backdrop) closeModal(backdrop.id);
}));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!$("playerModal").classList.contains("hidden")) closeModal("playerModal");
    else if (!$("detailModal").classList.contains("hidden")) closeModal("detailModal");
  }
});
$("mobileSearchButton").addEventListener("click", () => $("searchInput").focus());

checkHealth();
loadHome();
