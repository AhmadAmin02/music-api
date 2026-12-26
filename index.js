import { waitUntil } from "@vercel/functions";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import express from "express";
import { Innertube } from "youtubei.js";

// ===== Cache =====
// Cache memori + penggabungan request yang sama
function createCache({ ttl, max = 500 }) {
  const store = new Map();
  const pending = new Map();

  async function cached(key, load, canStore = () => true) {
    const hit = store.get(key);
    if (hit && hit.expires > Date.now()) return { data: hit.data, source: "HIT" };
    store.delete(key);

    if (!pending.has(key)) {
      const job = load()
        .then((data) => {
          if (canStore(data)) {
            if (store.size >= max) store.delete(store.keys().next().value);
            store.set(key, { data, expires: Date.now() + ttl });
          }
          return data;
        })
        .finally(() => pending.delete(key));
      pending.set(key, job);
    }
    return { data: await pending.get(key), source: "MISS" };
  }
  cached.delete = (key) => store.delete(key);
  return cached;
}

// ===== Pencarian lagu (YouTube Music) =====
const PAGE_SIZE = 10;
const SONGS_ONLY = "EgWKAQIIAWoMEA4QChADEAQQCRAF"; // filter YouTube Music: hanya lagu
const searchCache = createCache({ ttl: 10 * 60 * 1000, max: 200 });

let client;
function getClient() {
  client ??= Innertube.create({
    lang: "id",
    location: "ID",
    retrieve_player: false,          // tidak perlu untuk pencarian
    generate_session_locally: true,
    retrieve_innertube_config: false, // hemat 1 request saat cold start
  }).catch((error) => {
    client = undefined;
    throw error;
  });
  return client;
}
getClient().catch(() => {}); // pemanasan sejak cold start

const text = (node) =>
  node?.simpleText ?? node?.runs?.map((r) => r.text).join("") ?? null;

// "3.45" / "1:02:03" -> detik
function toSeconds(value) {
  if (!value || !/^\d+([.:]\d{1,2}){1,2}$/.test(value)) return null;
  return value.split(/[.:]/).reduce((total, n) => total * 60 + Number(n), 0);
}

const clock = (seconds) => {
  if (seconds === null) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

// "1,2 jt x diputar" -> 1200000 (perkiraan, YouTube Music hanya kirim angka singkat)
const MULTIPLIER = { rb: 1e3, k: 1e3, jt: 1e6, m: 1e9, b: 1e9 }; // lang "id": M = miliar
function toViews(value) {
  const match = value?.match(/^([\d.,]+)\s*(rb|jt|k|m|b)?(?![a-z])/i);
  if (!match) return null;
  const [, digits, unit] = match;
  const number = unit
    ? Number(digits.replace(",", ".")) * MULTIPLIER[unit.toLowerCase()]
    : Number(digits.replace(/\D/g, ""));
  return Math.round(number);
}

// Susun info lagu dari musicResponsiveListItemRenderer
function toSong(item) {
  const id = item.playlistItemData?.videoId;
  const columns = (item.flexColumns ?? []).map(
    (c) => c.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [],
  );
  const title = columns[0]?.map((r) => r.text).join("");
  const meta = columns[1] ?? [];
  const duration = meta.map((r) => toSeconds(r.text)).find((d) => d !== null) ?? null;

  // tolak yang bukan lagu (video klip, unggahan biasa, live)
  const kind =
    item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs
      ?.watchEndpointMusicConfig?.musicVideoType;
  if (!id || !title || !duration || (kind && kind !== "MUSIC_VIDEO_TYPE_ATV")) return null;

  const pageType = (r) =>
    r.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
      ?.browseEndpointContextMusicConfig?.pageType;
  const link = (r) => ({
    id: r.navigationEndpoint?.browseEndpoint?.browseId ?? null,
    name: r.text,
  });

  let artists = meta.filter((r) => pageType(r) === "MUSIC_PAGE_TYPE_ARTIST").map(link);
  if (!artists.length && meta[0]) artists = [{ id: null, name: meta[0].text }];
  const album = meta.find((r) => pageType(r) === "MUSIC_PAGE_TYPE_ALBUM");
  const thumbnails = item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
  const artist = artists.map((a) => a.name).join(", ");

  const viewsShort =
    [...(columns[2] ?? []), ...meta]
      .map((r) => r.text)
      .find((t) => /(diputar|pemutaran|ditonton|plays|views)$/i.test(t)) ??
    (columns[2]?.map((r) => r.text).join("") || null);

  return {
    id,
    type: "song",
    title,
    artist,
    artists,
    album: album ? link(album) : null,
    url: `https://music.youtube.com/watch?v=${id}`,
    duration,
    durationText: clock(duration),
    views: toViews(viewsShort),
    viewsShort,
    explicit: (item.badges ?? []).some(
      (b) => b.musicInlineBadgeRenderer?.icon?.iconType === "MUSIC_EXPLICIT_BADGE",
    ),
    channel: { id: artists[0]?.id ?? null, name: artist },
    thumbnail: thumbnails.at(-1)?.url ?? null,
    thumbnails,
  };
}

// Ambil lagu dan token lanjutan langsung dari JSON mentah
function extract(raw) {
  const videos = new Map();
  let next = null;

  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.musicResponsiveListItemRenderer) {
      const song = toSong(node.musicResponsiveListItemRenderer);
      if (song) videos.set(song.id, song);
      return;
    }
    const token =
      node.nextContinuationData?.continuation ??
      node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (token) next = token;
    Object.values(node).forEach(walk);
  })(raw);

  return { videos: [...videos.values()], next };
}

