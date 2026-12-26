import { waitUntil } from "@vercel/functions";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import express from "express";
import { Innertube } from "youtubei.js";
import { createDbApi } from "./db-api.js";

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

// Sampul YouTube Music bisa diperbesar lewat parameter ukuran di URL
const toHD = (url, size = 900) =>
  url?.replace(/=w\d+-h\d+/, `=w${size}-h${size}`) ?? null;

// Susun info lagu dari musicResponsiveListItemRenderer
function toSong(item, allowVideo = false) {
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
  // live tidak punya durasi, jadi ikut tertolak
  if (!id || !title || !duration) return null;
  if (!allowVideo && kind && kind !== "MUSIC_VIDEO_TYPE_ATV") return null;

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
    thumbnail: toHD(thumbnails.at(-1)?.url),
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

// ===== Album & artis =====
const PER_PAGE = { videos: 3, artists: 2, albums: 3, playlists: 2, channels: 1 };

// Penanda pendek berdasarkan nama, supaya artis/album yang sama tidak muncul lagi
const keyOf = (c) =>
  createHash("sha1")
    .update(`${c.type}:${c.name ?? c.title}:${c.artist ?? c.author ?? ""}`.toLowerCase())
    .digest("base64url")
    .slice(0, 8);
const FILTERS = {
  albums: "EgWKAQIYAWoMEA4QChADEAQQCRAF",
  artists: "EgWKAQIgAWoMEA4QChADEAQQCRAF",
  playlists: "EgeKAQQoAEABagwQDhAKEAMQBBAJEAU%3D", // playlist komunitas
  videos: "EgWKAQIQAWoMEA4QChADEAQQCRAF",
  channels: "EgWKAQJYAWoMEA4QChADEAQQCRAF", // profil/channel
};
const extraCache = createCache({ ttl: 10 * 60 * 1000, max: 200 });

function toCard(item, kind) {
  if (kind === "videos") {
    const video = toSong(item, true);
    return video && {
      ...video,
      type: "video",
      url: `https://www.youtube.com/watch?v=${video.id}`,
      thumbnail: `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`,
    };
  }
  const id = item.navigationEndpoint?.browseEndpoint?.browseId;
  const [head = [], meta = []] = (item.flexColumns ?? []).map(
    (c) => c.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [],
  );
  const name = head.map((r) => r.text).join("");
  if (!id || !name) return null;

  const thumbnail = toHD(
    item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url,
  );
  const url = `https://music.youtube.com/browse/${id}`;
  const parts = meta.map((r) => r.text).join("").split(" • ");

  if (kind === "artists" || kind === "channels") {
    return { id, type: kind === "artists" ? "artist" : "channel", name, info: parts.slice(1).join(" • ") || null, url, thumbnail };
  }
  if (kind === "playlists") {
    const details = parts[0] === "Playlist" ? parts.slice(1) : parts;
    const playlistId = id.replace(/^VL/, "");
    return {
      id: playlistId,
      type: "playlist",
      title: name,
      author: details[0] || null,
      info: details.slice(1).join(" • ") || null,
      url: `https://music.youtube.com/playlist?list=${playlistId}`,
      thumbnail,
    };
  }
  const year = /^(19|20)\d\d$/.test(parts.at(-1)) ? Number(parts.pop()) : null;
  return {
    id,
    type: "album",
    title: name,
    albumType: parts[0] || null, // Album / Single / EP
    artist: parts.slice(1).join(", ") || null,
    year,
    url,
    thumbnail,
  };
}

async function fetchCards(q, kind) {
  const yt = await getClient();
  const cards = new Map();
  let body = { query: q, params: FILTERS[kind] };

  // maks. 3 batch supaya halaman berikutnya masih punya stok
  for (let i = 0; i < 3 && body; i++) {
    const response = await yt.actions.execute("/search", {
      ...body, client: "YTMUSIC", parse: false,
    });
    let next = null;
    (function walk(node) {
      if (!node || typeof node !== "object") return;
      if (node.musicResponsiveListItemRenderer) {
        const card = toCard(node.musicResponsiveListItemRenderer, kind);
        if (card && !cards.has(keyOf(card))) cards.set(keyOf(card), card);
        return;
      }
      const token =
        node.nextContinuationData?.continuation ??
        node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (token) next = token;
      Object.values(node).forEach(walk);
    })(response.data);
    body = next ? { continuation: next } : null;
  }
  return [...cards.values()];
}

// Kalau album/artis gagal, lagu tetap ditampilkan
async function searchExtras(q) {
  let failed = false;
  const load = async (kind) => {
    try {
      const { data } = await extraCache(
        `${kind}:${q.toLowerCase()}`,
        () => fetchCards(q, kind),
        (d) => d.length > 0,
      );
      return data;
    } catch (error) {
      console.error(error);
      failed = true;
      return [];
    }
  };
  const kinds = Object.keys(FILTERS);
  const lists = await Promise.all(kinds.map(load));
  return { data: Object.fromEntries(kinds.map((kind, i) => [kind, lists[i]])), failed };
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
      Number.isInteger(s.p) && s.p >= 1 &&
      (s.t === undefined || TYPES.includes(s.t)) &&
      (s.x === undefined ||
        (Array.isArray(s.x) && s.x.length <= 400 && s.x.every((k) => typeof k === "string")));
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

async function search({ q, c = null, o = 0, p = 1, d = false }) {
  const results = new Map();
  let source = "HIT";
  let state = d ? null : { q, c, o }; // d = lagu sudah habis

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
    next: state && results.size ? state : null,
    results: [...results.values()],
  };
}

// ===== Lirik sinkron dari LRCLIB (https://lrclib.net) =====
const LRCLIB = "https://lrclib.net/api/search";
const MIN_SIMILARITY = 0.8;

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

// ===== Terjemahan lirik (endpoint gratis Google Translate, tidak resmi) =====
const DEFAULT_LANG = process.env.LYRICS_LANG || "id";
const translationCache = createCache({ ttl: 24 * 3600 * 1000, max: 1000 });

async function googleTranslate(input, target) {
  const response = await fetch("https://translate.googleapis.com/translate_a/single", {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ client: "gtx", sl: "auto", tl: target, dt: "t", q: input }),
  });
  if (!response.ok) throw new Error(`Translate HTTP ${response.status}`);
  const data = await response.json();
  return { text: data[0].map((part) => part[0]).join(""), lang: data[2] };
}

