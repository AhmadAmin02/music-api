import express from "express";
import cors from "cors";
import { Innertube, Platform, UniversalCache } from "youtubei.js";
import { randomUUID } from "node:crypto";
import { poToken } from "./pot.js";
import { fileURLToPath } from "node:url";

// Wajib di youtubei.js v18 untuk membuka signature URL.
// Catatan: ini menjalankan script player YouTube di server.
Platform.shim.eval = async (data) => new Function(data.output)();

const PORT = process.env.PORT || 3000;
const CLIENTS = ["MWEB", "TV_SIMPLY", "ANDROID_VR", "IOS", "ANDROID"];
const MIN = 60_000;
const app = express();
app.use(cors());
app.use(express.static(fileURLToPath(new URL("./public", import.meta.url))));

// Satu instance, dibuat sekali (aman untuk request bersamaan)
// Satu instance, dibuat sekali (aman untuk request bersamaan)
let ytPromise;

const getYT = () => (ytPromise ??= Innertube.create({
  lang: "id",
  location: "ID",
  cache: new UniversalCache(false)
}).catch((e) => {
  ytPromise = null;
  throw e;
}));

// Cache + gabungkan request yang sama
const cache = new Map();
function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = fn();
  cache.set(key, { value, exp: Date.now() + ttl });
  value.catch(() => cache.delete(key));
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}
setInterval(() => {
  for (const [k, v] of cache) if (v.exp < Date.now()) cache.delete(k);
}, MIN).unref();

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v) => v?.toString?.() || null;
const bestThumb = (list) =>
  [...(list ?? [])].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url ?? null;

function card(v) {
  const id = v.video_id ?? v.id;
  return {
    id,
    title: text(v.title) ?? "",
    channel: {
      id: v.author?.id ?? null,
      name: v.author?.name ?? "",
      avatar: bestThumb(v.author?.thumbnails),
      verified: Boolean(v.author?.is_verified || v.author?.is_verified_artist)
    },
    thumbnail: bestThumb(v.thumbnails),
    duration: text(v.duration?.text),
    durationSeconds: v.duration?.seconds ?? null,
    views: text(v.view_count),
    published: text(v.published),
    description: text(v.description_snippet),
    url: `https://www.youtube.com/watch?v=${id}`,
    streamEndpoint: `/api/video/${id}`
  };
}

function page(search, query) {
  let nextPageToken = null;
  if (search.has_continuation) {
    nextPageToken = randomUUID();
    // fungsi lazy: halaman lanjutan hanya diambil saat diminta
    let next;
    cached(`page:${nextPageToken}`, 10 * MIN, () => Promise.resolve({
      load: () => (next ??= search.getContinuation().then((s) => page(s, query))
        .catch((e) => { next = null; throw e; }))
    }));
  }
  const results = (search.results ?? []).filter((i) => i.type === "Video").map(card);
  return { query, total: results.length, results, nextPageToken };
}

async function format(f, player) {
  const url = await f.decipher(player).catch(() => null);
  if (!url) return null;
  const mime = f.mime_type || "";
  const size = Number(f.content_length) || null;
  return {
    itag: f.itag,
    mimeType: mime,
    container: mime.split(";")[0].split("/")[1] ?? null,
    codecs: mime.match(/codecs="([^"]+)"/)?.[1] ?? null,
    quality: f.quality_label ?? f.audio_quality ?? null,
    width: f.width ?? null,
    height: f.height ?? null,
    fps: f.fps ?? null,
    bitrate: f.average_bitrate ?? f.bitrate ?? null,
    sampleRate: Number(f.audio_sample_rate) || null,
    channels: f.audio_channels ?? null,
    size,
    sizeMB: size ? +(size / 1048576).toFixed(2) : null,
    hasAudio: f.has_audio,
    hasVideo: f.has_video,
    url
  };
}

const codec = (f) => /opus/.test(f.mimeType) ? 3 : /mp4a|aac/.test(f.mimeType) ? 2 : 1;
const byVideo = (a, b) => b.height - a.height || b.fps - a.fps || b.bitrate - a.bitrate;

async function fromClient(yt, id, client) {
  const info = await yt.getBasicInfo(id, { client });
  const sd = info.streaming_data;
  if (!sd) throw new Error(`${client}: ${info.playability_status?.reason ?? "tanpa stream"}`);
  const formats = (await Promise.all(
    [...(sd.formats ?? []), ...(sd.adaptive_formats ?? [])]
      .map((f) => format(f, yt.session.player))
  )).filter(Boolean);
  if (client === "MWEB") {
    const pot = await poToken(yt, id);
    for (const f of formats) f.url += `&pot=${encodeURIComponent(pot)}`;
  }
  if (!formats.some((f) => f.hasAudio)) throw new Error(`${client}: URL tidak tersedia`);
  const test = formats.filter((f) => f.hasAudio && !f.hasVideo)
    .sort((x, y) => codec(y) - codec(x) || y.bitrate - x.bitrate)[0]
    ?? formats.find((f) => f.hasAudio);
  const probe = await fetch(test.url, {
    headers: { range: "bytes=0-1" }, signal: AbortSignal.timeout(8000)
  });
  await probe.body?.cancel();
  if (!probe.ok) throw new Error(`${client}: URL ditolak (${probe.status})`);
  return { info, formats, client };
}