async function fetchBatch(query, continuation) {
  const yt = await getClient();
  const body = continuation ? { continuation } : { query, params: SONGS_ONLY };
  const response = await yt.actions.execute("/search", {
    ...body, client: "YTMUSIC", parse: false,
  });
  return extract(response.data);
}

// Token halaman berisi posisi pencarian, jadi tidak disimpan di server
const createToken = (state) =>
  Buffer.from(JSON.stringify(state)).toString("base64url");

function readToken(token) {
  try {
    const s = JSON.parse(Buffer.from(token, "base64url").toString());
    const valid =
      typeof s.q === "string" && s.q.length <= 200 &&
      (s.c === null || typeof s.c === "string") &&
      Number.isInteger(s.o) && s.o >= 0 &&
      Number.isInteger(s.p) && s.p >= 1;
    return valid ? s : null;
  } catch {
    return null;
  }
}

const loadBatch = (q, c) =>
  searchCache(
    c ? `c:${c}` : `q:${q.toLowerCase()}`,
    () => fetchBatch(q, c),
    (d) => d.videos.length > 0,
  );

// Siapkan batch untuk halaman berikutnya sebelum diminta
async function prefetch(q, { c, o }) {
  const { data } = await loadBatch(q, c);
  if (data.videos.length - o < PAGE_SIZE && data.next) await loadBatch(q, data.next);
}

async function search({ q, c = null, o = 0, p = 1 }) {
  const results = new Map();
  let source = "HIT";
  let state = { q, c, o };

  // Sambung ke batch berikutnya sampai genap 10 atau hasil habis
  // (maks. 5 batch per halaman sebagai pengaman)
  for (let i = 0; i < 5 && state && results.size < PAGE_SIZE; i++) {
    const batch = await loadBatch(q, state.c);
    if (batch.source === "MISS") source = "MISS";
    const { videos, next } = batch.data;

    let offset = state.o;
    while (offset < videos.length && results.size < PAGE_SIZE) {
      results.set(videos[offset].id, videos[offset]);
      offset++;
    }

    if (offset < videos.length) state = { q, c: state.c, o: offset };
    else state = next ? { q, c: next, o: 0 } : null;
  }

  if (state && results.size) waitUntil(prefetch(q, state).catch(() => {}));

  return {
    source,
    query: q,
    page: p,
    total: results.size,
    nextPageToken: state && results.size ? createToken({ ...state, p: p + 1 }) : null,
    results: [...results.values()],
  };
}

// ===== Lirik sinkron dari LRCLIB (https://lrclib.net) =====
const LRCLIB = "https://lrclib.net/api/search";
const MIN_SIMILARITY = 0.8;
const WAIT_MS = 5000;      // batas tunggu per halaman pencarian

const NOISE = /\b(official|video|audio|lyrics?|lirik|music|mv|m\/v|visuali[sz]er|hd|4k|remaster(ed)?|color coded|terjemahan)\b/i;