// Terjemahkan teksnya saja, timestamp dipasang lagi seperti aslinya
async function translateLrc(lrc, target) {
  const lines = lrc.split(/\r?\n/).map((line) => {
    const match = line.match(/^((?:\[\d+:\d+(?:[.:]\d+)?\])+)(\s*)(.*)$/);
    return match ? { tags: match[1] + match[2], words: match[3] } : { tags: line, words: "" };
  });
  const words = lines.map((l) => l.words).filter((w) => w.trim());
  if (!words.length) return { language: null, translatedLyrics: null };

  // kirim per potongan supaya tidak terlalu panjang
  const chunks = [[]];
  let size = 0;
  for (const word of words) {
    if (size + word.length > 3000 && chunks.at(-1).length) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1).push(word);
    size += word.length + 1;
  }

  const translated = [];
  let language = null;
  for (const chunk of chunks) {
    const result = await googleTranslate(chunk.join("\n"), target);
    const output = result.text.split("\n");
    if (output.length !== chunk.length) throw new Error("Jumlah baris terjemahan tidak sama");
    translated.push(...output);
    language ??= result.lang;
  }
  // sudah dalam bahasa tujuan, tidak perlu diterjemahkan
  if (language === target) return { language, translatedLyrics: null };

  let i = 0;
  return {
    language,
    translatedLyrics: lines
      .map((l) => l.tags + (l.words.trim() ? translated[i++].trim() : l.words))
      .join("\n"),
  };
}

