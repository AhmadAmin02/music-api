import express from "express";
import cors from "cors";
import { Ytdl, parseVideoId } from "@distube/ytdl-core";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const PORT = process.env.PORT || 3000;
const MIN = 60_000;
const PAGE_SIZE = 20;
const MAX_RESULTS = 60;
const CHUNK = 1 << 20;

const app = express();
app.use(cors());
app.use(express.static(fileURLToPath(new URL("./public", import.meta.url))));

// Satu instance untuk semua request (PO token dibuat otomatis oleh library)
const yt = new Ytdl({ lang: "id", country: "ID" });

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
const bestThumb = (list) =>
  [...(list ?? [])].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url ?? null;
const clock = (s) => {
  if (s == null) return null;
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

// ---------- Pencarian ----------
function card(v) {
  return {
    id: v.id,
    title: v.title ?? "",
    channel: {
      id: v.author?.id ?? null,
      name: v.author?.name ?? "",
      avatar: bestThumb(v.author?.thumbnails),
      verified: Boolean(v.author?.verified)
    },
    thumbnail: bestThumb(v.thumbnails),
    duration: clock(v.lengthSeconds),
    durationSeconds: v.lengthSeconds ?? null,
    views: v.viewCount ?? null,
    published: null,
    description: null,
    url: `https://www.youtube.com/watch?v=${v.id}`,
    streamEndpoint: `/api/video/${v.id}`
  };
}

// Token berisi kata kunci + posisi, jadi tetap jalan walau instance Vercel berganti
function page(all, query, offset) {
  const results = all.slice(offset, offset + PAGE_SIZE);
  const next = offset + PAGE_SIZE;
  const nextPageToken = next < all.length
    ? Buffer.from(JSON.stringify([query, next])).toString("base64url")
    : null;
  return { query, total: results.length, results, nextPageToken };
}

const searchAll = (q) => cached(`q:${q.toLowerCase()}`, 5 * MIN, async () =>
  (await yt.search(q, { limit: MAX_RESULTS })).map(card));

// ---------- Video & audio ----------
const playable = (f) => !f.isDrm && !f.isOtf;
const isOriginal = (f) => (f.audioTrack?.audioIsDefault === false ? 0 : 1);
const byAudio = (a, b) =>
  isOriginal(b) - isOriginal(a) || (b.bitrate || 0) - (a.bitrate || 0);
const byVideo = (a, b) =>
  (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0) ||
  (b.bitrate || 0) - (a.bitrate || 0);

const groups = (formats) => {
  const ok = formats.filter(playable);
  return {
    audio: ok.filter((f) => f.hasAudio && !f.hasVideo).sort(byAudio),
    video: ok.filter((f) => f.hasVideo && !f.hasAudio).sort(byVideo),
    audioVideo: ok.filter((f) => f.hasVideo && f.hasAudio).sort(byVideo)
  };
};

const getInfo = (id) => cached(`v:${id}`, 30 * MIN, () => yt.getInfo(id));

function format(f, id) {
  const size = Number(f.contentLength) || null;
  return {
    itag: f.itag,
    mimeType: f.mimeType,
    container: f.container ?? null,
    codecs: f.codecs ?? null,
    quality: f.qualityLabel ?? f.audioQuality ?? null,
    width: f.width ?? null,
    height: f.height ?? null,
    fps: f.fps ?? null,
    bitrate: f.averageBitrate ?? f.bitrate ?? null,
    sampleRate: f.audioSampleRate ?? null,
    channels: f.audioChannels ?? null,
    size,
    sizeMB: size ? +(size / 1048576).toFixed(2) : null,
    hasAudio: f.hasAudio,
    hasVideo: f.hasVideo,
    url: `/api/play/${id}?itag=${f.itag}`
  };
}

async function loadVideo(id) {
  const started = Date.now();
  const info = await getInfo(id);
  const d = info.videoDetails;
  const g = groups(info.formats);
  const audio = g.audio.map((f) => format(f, id));
  const video = g.video.map((f) => format(f, id));
  const muxed = g.audioVideo.map((f) => format(f, id));
  return {
    id,
    title: d.title,
    channel: { id: d.author?.id ?? null, name: d.author?.name ?? null },
    durationSeconds: d.lengthSeconds ?? null,
    views: d.viewCount ?? null,
    likes: d.likes ?? null,
    category: d.category ?? null,
    isLive: Boolean(d.isLive),
    keywords: d.keywords ?? [],
    description: d.description ?? "",
    thumbnail: bestThumb(d.thumbnails),
    url: `https://www.youtube.com/watch?v=${id}`,
    best: { audio: audio[0] ?? null, video: video[0] ?? null, audioVideo: muxed[0] ?? null },
    formats: {
      total: audio.length + video.length + muxed.length,
      audio, video, audioVideo: muxed
    },
    meta: {
      client: info.client,
      fetchMs: Date.now() - started,
      expiresAt: info.expiresAt ?? null
    }
  };
}

// ---------- Route ----------
const STATUS = { PRIVATE: 403, AGE_RESTRICTED: 403, NO_FORMAT: 404 };

const route = (fn) => async (req, res) => {
  const t = performance.now();
  try {
    const data = await fn(req);
    res.set("Server-Timing", `total;dur=${(performance.now() - t).toFixed(0)}`);
    res.json({ success: true, ...data });
  } catch (e) {
    console.error(e.code ?? "", e.message);
    const status = e.status ?? STATUS[e.code] ?? (e.code ? 502 : 500);
    res.status(status).json({
      success: false,
      code: e.code ?? null,
      message: e.status ? e.message : "Gagal mengambil data"
    });
  }
};

const checkId = (id) => {
  if (!/^[\w-]{11}$/.test(id) || !parseVideoId(id)) throw fail(400, "ID video tidak valid");
  return id;
};

app.get("/api/status", route(async () => ({
  name: "Musik API", status: "online", uptime: Math.round(process.uptime()), cached: cache.size,
  endpoints: ["/api/search?q=", "/api/search/next?token=", "/api/video/:id",
    "/api/play/:id?type=audio|video|audiovideo"]
})));

app.get("/api/search", route(async (req) => {
  const q = String(req.query.q ?? "").trim();
  if (!q) throw fail(400, "Parameter q wajib diisi");
  return page(await searchAll(q), q, 0);
}));

app.get("/api/search/next", route(async (req) => {
  let q, offset;
  try {
    [q, offset] = JSON.parse(Buffer.from(String(req.query.token), "base64url"));
  } catch {
    throw fail(400, "Token tidak valid");
  }
  if (typeof q !== "string" || !q || !Number.isInteger(offset) || offset < 0) {
    throw fail(400, "Token tidak valid");
  }
  return page(await searchAll(q), q, offset);
}));

app.get("/api/video/:id", route(async (req) => loadVideo(checkId(req.params.id))));

// Putar lewat server: default audio, ?type=video, ?type=audiovideo, atau ?itag=
app.get("/api/play/:id", async (req, res) => {
  try {
    const id = checkId(req.params.id);
    const info = await getInfo(id);
    const g = groups(info.formats);
    const type = { video: "video", audiovideo: "audioVideo" }[req.query.type] ?? "audio";
    const list = req.query.itag
      ? [...g.audio, ...g.video, ...g.audioVideo].filter((f) => f.itag === Number(req.query.itag))
      : g[type];
    // utamakan format yang bisa di-seek (punya URL dan ukuran)
    const f = list.find((x) => x.url && x.contentLength) ?? list[0];
    if (!f) return res.sendStatus(404);

    const size = f.url ? Number(f.contentLength) || 0 : 0;
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    let range;
    res.type(f.mimeType.split(";")[0]);

    if (size) {
      res.set("Accept-Ranges", "bytes");
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(m[2] ? Number(m[2]) : size - 1, start + CHUNK - 1, size - 1);
        if (start > end) return res.status(416).set("Content-Range", `bytes */${size}`).end();
        range = { start, end };
        res.status(206).set("Content-Range", `bytes ${start}-${end}/${size}`);
        res.set("Content-Length", String(end - start + 1));
      } else {
        res.set("Content-Length", String(size));
      }
    }

    await pipeline(yt.open(info, f).read(range ? { range } : {}), res);
  } catch (e) {
    if (e.code === "ERR_STREAM_PREMATURE_CLOSE") return; // pemutar menutup koneksi
    console.error(e.code ?? "", e.message);
    cache.delete(`v:${req.params.id}`);
    if (!res.headersSent) res.sendStatus(e.status ?? STATUS[e.code] ?? 502);
    else res.destroy();
  }
});

// Di Vercel app cukup diekspor; listen hanya untuk lokal
if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`Musik API berjalan di http://localhost:${PORT}`));
}
export default app;