function cleanTitle(title = "") {
  return title
    .replace(/[([{【「『][^)\]}】」』]*[)\]}】」』]/g, (part) =>
      NOISE.test(part) || /\b(feat|ft)\b/i.test(part) ? " " : part)
    .replace(/\b(official\s+)?(music|lyrics?|lirik)\s+(video|audio)\b/gi, " ")
    .replace(/\bofficial(\s+(video|audio|mv))?\b|\b(lyrics|lirik)\b/gi, " ")
    .replace(/\b(feat|ft)\.?\s[^-|(\[]*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const norm = (s = "") =>
  s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
    .toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

const squash = (s) => norm(s).replace(/ /g, "");

// Kemiripan teks 0..1 (bigram Dice)
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (s) => Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2));
  const x = grams(a);
  const y = grams(b);
  const total = x.length + y.length;
  let same = 0;
  for (const g of x) {
    const i = y.indexOf(g);
    if (i >= 0) { same++; y.splice(i, 1); }
  }
  return total ? (2 * same) / total : 0;
}

// Pecah "Artis - Judul | Album" menjadi beberapa bagian
const splitTitle = (title) =>
  title.split(/\s+[-–—~:]\s+|\s*[|｜]\s*/).map((p) => p.trim()).filter(Boolean);

// batas jeda lirik terakhir -> akhir video, kalau durasi metadata tidak cocok
const MAX_OUTRO = 45;

// Baca timestamp LRC: waktu lirik terakhir, dan durasi yang tertulis di LRC
// (tag [length:] atau baris kosong penutup), kalau ada
function readSync(lrc) {
  const lines = [...lrc.matchAll(/^((?:\[\d+:\d+(?:[.:]\d+)?\])+)(.*)$/gm)]
    .flatMap(([, tags, words]) => [...tags.matchAll(/\[(\d+):(\d+(?:\.\d+)?)/g)]
      .map((t) => ({ time: Number(t[1]) * 60 + Number(t[2]), words: words.trim() })))
    .sort((a, b) => a.time - b.time);
  const sung = lines.filter((l) => l.words).at(-1);
  const tag = lrc.match(/\[length:\s*(\d+):(\d+(?:\.\d+)?)\s*\]/i);
  const end = lines.at(-1);
  return {
    last: sung?.time ?? null,
    declared: tag ? Number(tag[1]) * 60 + Number(tag[2])
      : end && !end.words ? end.time : null,
  };
}

function pickLyrics(video, items) {
  const title = cleanTitle(video.title);
  const parts = [title, ...splitTitle(title)].map((p) =>
    norm(p.replace(/["“”]|\([^)]*\)|\[[^\]]*\]/g, " ")));
  const haystack = squash(`${video.title} ${video.channel?.name ?? ""}`);

  let best = null;
  for (const item of items) {
    if (!item.syncedLyrics) continue;
    // lirik yang melewati akhir video pasti bukan versi ini
    const { last, declared } = readSync(item.syncedLyrics);
    if (last === null || last > video.duration) continue;
    const exactSync = declared !== null && Math.round(declared) === video.duration;
    const exact = exactSync || Math.round(item.duration) === video.duration;

    const track = norm(cleanTitle(item.trackName).replace(/\([^)]*\)|\[[^\]]*\]/g, " "));
    if (!track) continue;
    const artistOk = (item.artistName ?? "")
      .split(/,|&|;|\bfeat\.?\b|\bft\.?\b/i)
      .map(squash)
      .some((a) => a.length >= 3 && haystack.includes(a));
    let score = Math.max(...parts.map((p) => similarity(p, track)));
    if (artistOk && ` ${norm(title)} `.includes(` ${track} `)) score = Math.max(score, 0.9);

    // judul satu kata terlalu umum, jadi artisnya juga harus cocok
    if (score < MIN_SIMILARITY || (!artistOk && !track.includes(" "))) continue;

    // metadata beda: percaya timestamp, tapi judul dan artis harus kuat
    if (!exact && !(artistOk && score >= 0.9 && video.duration - last <= MAX_OUTRO)) continue;

    const rank = score + (artistOk ? 0.5 : 0) + (exact ? 1 : 0) + (last / video.duration) * 0.01;
    if (!best || rank > best.rank) best = { rank, item, score, durationMatch: exact ? "exact" : "sync" };
  }
  if (!best) return null;

  const { item, score, durationMatch } = best;
  return {
    id: item.id,
    trackName: item.trackName,
    artistName: item.artistName,
    albumName: item.albumName,
    duration: item.duration,
    similarity: Number(score.toFixed(2)),
    durationMatch,
    syncedLyrics: item.syncedLyrics,
  };
}

async function searchLyrics(q) {
  const response = await fetch(`${LRCLIB}?${new URLSearchParams({ q })}`, {
    signal: AbortSignal.timeout(8000),
    headers: { "User-Agent": "yt-search-api/1.0" },
  });
  if (!response.ok) throw new Error(`LRCLIB HTTP ${response.status}`);
  return response.json();
}

async function findLyrics(video) {
  const parts = splitTitle(cleanTitle(video.title));
  const full = parts.slice(0, 2).join(" ");
  const title = cleanTitle(video.title);
  const queries = [`${title} ${video.artists?.[0]?.name ?? ""}`, title, full];

  // jalankan semua pencarian, gabungkan hasilnya, lalu ambil 1 yang paling mirip
  const unique = [...new Set(queries.map((s) => norm(s)).filter(Boolean))];
  const responses = await Promise.allSettled(unique.map(searchLyrics));
  const items = responses.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  const found = pickLyrics(video, items);
  // kalau ada yang gagal dan belum ketemu, jangan simpan sebagai "tidak ada"
  const failed = responses.find((r) => r.status === "rejected");
  if (!found && failed) throw failed.reason;
  return found;
}

const lyricsCache = createCache({ ttl: 24 * 3600 * 1000, max: 1000 });

// Tambahkan field "lyrics" ke tiap video.
// complete = false kalau ada yang gagal atau belum selesai.
async function attachLyrics(videos) {
  let complete = true;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(resolve, WAIT_MS, undefined);
  });

  const results = await Promise.all(videos.map(async (video) => {
    if (!video.duration) return { ...video, lyrics: null };
    const job = lyricsCache(video.id, () => findLyrics(video))
      .then((r) => r.data)
      .catch(() => undefined);
    waitUntil(job); // yang lambat tetap selesai dan masuk cache
    const lyrics = await Promise.race([job, deadline]);
    if (lyrics === undefined) complete = false;
    return { ...video, lyrics: lyrics ?? null };
  }));

  clearTimeout(timer);
  return { results, complete };
}

// ===== Converter =====
const UPSTREAM = "https://ht.flvto.online/converter";
const TTL_SECONDS = Number(process.env.CACHE_TTL_SECONDS || 1800);
const convertCache = createCache({ ttl: TTL_SECONDS * 1000 });

const isReady = (data) => data?.status === "ok" && Boolean(data.link);

function getVideoId(input = "") {
  const value = String(input).trim();
  if (/^[\w-]{11}$/.test(value)) return value;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^(www|m|music)\./, "");
    let id = null;
    if (host === "youtu.be") id = url.pathname.split("/")[1];
    else if (host === "youtube.com") {
      id = url.searchParams.get("v")
        || url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/)?.[1];
    }
    return /^[\w-]{11}$/.test(id || "") ? id : null;
  } catch {
    return null;
  }
}