const lyricsCache = createCache({ ttl: 24 * 3600 * 1000, max: 1000 });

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
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE");
    return res.sendStatus(204);
  }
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
      "/api/search?q=<kata kunci>&type=<song|video|artist|album|playlist|channel, opsional>",
      "/api/search/next?token=<nextPageToken>",
      "/api/lyrics?title=<judul>&artist=<artis>&duration=<detik>&lang=id",
      "/api/languages?hl=id",
      "/api/auth/device", "/api/me",
      "/api/me/likes", "/api/me/downloads", "/api/me/history", "/api/me/playlists",
      "/api/rising?country=ID",
      "/api/trending?country=ID",
      "/api/trending/countries",
      "/api/picks?country=ID",
      "/api/mix?id=<id lagu yang diputar>&token=<nextPageToken>",
      "/api/album?id=<id album>",
      "/api/recommendations?id=<id video, opsional>",
      "/api/playlist?id=<id playlist>&token=<nextPageToken>",
      "/api/convert?url=<link atau id YouTube>&type=mp3",
      "/api/mp3?id=<id video>",
      "/api/download?id=<id video>&type=mp3",
    ],
  });
});

// Selipkan artis & album di posisi acak di antara lagu
function mix(songs, extras) {
  const mixed = [...songs];
  for (const item of extras) {
    mixed.splice(Math.floor(Math.random() * (mixed.length + 1)), 0, item);
  }
  return mixed;
}

async function sendSearch(res, state) {
  try {
    const [{ source, next, ...data }, extra] = await Promise.all([
      search(state),
      searchExtras(state.q),
    ]);
    const { results } = data;

    // ambil artis/album yang belum pernah tampil
    const seen = new Set(state.x ?? []);
    const picked = [];
    let remaining = false;
    for (const [kind, limit] of Object.entries(PER_PAGE)) {
      const fresh = extra.data[kind].filter((c) => !seen.has(keyOf(c)));
      for (const card of fresh.slice(0, limit)) {
        seen.add(keyOf(card));
        picked.push(card);
      }
      if (fresh.length > limit) remaining = true;
    }

    // lanjut selama masih ada lagu, artis, atau album
    const following = next ?? (remaining ? { q: state.q, c: null, o: 0 } : null);
    const nextPageToken = following && seen.size <= 400
      ? createToken({ ...following, d: !next, p: data.page + 1, x: [...seen] })
      : null;

    const mixed = mix(results, picked);
    // jangan simpan di CDN kalau datanya belum lengkap
    if (mixed.length && !extra.failed) cdnCache(res, 600, 3600);
    res.set("X-Cache", source);
    res.json({ success: true, ...data, total: mixed.length, nextPageToken, results: mixed });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Pencarian YouTube gagal");
  }
}

// ===== Pencarian satu tipe saja (?type=) =====
const TYPES = ["song", "video", "artist", "album", "playlist", "channel"];
const typedCache = createCache({ ttl: 10 * 60 * 1000, max: 300 });

async function fetchTyped(type, q, continuation) {
  const yt = await getClient();
  const params = type === "song" ? SONGS_ONLY : FILTERS[`${type}s`];
  const response = await yt.actions.execute("/search", {
    ...(continuation ? { continuation } : { query: q, params }),
    client: "YTMUSIC",
    parse: false,
  });

  const items = [];
  let next = null;
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    const row = node.musicResponsiveListItemRenderer;
    if (row) {
      const item = type === "song" ? toSong(row) : toCard(row, `${type}s`);
      if (item) items.push(item);
      return;
    }
    const token =
      node.nextContinuationData?.continuation ??
      node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (token) next = token;
    Object.values(node).forEach(walk);
  })(response.data);
  return { items, next };
}

