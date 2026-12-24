import express from "express";
import { Innertube } from "youtubei.js";

// ===== Cache =====
// Cache memori + penggabungan request yang sama
function createCache({ ttl, max = 500 }) {
  const store = new Map();
  const pending = new Map();

  return async function cached(key, load, canStore = () => true) {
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
  };
}

// ===== Pencarian =====
const PAGE_SIZE = 10;
const VIDEOS_ONLY = "EgIQAQ=="; // filter YouTube: hanya video
const searchCache = createCache({ ttl: 10 * 60 * 1000, max: 200 });

let client;
function getClient() {
  client ??= Innertube.create({
    lang: "id",
    location: "ID",
    retrieve_player: false,          // tidak perlu untuk pencarian
    generate_session_locally: true,  // hemat 1 request saat cold start
  }).catch((error) => {
    client = undefined;
    throw error;
  });
  return client;
}
getClient().catch(() => {}); // pemanasan sejak cold start

const text = (node) =>
  node?.simpleText ?? node?.runs?.map((r) => r.text).join("") ?? null;

// Ambil video dan token lanjutan langsung dari JSON mentah
function extract(raw) {
  const videos = new Map();
  let next = null;

  (function walk(node) {
    if (!node || typeof node !== "object") return;
    const v = node.videoRenderer;
    if (v?.videoId) {
      videos.set(v.videoId, {
        id: v.videoId,
        title: text(v.title),
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
        channel: text(v.ownerText),
        duration: text(v.lengthText),
        views: text(v.viewCountText),
        published: text(v.publishedTimeText),
        thumbnail: v.thumbnail?.thumbnails?.at(-1)?.url ?? null,
      });
      return;
    }
    const token =
      node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (token) next = token;
    Object.values(node).forEach(walk);
  })(raw);

  return { videos: [...videos.values()], next };
}

async function fetchBatch(query, continuation) {
  const yt = await getClient();
  const body = continuation ? { continuation } : { query, params: VIDEOS_ONLY };
  const response = await yt.actions.execute("/search", { ...body, parse: false });
  return extract(response.data);
}

const encode = (state) => Buffer.from(JSON.stringify(state)).toString("base64url");

function decodeToken(token) {
  try {
    const s = JSON.parse(Buffer.from(token, "base64url").toString());
    const valid =
      typeof s.q === "string" && s.q.length <= 200 &&
      (s.c === null || typeof s.c === "string") &&
      Number.isInteger(s.o) && s.o >= 0 && s.o < 100 &&
      Number.isInteger(s.p) && s.p >= 1;
    return valid ? s : null;
  } catch {
    return null;
  }
}

async function search({ q, c = null, o = 0, p = 1 }) {
  const key = c ? `c:${c}` : `q:${q.toLowerCase()}`;
  const { data, source } = await searchCache(
    key,
    () => fetchBatch(q, c),
    (d) => d.videos.length > 0,
  );

  const results = data.videos.slice(o, o + PAGE_SIZE);
  let nextState = null;
  if (o + PAGE_SIZE < data.videos.length) nextState = { q, c, o: o + PAGE_SIZE, p: p + 1 };
  else if (data.next) nextState = { q, c: data.next, o: 0, p: p + 1 };

  return {
    source,
    query: q,
    page: p,
    total: results.length,
    nextPageToken: nextState && encode(nextState),
    results,
  };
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

app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Cache-Control", "no-store");
  next();
});

function cdnCache(res, seconds) {
  res.set("Cache-Control", "public, max-age=60");
  res.set("Vercel-CDN-Cache-Control", `max-age=${seconds}`);
}

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

app.get("/", (req, res) => {
  res.json({
    success: true,
    endpoints: [
      "/api/search?q=<kata kunci>",
      "/api/search?token=<nextPageToken>",
      "/api/convert?url=<link atau id YouTube>&type=mp3",
    ],
  });
});

app.get("/api/search", async (req, res) => {
  const { token } = req.query;
  const q = String(req.query.q || "").trim();
  const state = token ? decodeToken(String(token)) : q && q.length <= 200 ? { q } : null;
  if (!state) return fail(res, 400, "Parameter q atau token tidak valid");

  try {
    const { source, ...data } = await search(state);
    if (data.total) cdnCache(res, 600);
    res.set("X-Cache", source);
    res.json({ success: true, ...data });
  } catch (error) {
    console.error(error);
    fail(res, 502, "Pencarian YouTube gagal");
  }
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
    res.status(ready ? 200 : 202).json({ success: ready, id, type, result: data });
  } catch (error) {
    const timeout = error.name === "TimeoutError";
    fail(res, timeout ? 504 : 502, timeout ? "Upstream terlalu lama merespons" : error.message);
  }
});

app.use((req, res) => fail(res, 404, "Endpoint tidak ditemukan"));

if (!process.env.VERCEL) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`http://localhost:${port}`));
}

export default app;