async function fetchUpstream(id, fileType) {
  const response = await fetch(UPSTREAM, {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    headers: {
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Referer: "https://ht.flvto.online/",
      Origin: "https://ht.flvto.online",
    },
    body: JSON.stringify({ id, fileType }),
  });
  if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`);
  return response.json();
}

const convert = (id, type) =>
  convertCache(`${id}:${type}`, () => fetchUpstream(id, type), isReady);

// ===== API =====
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true); // supaya req.protocol = https di Vercel

app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Cache-Control", "no-store");
  next();
});

function cdnCache(res, seconds, stale = 0) {
  res.set("Cache-Control", "public, max-age=60");
  const swr = stale ? `, stale-while-revalidate=${stale}` : "";
  res.set("Vercel-CDN-Cache-Control", `max-age=${seconds}${swr}`);
}

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

app.get("/", (req, res) => {
  res.json({
    success: true,
    endpoints: [
      "/api/search?q=<kata kunci>",
      "/api/search/next?token=<nextPageToken>",
      "/api/convert?url=<link atau id YouTube>&type=mp3",
      "/api/mp3?id=<id video>",
      "/api/download?id=<id video>&type=mp3",
    ],
  });
});

async function sendSearch(res, state) {
  try {
    const { source, ...data } = await search(state);
    const { results, complete } = await attachLyrics(data.results);
    // jangan simpan di CDN kalau liriknya belum lengkap
    if (data.total && complete) cdnCache(res, 600, 3600); // hasil lama tampil dulu, diperbarui di belakang
    res.set("X-Cache", source);
    res.json({ success: true, ...data, results });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Pencarian YouTube gagal");
  }
}

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q || q.length > 200) return fail(res, 400, "Parameter q tidak valid");
  await sendSearch(res, { q });
});

app.get("/api/search/next", async (req, res) => {
  const state = readToken(String(req.query.token || ""));
  if (!state) return fail(res, 400, "Token tidak valid atau kedaluwarsa");
  await sendSearch(res, state);
});

app.get("/api/convert", async (req, res) => {
  const id = getVideoId(req.query.url || req.query.id);
  const type = String(req.query.type || "mp3").toLowerCase();
  if (!id) return fail(res, 400, "Parameter url/id tidak valid");
  if (!["mp3", "mp4"].includes(type)) return fail(res, 400, "type harus mp3 atau mp4");

  try {
    const { data, source } = await convert(id, type);
    const ready = isReady(data);
    if (ready) cdnCache(res, TTL_SECONDS);
    res.set("X-Cache", source);
    // Ganti link unduhan asli dengan endpoint pemutar kita
    const result = ready && type === "mp3"
      ? { ...data, link: `${req.protocol}://${req.get("host")}/api/mp3?id=${id}` }
      : data;
    const download = ready
      ? `${req.protocol}://${req.get("host")}/api/download?id=${id}&type=${type}`
      : null;
    res.status(ready ? 200 : 202).json({
      success: ready, id, type, result: download ? { ...result, download } : result,
    });
  } catch (error) {
    const timeout = error.name === "TimeoutError";
    fail(res, timeout ? 504 : 502, timeout ? "Upstream terlalu lama merespons" : error.message);
  }
});