async function sendTyped(res, { q, t, c = null, o = 0, p = 1 }) {
  try {
    const results = new Map();
    let state = { c, o };

    // sambung batch sampai genap 10 atau hasil habis
    for (let i = 0; i < 5 && state && results.size < PAGE_SIZE; i++) {
      const { data } = await typedCache(
        state.c ? `${t}:c:${state.c}` : `${t}:q:${q.toLowerCase()}`,
        () => fetchTyped(t, q, state.c),
        (d) => d.items.length > 0,
      );
      let offset = state.o;
      while (offset < data.items.length && results.size < PAGE_SIZE) {
        results.set(data.items[offset].id, data.items[offset]);
        offset++;
      }
      if (offset < data.items.length) state = { c: state.c, o: offset };
      else state = data.next ? { c: data.next, o: 0 } : null;
    }

    if (results.size) cdnCache(res, 600, 3600);
    res.json({
      success: true,
      query: q,
      type: t,
      page: p,
      total: results.size,
      nextPageToken: state && results.size
        ? createToken({ q, t, ...state, p: p + 1 })
        : null,
      results: [...results.values()],
    });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Pencarian YouTube gagal");
  }
}

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q || q.length > 200) return fail(res, 400, "Parameter q tidak valid");
  const type = String(req.query.type || "").toLowerCase().replace(/s$/, "");
  if (!type) return sendSearch(res, { q });
  if (!TYPES.includes(type)) return fail(res, 400, `type harus salah satu: ${TYPES.join(", ")}`);
  await sendTyped(res, { q, t: type });
});

app.get("/api/search/next", async (req, res) => {
  const state = readToken(String(req.query.token || ""));
  if (!state) return fail(res, 400, "Token tidak valid atau kedaluwarsa");
  await (state.t ? sendTyped(res, state) : sendSearch(res, state));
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

// Lirik sinkron + terjemahan. title, artist, duration diambil dari hasil pencarian
app.get("/api/lyrics", async (req, res) => {
  const title = String(req.query.title || "").trim();
  const artist = String(req.query.artist || "").trim();
  const duration = Number(req.query.duration);
  const lang = String(req.query.lang || DEFAULT_LANG);
  if (!title || title.length > 200) return fail(res, 400, "Parameter title tidak valid");
  if (!artist || artist.length > 200) return fail(res, 400, "Parameter artist tidak valid");
  if (!Number.isInteger(duration) || duration <= 0) return fail(res, 400, "Parameter duration tidak valid");
  if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang)) return fail(res, 400, "Parameter lang tidak valid");

  try {
    const video = {
      title,
      duration,
      artists: [{ name: artist.split(",")[0].trim() }],
      channel: { name: artist },
    };
    const key = JSON.stringify([title, artist, duration]).toLowerCase();
    const { data: lyrics, source } = await lyricsCache(key, () => findLyrics(video));
    if (!lyrics) return fail(res, 404, "Lirik tidak ditemukan");

    // kalau terjemahan gagal, lirik asli tetap dikirim
    let translation = { language: null, translatedLyrics: null };
    let translated = true;
    try {
      ({ data: translation } = await translationCache(
        `${lang}:${lyrics.id}`,
        () => translateLrc(lyrics.syncedLyrics, lang),
      ));
    } catch (error) {
      console.error(error);
      translated = false;
    }

    if (translated) cdnCache(res, 86400);
    res.set("X-Cache", source);
    res.json({ success: true, ...lyrics, target: lang, ...translation });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil lirik");
  }
});

// Daftar semua bahasa terjemahan, diambil langsung dari Google Translate
const languageCache = createCache({ ttl: 24 * 3600 * 1000, max: 50 });

