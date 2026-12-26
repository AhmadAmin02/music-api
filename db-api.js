// ===== API database (MariaDB): akun, koleksi, playlist, persentase naik =====
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import mysql from "mysql2/promise";

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

// getClient & chartSongs dipinjam dari index.js (dipakai untuk catatan harian)
export function createDbApi({ getClient, chartSongs }) {
  const router = express.Router();

  // ===== Database MariaDB =====
  let dbReady;
  function getDb() {
    dbReady ??= (async () => {
      if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL belum diisi");
      const pool = mysql.createPool({
        uri: process.env.DATABASE_URL, // mysql://user:password@host:3306/nama_db
        connectionLimit: 3,
        ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: true } : undefined,
      });
      const tables = [
        `users (id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(30) NOT NULL,
          name VARCHAR(80) NOT NULL, avatar VARCHAR(500), device CHAR(64) NOT NULL, UNIQUE KEY (device, username),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
        // kind: likes / downloads / history
        `library (user_id INT NOT NULL, kind VARCHAR(10) NOT NULL, song_id VARCHAR(11) NOT NULL,
          data TEXT NOT NULL, added_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (user_id, kind, song_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
        `playlists (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
          name VARCHAR(100) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
        `playlist_songs (playlist_id INT NOT NULL, song_id VARCHAR(11) NOT NULL,
          data TEXT NOT NULL, added_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (playlist_id, song_id),
          FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE)`,
        `song_stats (country CHAR(2) NOT NULL, day DATE NOT NULL, song_id VARCHAR(11) NOT NULL,
          views BIGINT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (country, day, song_id))`,
      ];
      for (const table of tables) {
        await pool.query(`CREATE TABLE IF NOT EXISTS ${table} DEFAULT CHARSET=utf8mb4`);
      }
      return pool;
    })().catch((error) => {
      dbReady = undefined;
      throw error;
    });
    return dbReady;
  }

  async function sql(query, params = []) {
    const [rows] = await (await getDb()).execute(query, params);
    return rows;
  }

  // Bungkus route supaya error tertangani di satu tempat
  const route = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") return fail(res, 409, "Data sudah ada");
      console.error(error);
      fail(res, 500, "Terjadi kesalahan server");
    }
  };

  // ===== Token =====
  const sameText = (a, b) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };

  function sign(payload) {
    const secret = process.env.AUTH_SECRET;
    if (!secret || secret.length < 32) throw new Error("AUTH_SECRET minimal 32 karakter");
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }

  function createSession(userId) {
    const payload = Buffer.from(
      JSON.stringify({ id: userId, exp: Date.now() + 30 * 86400 * 1000 }),
    ).toString("base64url");
    return `${payload}.${sign(payload)}`;
  }

  const auth = (handler) => route(async (req, res) => {
    const [payload = "", signature = ""] =
      String(req.headers.authorization || "").replace(/^Bearer /, "").split(".");
    if (!payload || !sameText(signature, sign(payload))) return fail(res, 401, "Silakan login");
    const session = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (session.exp < Date.now()) return fail(res, 401, "Sesi habis, login lagi");
    req.userId = session.id;
    await handler(req, res);
  });

  // pembatas percobaan login (per instance server)
  const attempts = new Map();
  function tooMany(key) {
    const now = Date.now();
    if (attempts.size > 5000) attempts.clear();
    const item = attempts.get(key);
    if (!item || item.until < now) {
      attempts.set(key, { count: 1, until: now + 10 * 60 * 1000 });
      return false;
    }
    return ++item.count > 10;
  }

  router.use(["/api/auth", "/api/me"], express.json({ limit: "20kb" }));

  const publicUser = "id, username, name, avatar, created_at";
  const cleanUsername = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
  const validUsername = (value) => /^[\p{L}\p{N}_. ]{3,30}$/u.test(value);

  // Akun = perangkat + nama. Cocok keduanya: akun lama. Selain itu: akun baru (kosong)
  router.post("/api/auth/device", route(async (req, res) => {
    const key = String(req.body?.deviceKey || "");
    const name = String(req.body?.username || "").trim().replace(/\s+/g, " ");
    if (!/^[\w-]{16,100}$/.test(key)) return fail(res, 400, "deviceKey tidak valid");
    if (!validUsername(cleanUsername(name))) {
      return fail(res, 400, "Nama 3-30 karakter: huruf, angka, spasi, _ .");
    }
    const device = createHash("sha256").update(key).digest("hex");
    const find = () => sql("SELECT id FROM users WHERE device = ? AND username = ?",
      [device, cleanUsername(name)]);

    const [user] = await find();
    if (user) return res.json({ success: true, isNew: false, token: createSession(user.id) });

    if (tooMany(`reg:${device}`)) return fail(res, 429, "Terlalu banyak percobaan");
    const { insertId } = await sql(
      "INSERT INTO users (username, name, device) VALUES (?, ?, ?)",
      [cleanUsername(name), name, device],
    );
    res.status(201).json({ success: true, isNew: true, token: createSession(insertId) });
  }));

  // ===== Profil =====
  router.get("/api/me", auth(async (req, res) => {
    const [user] = await sql(`SELECT ${publicUser} FROM users WHERE id = ?`, [req.userId]);
    if (!user) return fail(res, 404, "Pengguna tidak ditemukan");
    res.json({ success: true, user });
  }));

  router.patch("/api/me", auth(async (req, res) => {
    const changes = {};
    const { name, avatar } = req.body ?? {};
    if (name !== undefined) {
      changes.name = String(name).trim().replace(/\s+/g, " ");
      changes.username = cleanUsername(changes.name); // dipakai saat login
      if (!validUsername(changes.username)) return fail(res, 400, "Nama tidak valid");
    }
    if (avatar !== undefined) {
      changes.avatar = avatar ? String(avatar) : null;
      if (changes.avatar && !/^https:\/\/\S{1,490}$/.test(changes.avatar)) {
        return fail(res, 400, "Foto profil harus link https");
      }
    }
    const keys = Object.keys(changes);
    if (!keys.length) return fail(res, 400, "Tidak ada yang diubah");
    await sql(
      `UPDATE users SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
      [...keys.map((k) => changes[k]), req.userId],
    );
    res.json({ success: true });
  }));

  // ===== Lagu milik pengguna =====
  // Hanya field yang dikenal yang disimpan
  function toSaved(song) {
    if (!/^[\w-]{11}$/.test(song?.id ?? "") || !song.title) return null;
    const short = (value) => (value ? String(value).slice(0, 500) : null);
    return {
      id: song.id,
      type: song.type === "video" ? "video" : "song",
      title: short(song.title),
      artist: short(song.artist),
      duration: Number(song.duration) || null,
      thumbnail: short(song.thumbnail),
    };
  }

  const offsetOf = (req) => (Math.max(1, parseInt(req.query.page, 10) || 1) - 1) * 50;
  const sendSongs = (res, rows) =>
    res.json({ success: true, total: rows.length, results: rows.map((r) => JSON.parse(r.data)) });

  for (const kind of ["likes", "downloads", "history"]) {
    router.get(`/api/me/${kind}`, auth(async (req, res) => {
      sendSongs(res, await sql(
        `SELECT data FROM library WHERE user_id = ? AND kind = ?
         ORDER BY added_at DESC LIMIT 50 OFFSET ${offsetOf(req)}`,
        [req.userId, kind],
      ));
    }));

    router.post(`/api/me/${kind}`, auth(async (req, res) => {
      const song = toSaved(req.body?.song);
      if (!song) return fail(res, 400, "Data song tidak valid");
      await sql(
        `INSERT INTO library (user_id, kind, song_id, data) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE data = VALUES(data), added_at = CURRENT_TIMESTAMP(3)`,
        [req.userId, kind, song.id, JSON.stringify(song)],
      );
      res.json({ success: true });
    }));

    router.delete(`/api/me/${kind}/:songId`, auth(async (req, res) => {
      await sql("DELETE FROM library WHERE user_id = ? AND kind = ? AND song_id = ?",
        [req.userId, kind, req.params.songId]);
      res.json({ success: true });
    }));
  }

  // ===== Playlist buatan sendiri =====
  router.get("/api/me/playlists", auth(async (req, res) => {
    const rows = await sql(
      `SELECT p.id, p.name, COUNT(s.song_id) AS total FROM playlists p
       LEFT JOIN playlist_songs s ON s.playlist_id = p.id
       WHERE p.user_id = ? GROUP BY p.id, p.name ORDER BY p.id DESC`,
      [req.userId],
    );
    res.json({ success: true, results: rows.map((r) => ({ ...r, total: Number(r.total) })) });
  }));

  router.post("/api/me/playlists", auth(async (req, res) => {
    const name = String(req.body?.name || "").trim();
    if (!name || name.length > 100) return fail(res, 400, "Nama playlist tidak valid");
    const { insertId } = await sql("INSERT INTO playlists (user_id, name) VALUES (?, ?)",
      [req.userId, name]);
    res.status(201).json({ success: true, id: insertId, name });
  }));

  // pastikan playlist milik pengguna yang login
  const own = (handler) => auth(async (req, res) => {
    const [playlist] = await sql("SELECT id FROM playlists WHERE id = ? AND user_id = ?",
      [String(req.params.pid), req.userId]);
    if (!playlist) return fail(res, 404, "Playlist tidak ditemukan");
    await handler(req, res, playlist.id);
  });

  router.patch("/api/me/playlists/:pid", own(async (req, res, id) => {
    const name = String(req.body?.name || "").trim();
    if (!name || name.length > 100) return fail(res, 400, "Nama playlist tidak valid");
    await sql("UPDATE playlists SET name = ? WHERE id = ?", [name, id]);
    res.json({ success: true });
  }));

  router.delete("/api/me/playlists/:pid", own(async (req, res, id) => {
    await sql("DELETE FROM playlists WHERE id = ?", [id]);
    res.json({ success: true });
  }));

  router.get("/api/me/playlists/:pid/songs", own(async (req, res, id) => {
    sendSongs(res, await sql(
      `SELECT data FROM playlist_songs WHERE playlist_id = ?
       ORDER BY added_at LIMIT 50 OFFSET ${offsetOf(req)}`,
      [id],
    ));
  }));

  router.post("/api/me/playlists/:pid/songs", own(async (req, res, id) => {
    const song = toSaved(req.body?.song);
    if (!song) return fail(res, 400, "Data song tidak valid");
    await sql("INSERT INTO playlist_songs (playlist_id, song_id, data) VALUES (?, ?, ?)",
      [id, song.id, JSON.stringify(song)]);
    res.json({ success: true });
  }));

  router.delete("/api/me/playlists/:pid/songs/:songId", own(async (req, res, id) => {
    await sql("DELETE FROM playlist_songs WHERE playlist_id = ? AND song_id = ?",
      [id, req.params.songId]);
    res.json({ success: true });
  }));

  // ===== Persentase naik =====
  async function fetchViews(id) {
    const yt = await getClient();
    const response = await yt.actions.execute("/player", {
      videoId: id, client: "YTMUSIC", parse: false,
    });
    return Number(response.data?.videoDetails?.viewCount) || null;
  }

  const wibDay = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

  // Dipanggil cron 1x sehari: catat jumlah tayang lagu chart
  router.get("/api/cron/snapshot", route(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret || !sameText(String(req.headers.authorization || ""), `Bearer ${secret}`)) {
      return fail(res, 401, "Tidak diizinkan");
    }
    const day = wibDay();
    const summary = {};
    for (const country of (process.env.SNAPSHOT_COUNTRIES || "ID").split(",")) {
      const songs = (await chartSongs(country)).slice(0, 50);
      let saved = 0;
      for (let i = 0; i < songs.length; i += 5) {
        await Promise.all(songs.slice(i, i + 5).map(async (song) => {
          const views = await fetchViews(song.id).catch(() => null);
          if (!views) return;
          await sql(
            `INSERT INTO song_stats (country, day, song_id, views, data) VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE views = VALUES(views), data = VALUES(data)`,
            [country, day, song.id, views, JSON.stringify(toSaved(song))],
          );
          saved++;
        }));
      }
      summary[country] = { found: songs.length, saved };
    }
    res.json({ success: true, day, summary });
  }));

  // Bandingkan 2 catatan terakhir
  router.get("/api/rising", route(async (req, res) => {
    const country = String(req.query.country || "ID").toUpperCase();
    const days = await sql(
      `SELECT DISTINCT DATE_FORMAT(day, '%Y-%m-%d') AS day FROM song_stats
       WHERE country = ? ORDER BY day DESC LIMIT 2`,
      [country],
    );
    if (days.length < 2) return fail(res, 404, "Data belum cukup, butuh catatan 2 hari");

    const [today, before] = days.map((d) => d.day);
    const rows = await sql(
      `SELECT n.data, n.views, o.views AS previous FROM song_stats n
       JOIN song_stats o ON o.song_id = n.song_id AND o.country = n.country AND o.day = ?
       WHERE n.country = ? AND n.day = ?
       ORDER BY (n.views - o.views) / o.views DESC LIMIT 20`,
      [before, country, today],
    );
    res.json({
      success: true,
      country,
      from: before,
      to: today,
      results: rows.map((r, i) => {
        const views = Number(r.views);
        const previous = Number(r.previous);
        return {
          ...JSON.parse(r.data),
          rank: i + 1,
          views,
          gained: views - previous,
          percent: Number((((views - previous) / previous) * 100).toFixed(2)),
        };
      }),
    });
  }));

  return router;
}