// Ambil file audio; Range diteruskan supaya bisa di-seek
async function openAudio(link, range, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000); // hanya untuk menunggu header
  try {
    return await fetch(link, {
      signal: AbortSignal.any([signal, controller.signal]),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
        Referer: "https://ht.flvto.online/",
        ...(range && { Range: range }),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

app.get("/api/mp3", async (req, res) => {
  const id = getVideoId(req.query.id || req.query.url);
  if (!id) return fail(res, 400, "Parameter id tidak valid");

  const abort = new AbortController();
  res.on("close", () => abort.abort());

  try {
    let upstream;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data } = await convert(id, "mp3");
      if (!isReady(data)) return fail(res, 202, "Audio masih diproses, coba lagi");
      upstream = await openAudio(data.link, req.headers.range, abort.signal);
      const isFile = !upstream.headers.get("content-type")?.includes("text/html");
      if ((upstream.ok && isFile) || upstream.status === 416) break;
      await upstream.body?.cancel();
      convertCache.delete(`${id}:mp3`); // link kedaluwarsa, minta yang baru
      upstream = null;
    }
    if (!upstream) return fail(res, 502, "File audio tidak bisa diambil");

    res.status(upstream.status);
    res.set({
      "Content-Type": "audio/mpeg",
      "Content-Disposition": `inline; filename="${id}.mp3"`,
      "Accept-Ranges": "bytes",
    });
    for (const name of ["content-length", "content-range"]) {
      const value = upstream.headers.get(name);
      if (value) res.set(name, value);
    }
    if (!upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    if (res.headersSent || abort.signal.aborted) return res.destroy();
    console.error(error);
    fail(res, 502, "Gagal memutar audio");
  }
});

app.get("/api/download", async (req, res) => {
  const id = getVideoId(req.query.id || req.query.url);
  const type = String(req.query.type || "mp3").toLowerCase();
  if (!id) return fail(res, 400, "Parameter id/url tidak valid");
  if (!["mp3", "mp4"].includes(type)) return fail(res, 400, "type harus mp3 atau mp4");

  try {
    const { data } = await convert(id, type);
    if (!isReady(data)) return fail(res, 202, "File masih diproses, coba lagi");
    res.redirect(302, data.link);
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil link unduhan");
  }
});

app.use((req, res) => fail(res, 404, "Endpoint tidak ditemukan"));

if (!process.env.VERCEL) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`http://localhost:${port}`));
}

export default app;