app.get("/api/languages", async (req, res) => {
  const hl = String(req.query.hl || "id"); // bahasa untuk nama-namanya
  if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(hl)) return fail(res, 400, "Parameter hl tidak valid");

  try {
    const { data, source } = await languageCache(hl, async () => {
      const response = await fetch(
        `https://translate.googleapis.com/translate_a/l?client=gtx&hl=${hl}`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (!response.ok) throw new Error(`Translate HTTP ${response.status}`);
      const { tl = {} } = await response.json();
      const list = Object.entries(tl)
        .map(([code, name]) => ({ code, name }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!list.length) throw new Error("Daftar bahasa kosong");
      return list;
    });
    cdnCache(res, 86400);
    res.set("X-Cache", source);
    res.json({ success: true, total: data.length, languages: data });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil daftar bahasa");
  }
});

// ===== Isi playlist =====
const playlistCache = createCache({ ttl: 10 * 60 * 1000, max: 200 });

// Susunan kolom di playlist beda dengan pencarian, jadi disamakan dulu
function toPlaylistSong(item) {
  const [title, ...others] = item.flexColumns ?? [];
  const runs = [
    ...others.flatMap((c) => c.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? []),
    ...(item.fixedColumns ?? []).flatMap(
      (c) => c.musicResponsiveListItemFixedColumnRenderer?.text?.runs ?? [],
    ),
  ];
  const kind =
    item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs
      ?.watchEndpointMusicConfig?.musicVideoType;
  const song = toSong({
    ...item,
    flexColumns: [title, { musicResponsiveListItemFlexColumnRenderer: { text: { runs } } }]
      .filter(Boolean),
  }, true);
  if (song && kind && kind !== "MUSIC_VIDEO_TYPE_ATV") {
    song.type = "video";
    song.url = `https://www.youtube.com/watch?v=${song.id}`;
  }
  return song;
}

function findToken(node) {
  if (!node || typeof node !== "object") return null;
  if (node.continuationCommand?.token) return node.continuationCommand.token;
  for (const child of Object.values(node)) {
    const token = findToken(child);
    if (token) return token;
  }
  return null;
}

async function fetchPlaylist(id, continuation) {
  const yt = await getClient();
  const response = await yt.actions.execute("/browse", {
    ...(continuation ? { continuation } : { browseId: `VL${id}` }),
    client: "YTMUSIC",
    parse: false,
  });

  const songs = [];
  let next = null;
  let rows = 0;
  // inside = sedang di daftar lagu playlist (bukan bagian rekomendasi)
  (function walk(node, inside) {
    if (!node || typeof node !== "object") return;
    if (node.musicResponsiveListItemRenderer) {
      rows++;
      const song = inside && toPlaylistSong(node.musicResponsiveListItemRenderer);
      if (song) songs.push(song);
      return;
    }
    if (inside && node.continuationItemRenderer) {
      next = findToken(node.continuationItemRenderer) ?? next;
      return;
    }
    if (inside && node.nextContinuationData) next = node.nextContinuationData.continuation;
    for (const [key, child] of Object.entries(node)) {
      walk(child, inside ||
        /^(musicPlaylistShelfRenderer|musicPlaylistShelfContinuation|musicShelfRenderer|musicShelfContinuation|appendContinuationItemsAction)$/
          .test(key));
    }
  })(response.data, false);

  // bantuan debug kalau hasilnya kosong
  if (!songs.length) {
    console.warn("Playlist kosong", {
      id, rows, keys: Object.keys(response.data ?? {}),
      contents: Object.keys(response.data?.contents ?? {}),
    });
  }
  return { songs, next };
}

app.get("/api/playlist", async (req, res) => {
  const id = String(req.query.id || "").replace(/^VL/, "");
  const token = String(req.query.token || "");
  if (!/^[\w-]{10,100}$/.test(id)) return fail(res, 400, "Parameter id tidak valid");
  if (token.length > 5000) return fail(res, 400, "Token tidak valid");

  try {
    const { data, source } = await playlistCache(
      `${id}:${token}`,
      () => fetchPlaylist(id, token),
      (d) => d.songs.length > 0,
    );
    if (data.songs.length) cdnCache(res, 600, 3600);
    res.set("X-Cache", source);
    res.json({
      success: true,
      id,
      total: data.songs.length,
      nextPageToken: data.next,
      results: data.songs,
    });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil playlist");
  }
});

// ===== Trending / chart YouTube Music =====
const trendingCache = createCache({ ttl: 60 * 60 * 1000, max: 100 });
const TRENDS = { ARROW_DROP_UP: "up", ARROW_DROP_DOWN: "down", ARROW_CHART_NEUTRAL: "neutral" };
const joinRuns = (runs) => runs?.map((r) => r.text).join("") || null;

async function fetchCharts(country) {
  const yt = await getClient();
  const response = await yt.actions.execute("/browse", {
    browseId: "FEmusic_charts",
    formData: { selectedValues: [country] },
    client: "YTMUSIC",
    parse: false,
  });

  const playlists = new Map();
  const artists = new Map();
  (function walk(node) {
    if (!node || typeof node !== "object") return;

    const card = node.musicTwoRowItemRenderer;
    if (card) {
      const browseId = card.navigationEndpoint?.browseEndpoint?.browseId;
      if (browseId?.startsWith("VL")) {
        const id = browseId.slice(2);
        playlists.set(id, {
          id,
          type: "playlist",
          title: joinRuns(card.title?.runs),
          info: joinRuns(card.subtitle?.runs),
          url: `https://music.youtube.com/playlist?list=${id}`,
          thumbnail: toHD(
            card.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url,
          ),
        });
      }
      return;
    }

    const row = node.musicResponsiveListItemRenderer;
    if (row) {
      const artist = toCard(row, "artists");
      if (artist?.id.startsWith("UC")) {
        const index = row.customIndexColumn?.musicCustomIndexColumnRenderer;
        artists.set(artist.id, {
          ...artist,
          rank: Number(joinRuns(index?.text?.runs)) || null,
          trend: TRENDS[index?.icon?.iconType] ?? null,
        });
      }
      return;
    }
    Object.values(node).forEach(walk);
  })(response.data);

  // lagu/video trending diambil dari playlist chart (utamakan yang berjudul "Trending")
  const list = [...playlists.values()];
  const chart = list.find((p) => /trending/i.test(p.title)) ?? list[0];
  const songs = chart ? (await fetchPlaylist(chart.id)).songs : [];

  return {
    chart: chart ? { id: chart.id, title: chart.title } : null,
    trending: songs.map((song, i) => ({ ...song, rank: i + 1 })),
    artists: [...artists.values()],
    playlists: list,
  };
}

// Daftar negara diambil dari menu pilihan negara di halaman chart
const countryCache = createCache({ ttl: 24 * 3600 * 1000, max: 2 });

async function fetchCountries() {
  const yt = await getClient();
  const response = await yt.actions.execute("/browse", {
    browseId: "FEmusic_charts", client: "YTMUSIC", parse: false,
  });

  // kode negara disimpan terpisah dari namanya, dihubungkan lewat entity key
  const codes = new Map(
    (response.data?.frameworkUpdates?.entityBatchUpdate?.mutations ?? []).map((m) => [
      m.entityKey,
      m.payload?.musicFormBooleanChoice?.opaqueToken,
    ]),
  );

  const countries = new Map();
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    const item = node.musicMultiSelectMenuItemRenderer;
    if (item) {
      const code = codes.get(item.formItemEntityKey);
      if (/^[A-Z]{2}$/.test(code ?? "")) {
        countries.set(code, { code, name: joinRuns(item.title?.runs) });
      }
      return;
    }
    Object.values(node).forEach(walk);
  })(response.data);
  return [...countries.values()];
}