async function loadVideo(id) {
  const yt = await getYT();
  const started = Date.now();
  // Semua client dicoba paralel, yang tercepat dan berhasil dipakai
  const { info, formats, client } = await Promise.any(
    CLIENTS.map((c) => fromClient(yt, id, c))
  ).catch((e) => {
    console.error(e.errors?.map((x) => x.message));
    throw fail(502, "Stream video ini tidak bisa diambil");
  });
  const b = info.basic_info;
  const audio = formats.filter((f) => f.hasAudio && !f.hasVideo)
    .sort((x, y) => codec(y) - codec(x) || y.bitrate - x.bitrate);
  const video = formats.filter((f) => f.hasVideo && !f.hasAudio).sort(byVideo);
  const muxed = formats.filter((f) => f.hasVideo && f.hasAudio).sort(byVideo);
  return {
    id,
    title: b.title,
    channel: { id: b.channel_id ?? b.channel?.id ?? null, name: b.author ?? b.channel?.name ?? null },
    durationSeconds: b.duration ?? null,
    views: b.view_count ?? null,
    likes: b.like_count ?? null,
    category: b.category ?? null,
    isLive: Boolean(b.is_live),
    keywords: b.keywords ?? [],
    description: b.short_description ?? "",
    thumbnail: bestThumb(b.thumbnail),
    url: `https://www.youtube.com/watch?v=${id}`,
    best: { audio: audio[0] ?? null, video: video[0] ?? null, audioVideo: muxed[0] ?? null },
    formats: { total: formats.length, audio, video, audioVideo: muxed },
    meta: {
      client,
      fetchMs: Date.now() - started,
      expiresAt: info.streaming_data.expires?.toISOString?.() ?? null
    }
  };
}

const route = (fn) => async (req, res) => {
  const t = performance.now();
  try {
    const data = await fn(req);
    res.set("Server-Timing", `total;dur=${(performance.now() - t).toFixed(0)}`);
    res.json({ success: true, ...data });
  } catch (e) {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Terjadi kesalahan server" });
  }
};

app.get("/api/status", route(async () => ({
  name: "Musik API", status: "online", uptime: Math.round(process.uptime()), cached: cache.size,
  endpoints: ["/api/search?q=", "/api/search/next?token=", "/api/video/:id"]
})));

app.get("/api/search", route(async (req) => {
  const q = String(req.query.q ?? "").trim();
  if (!q) throw fail(400, "Parameter q wajib diisi");
  return cached(`q:${q.toLowerCase()}`, 5 * MIN, async () =>
    page(await (await getYT()).search(q, { type: "video" }), q));
}));

app.get("/api/search/next", route(async (req) => {
  const entry = cache.get(`page:${req.query.token}`);
  if (!entry || entry.exp < Date.now()) throw fail(400, "Token tidak valid atau kedaluwarsa");
  return (await entry.value).load();
}));

app.get("/api/video/:id", route(async (req) => {
  const { id } = req.params;
  if (!/^[\w-]{11}$/.test(id)) throw fail(400, "ID video tidak valid");
  return cached(`v:${id}`, 30 * MIN, () => loadVideo(id));
}));

// Proxy audio: browser memutar lewat server ini, dipotong per 1 MB
const CHUNK = 1 << 20;
app.get("/api/play/:id", async (req, res) => {
  const { id } = req.params;
  if (!/^[\w-]{11}$/.test(id)) return res.sendStatus(400);
  try {
    const video = await cached(`v:${id}`, 30 * MIN, () => loadVideo(id));
    const audio = video.best.audio ?? video.best.audioVideo;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = m ? Number(m[1]) : 0;
    const end = Math.min(m?.[2] ? Number(m[2]) : Infinity, start + CHUNK - 1);
    const up = await fetch(audio.url, {
      headers: { range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(20_000)
    });
    if (!up.ok) {
      await up.body?.cancel();
      cache.delete(`v:${id}`); // link rusak, ambil baru di request berikutnya
      return res.sendStatus(up.status);
    }
    const body = Buffer.from(await up.arrayBuffer());
    res.status(up.status);
    for (const h of ["content-type", "content-range", "accept-ranges"]) {
      const value = up.headers.get(h);
      if (value) res.set(h, value);
    }
    res.send(body);
  } catch (e) {
    console.error(e.message);
    res.sendStatus(e.status || 502);
  }
});

app.listen(PORT, () => {
  console.log(`Musik API berjalan di http://localhost:${PORT}`);
  getYT().catch((e) => console.error("Pemanasan gagal:", e.message));
});