app.get("/api/trending/countries", async (req, res) => {
  try {
    const { data, source } = await countryCache(
      "all", fetchCountries, (d) => d.length > 0,
    );
    if (!data.length) return fail(res, 502, "Daftar negara tidak terbaca");
    cdnCache(res, 86400);
    res.set("X-Cache", source);
    res.json({ success: true, total: data.length, countries: data });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil daftar negara");
  }
});

app.get("/api/trending", async (req, res) => {
  const country = String(req.query.country || "ID").toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return fail(res, 400, "Parameter country tidak valid");

  try {
    const complete = (d) => d.trending.length > 0 && d.artists.length > 0;
    const { data, source } = await trendingCache(country, () => fetchCharts(country), complete);
    if (complete(data)) cdnCache(res, 3600, 3600);
    res.set("X-Cache", source);
    res.json({ success: true, country, ...data });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil trending");
  }
});

// ===== Pilihan & rekomendasi =====
const radioCache = createCache({ ttl: 30 * 60 * 1000, max: 300 });

function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

async function chartSongs(country) {
  const { data } = await trendingCache(
    country,
    () => fetchCharts(country),
    (d) => d.trending.length > 0 && d.artists.length > 0,
  );
  return data.trending.map(({ rank, ...song }) => song);
}

// Radio YouTube Music: lagu/video yang mirip dengan satu lagu
async function fetchRadio(id, continuation) {
  const yt = await getClient();
  const response = await yt.actions.execute("/next", {
    ...(continuation ? { continuation } : { videoId: id, playlistId: `RDAMVM${id}` }),
    client: "YTMUSIC",
    parse: false,
  });

  const songs = new Map();
  let next = null;
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    const more = node.nextRadioContinuationData ?? node.nextContinuationData;
    if (more?.continuation) next = more.continuation;
    const v = node.playlistPanelVideoRenderer;
    if (v) {
      const kind = v.navigationEndpoint?.watchEndpoint
        ?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
      const column = (runs = []) => ({
        musicResponsiveListItemFlexColumnRenderer: { text: { runs } },
      });
      // disamakan bentuknya supaya bisa dibaca toSong
      const song = v.videoId !== id && toSong({
        playlistItemData: { videoId: v.videoId },
        flexColumns: [
          column(v.title?.runs),
          column([...(v.longBylineText?.runs ?? []), ...(v.lengthText?.runs ?? [])]),
        ],
        thumbnail: { musicThumbnailRenderer: { thumbnail: v.thumbnail } },
      }, true);
      if (song) {
        if (kind && kind !== "MUSIC_VIDEO_TYPE_ATV") {
          song.type = "video";
          song.url = `https://www.youtube.com/watch?v=${song.id}`;
        }
        songs.set(song.id, song);
      }
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== "counterpart") walk(child); // counterpart = versi ganda lagu yang sama
    }
  })(response.data);
  return { songs: [...songs.values()], next };
}

// Kartu album/playlist dari halaman "rilis baru" dan beranda YouTube Music
const shelfCache = createCache({ ttl: 60 * 60 * 1000, max: 10 });

async function fetchShelf(browseId) {
  const yt = await getClient();
  const response = await yt.actions.execute("/browse", {
    browseId, client: "YTMUSIC", parse: false,
  });

  const cards = new Map();
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    const card = node.musicTwoRowItemRenderer;
    if (card) {
      const target = card.navigationEndpoint?.browseEndpoint?.browseId ?? "";
      const type = target.startsWith("VL") ? "playlist"
        : target.startsWith("MPRE") ? "album" : null;
      if (type) {
        const id = type === "playlist" ? target.slice(2) : target;
        cards.set(id, {
          id,
          type,
          title: joinRuns(card.title?.runs),
          info: joinRuns(card.subtitle?.runs),
          url: type === "playlist"
            ? `https://music.youtube.com/playlist?list=${id}`
            : `https://music.youtube.com/browse/${id}`,
          thumbnail: toHD(
            card.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url,
          ),
        });
      }
      return;
    }
    Object.values(node).forEach(walk);
  })(response.data);
  return [...cards.values()];
}

// kalau satu sumber gagal, pilihan lainnya tetap tampil
async function shelf(browseId, type) {
  try {
    const { data } = await shelfCache(
      browseId, () => fetchShelf(browseId), (d) => d.length > 0,
    );
    return data.filter((c) => c.type === type);
  } catch (error) {
    console.error(error);
    return [];
  }
}

// 10 pilihan acak: lagu/video, playlist, dan album
app.get("/api/picks", async (req, res) => {
  const country = String(req.query.country || "ID").toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return fail(res, 400, "Parameter country tidak valid");

  try {
    const [songs, playlists, albums] = await Promise.all([
      chartSongs(country),
      shelf("FEmusic_home", "playlist"),
      shelf("FEmusic_new_releases_albums", "album"),
    ]);
    const cards = [...shuffle(playlists).slice(0, 2), ...shuffle(albums).slice(0, 2)];
    const results = shuffle([...shuffle(songs).slice(0, 10 - cards.length), ...cards]);
    res.json({ success: true, total: results.length, results });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil pilihan");
  }
});

// Mix: antrean "putar berikutnya", urutannya sama seperti dari YouTube Music
app.get("/api/mix", async (req, res) => {
  const id = getVideoId(req.query.id);
  const token = String(req.query.token || "");
  if (!id) return fail(res, 400, "Parameter id tidak valid");
  if (token.length > 5000) return fail(res, 400, "Token tidak valid");

  try {
    const { data, source } = await radioCache(
      `${id}:${token}`, () => fetchRadio(id, token), (d) => d.songs.length > 0,
    );
    // shuffle=1: diacak tiap request, jadi tidak disimpan di CDN
    const mixed = req.query.shuffle === "1";
    if (data.songs.length && !mixed) cdnCache(res, 1800);
    res.set("X-Cache", source);
    res.json({
      success: true,
      basedOn: id,
      total: data.songs.length,
      nextPageToken: data.songs.length ? data.next : null,
      results: mixed ? shuffle(data.songs) : data.songs,
    });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil mix");
  }
});

// 10 rekomendasi: dari lagu yang dikirim (id), atau dari lagu chart acak
app.get("/api/recommendations", async (req, res) => {
  const country = String(req.query.country || "ID").toUpperCase();
  let id = req.query.id ? getVideoId(req.query.id) : null;
  if (!/^[A-Z]{2}$/.test(country)) return fail(res, 400, "Parameter country tidak valid");
  if (req.query.id && !id) return fail(res, 400, "Parameter id tidak valid");

  try {
    id ??= shuffle(await chartSongs(country))[0]?.id;
    if (!id) return fail(res, 502, "Belum ada lagu untuk acuan");
    const { data } = await radioCache(id, () => fetchRadio(id), (d) => d.songs.length > 0);
    const results = shuffle(data.songs).slice(0, 10);
    res.json({ success: true, basedOn: id, total: results.length, results });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil rekomendasi");
  }
});

// ===== Isi album =====
const albumCache = createCache({ ttl: 60 * 60 * 1000, max: 200 });

async function fetchAlbum(id) {
  const yt = await getClient();
  const response = await yt.actions.execute("/browse", {
    browseId: id, client: "YTMUSIC", parse: false,
  });

  let header = null;
  const rows = [];
  (function walk(node, inside) {
    if (!node || typeof node !== "object") return;
    header ??= node.musicResponsiveHeaderRenderer ?? node.musicDetailHeaderRenderer ?? null;
    if (node.musicResponsiveListItemRenderer) {
      if (inside) rows.push(node.musicResponsiveListItemRenderer);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      walk(child, inside || key === "musicShelfRenderer");
    }
  })(response.data, false);

  const join = (runs) => runs?.map((r) => r.text).join("") || null;
  const artist = join(header?.straplineTextOne?.runs);
  const thumbnail = toHD(
    header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url,
  );
  const album = { id, title: join(header?.title?.runs), artist,
    info: join(header?.subtitle?.runs), thumbnail };

  // di halaman album, artis & sampul sering hanya ada di header
  const songs = rows.map((row) => {
    const song = toPlaylistSong(row);
    if (!song) return null;
    const hasArtist =
      row.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.length;
    const name = hasArtist ? song.artist : artist ?? "";
    return {
      ...song,
      artist: name,
      artists: hasArtist ? song.artists : [{ id: null, name }],
      channel: hasArtist ? song.channel : { id: null, name },
      album: { id, name: album.title },
      thumbnail: song.thumbnail ?? thumbnail,
    };
  }).filter(Boolean);

  return { album, songs };
}

app.get("/api/album", async (req, res) => {
  const id = String(req.query.id || "");
  if (!/^MPRE[\w-]{5,100}$/.test(id)) return fail(res, 400, "Parameter id tidak valid");

  try {
    const { data, source } = await albumCache(
      id, () => fetchAlbum(id), (d) => d.songs.length > 0,
    );
    if (data.songs.length) cdnCache(res, 3600, 3600);
    res.set("X-Cache", source);
    res.json({ success: true, album: data.album, total: data.songs.length, results: data.songs });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Gagal mengambil album");
  }
});

app.use(createDbApi({ getClient, chartSongs }));

app.use((req, res) => fail(res, 404, "Endpoint tidak ditemukan"));

if (!process.env.VERCEL) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`http://localhost:${port}`));
}

export default app;