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
        ssl: process.env.DB_SSL === "true" ? {
          rejectUnauthorized: true,
          // isi DB_CA kalau sertifikatnya buatan sendiri (isi file ca.pem)
          ...(process.env.DB_CA && { ca: process.env.DB_CA.replace(/\\n/g, "\n") }),
        } : undefined,
      });
      const tables = [
        `users (id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(30) NOT NULL,
          name VARCHAR(80) NOT NULL, avatar VARCHAR(500), device CHAR(64) NOT NULL, UNIQUE KEY (username), UNIQUE KEY (device, name),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
        // kind: likes / downloads / history
        `library (user_id INT NOT NULL, kind VARCHAR(10) NOT NULL, song_id VARCHAR(11) NOT NULL,
          data TEXT NOT NULL, added_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (user_id, kind, song_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
        `playlists (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
          name VARCHAR(100) NOT NULL, is_public TINYINT(1) NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
        `playlist_songs (playlist_id INT NOT NULL, song_id VARCHAR(11) NOT NULL,
          data TEXT NOT NULL, added_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (playlist_id, song_id),
          FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE)`,
        `avatars (user_id INT PRIMARY KEY, data MEDIUMBLOB NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
      `progress (user_id INT NOT NULL, song_id VARCHAR(11) NOT NULL, position INT NOT NULL,
        data TEXT NOT NULL, updated_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (user_id, song_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
      `searches (user_id INT NOT NULL, query VARCHAR(100) NOT NULL,
        searched_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (user_id, query),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
      `settings (user_id INT PRIMARY KEY, data TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
      `listening (user_id INT NOT NULL, day DATE NOT NULL, song_id VARCHAR(11) NOT NULL,
        seconds INT NOT NULL, plays INT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (user_id, day, song_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
      `events (id BIGINT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
        type VARCHAR(40) NOT NULL, data TEXT NOT NULL,
        created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3), KEY (user_id, type, id),
        KEY (user_id, created_at),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`,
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

  const cleanName = (value) => String(value || "").trim().replace(/\s+/g, " ");
  const validName = (value) => value.length >= 3 && value.length <= 50;

  // "Ahmad Amin" -> ahmad.amin, ahmadamin, ahmad_amin, lalu ahmadamin9282, dst.
  function* usernames(name) {
    const words = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().match(/[a-z0-9]+/g) ?? ["user"]; // nama non-latin jadi "user"
    const joined = words.join("").slice(0, 24);
    if (words.join("") !== "user") {
      yield words.join(".").slice(0, 24);
      if (words.length > 1) {
        yield joined;
        yield words.join("_").slice(0, 24);
      }
    }
    for (let i = 0; i < 20; i++) yield `${joined}${1000 + Math.floor(Math.random() * 9000)}`;
  }

  // Akun = perangkat + nama. Cocok keduanya: akun lama. Selain itu: akun baru (kosong)
  router.post("/api/auth/device", route(async (req, res) => {
    const key = String(req.body?.deviceKey || "");
    const name = cleanName(req.body?.name);
    if (!/^[\w-]{16,100}$/.test(key)) return fail(res, 400, "deviceKey tidak valid");
    if (!validName(name)) return fail(res, 400, "Nama 3-50 karakter");
    const device = createHash("sha256").update(key).digest("hex");

    const find = async () => (await sql(
      `SELECT ${publicUser} FROM users WHERE device = ? AND name = ?`, [device, name],
    ))[0];
    const send = (user, isNew) => res.status(isNew ? 201 : 200)
      .json({ success: true, isNew, token: createSession(user.id), user });

    const existing = await find();
    if (existing) return send(existing, false);
    if (tooMany(`reg:${device}`)) return fail(res, 429, "Terlalu banyak percobaan");

    for (const username of usernames(name)) {
      try {
        await sql("INSERT INTO users (username, name, device) VALUES (?, ?, ?)",
          [username, name, device]);
        return send(await find(), true);
      } catch (error) {
        if (error.code !== "ER_DUP_ENTRY") throw error;
        const same = await find(); // request ganda dari perangkat yang sama
        if (same) return send(same, false);
      }
    }
    fail(res, 409, "Gagal membuat username, coba lagi");
  }));

  // ===== Profil =====
  router.get("/api/me", auth(async (req, res) => {
    const [user] = await sql(`SELECT ${publicUser} FROM users WHERE id = ?`, [req.userId]);
    if (!user) return fail(res, 404, "Pengguna tidak ditemukan");
    res.json({ success: true, user });
  }));

  router.patch("/api/me", auth(async (req, res) => {
    const changes = {};
    const { name, username, avatar } = req.body ?? {};
    if (name !== undefined) {
      changes.name = cleanName(name); // nama baru dipakai saat login berikutnya
      if (!validName(changes.name)) return fail(res, 400, "Nama tidak valid");
    }
    if (username !== undefined) {
      changes.username = String(username).trim().toLowerCase();
      if (!/^[a-z0-9_.]{3,30}$/.test(changes.username)) {
        return fail(res, 400, "Username 3-30 karakter: a-z, 0-9, _ .");
      }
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

  // ===== Foto profil (disimpan di database, tanpa layanan luar) =====
  router.post("/api/me/avatar",
    express.raw({ type: "image/jpeg", limit: "200kb" }),
    auth(async (req, res) => {
      const image = req.body;
      // cek isi file benar-benar JPEG, bukan cuma headernya
      if (!Buffer.isBuffer(image) || image.length < 4 || image.readUIntBE(0, 3) !== 0xffd8ff) {
        return fail(res, 400, "Kirim gambar JPEG (maks. 200 KB)");
      }
      await sql(
        `INSERT INTO avatars (user_id, data) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE data = VALUES(data)`,
        [req.userId, image],
      );
      // ?v= berubah tiap upload supaya gambar lama tidak dipakai dari cache
      const avatar = `https://${req.get("host")}/api/avatar/${req.userId}?v=${Date.now()}`;
      await sql("UPDATE users SET avatar = ? WHERE id = ?", [avatar, req.userId]);
      res.json({ success: true, avatar });
    }));

  router.get("/api/avatar/:id", route(async (req, res) => {
    const [row] = await sql("SELECT data FROM avatars WHERE user_id = ?", [String(req.params.id)]);
    if (!row) return fail(res, 404, "Foto tidak ada");
    res.set({
      "Content-Type": "image/jpeg",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    res.send(row.data);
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

  // ===== Posisi terakhir diputar (detik) =====
  router.post("/api/me/progress", auth(async (req, res) => {
    const song = toSaved(req.body?.song);
    const position = Math.floor(Number(req.body?.position));
    if (!song) return fail(res, 400, "Data song tidak valid");
    if (!(position >= 0 && position <= 86400)) return fail(res, 400, "position tidak valid");
    await sql(
      `INSERT INTO progress (user_id, song_id, position, data) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE position = VALUES(position), data = VALUES(data),
       updated_at = CURRENT_TIMESTAMP(3)`,
      [req.userId, song.id, position, JSON.stringify(song)],
    );
    res.json({ success: true });
  }));

  // daftar "lanjutkan menonton"
  router.get("/api/me/progress", auth(async (req, res) => {
    const rows = await sql(
      `SELECT data, position FROM progress WHERE user_id = ?
       ORDER BY updated_at DESC LIMIT 50 OFFSET ${offsetOf(req)}`,
      [req.userId],
    );
    res.json({ success: true,
      results: rows.map((r) => ({ song: JSON.parse(r.data), position: r.position })) });
  }));

  router.get("/api/me/progress/:songId", auth(async (req, res) => {
    const [row] = await sql("SELECT position FROM progress WHERE user_id = ? AND song_id = ?",
      [req.userId, String(req.params.songId)]);
    res.json({ success: true, position: row?.position ?? 0 });
  }));

  // ===== Pencarian terakhir (maks. 20) =====
  const cleanQuery = (value) => String(value || "").trim().replace(/\s+/g, " ").slice(0, 100);

  router.get("/api/me/searches", auth(async (req, res) => {
    const rows = await sql(
      "SELECT query FROM searches WHERE user_id = ? ORDER BY searched_at DESC LIMIT 20",
      [req.userId],
    );
    res.json({ success: true, results: rows.map((r) => r.query) });
  }));

  router.post("/api/me/searches", auth(async (req, res) => {
    const query = cleanQuery(req.body?.q);
    if (!query) return fail(res, 400, "q tidak valid");
    await sql(
      `INSERT INTO searches (user_id, query) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE query = VALUES(query), searched_at = CURRENT_TIMESTAMP(3)`,
      [req.userId, query],
    );
    // buang yang lebih lama dari 20 terbaru
    await sql(
      `DELETE FROM searches WHERE user_id = ? AND searched_at < (
        SELECT searched_at FROM (SELECT searched_at FROM searches WHERE user_id = ?
        ORDER BY searched_at DESC LIMIT 1 OFFSET 19) AS t)`,
      [req.userId, req.userId],
    );
    res.json({ success: true });
  }));

  // ?q=... hapus satu, tanpa q hapus semua
  router.delete("/api/me/searches", auth(async (req, res) => {
    const query = cleanQuery(req.query.q);
    await sql(`DELETE FROM searches WHERE user_id = ?${query ? " AND query = ?" : ""}`,
      query ? [req.userId, query] : [req.userId]);
    res.json({ success: true });
  }));

  // ===== Settings aplikasi (JSON bebas) =====
  async function readSettings(userId) {
    const [row] = await sql("SELECT data FROM settings WHERE user_id = ?", [userId]);
    return row ? JSON.parse(row.data) : {};
  }

  router.get("/api/me/settings", auth(async (req, res) => {
    res.json({ success: true, settings: await readSettings(req.userId) });
  }));

  // hanya key yang dikirim yang diubah, key lain tetap
  router.patch("/api/me/settings", auth(async (req, res) => {
    const changes = req.body?.settings;
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return fail(res, 400, "settings harus berupa object");
    }
    const settings = { ...(await readSettings(req.userId)), ...changes };
    const data = JSON.stringify(settings);
    if (Buffer.byteLength(data) > 20000) return fail(res, 413, "Settings terlalu besar");
    await sql(
      "INSERT INTO settings (user_id, data) VALUES (?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data)",
      [req.userId, data],
    );
    res.json({ success: true, settings });
  }));

  // reset ke default aplikasi
  router.delete("/api/me/settings", auth(async (req, res) => {
    await sql("DELETE FROM settings WHERE user_id = ?", [req.userId]);
    res.json({ success: true });
  }));

  // ===== Aktivitas mendengarkan =====
  router.post("/api/me/activity", auth(async (req, res) => {
    const song = toSaved(req.body?.song);
    const seconds = Math.floor(Number(req.body?.seconds));
    if (!song) return fail(res, 400, "Data song tidak valid");
    if (!(seconds >= 1 && seconds <= 3600)) return fail(res, 400, "seconds harus 1-3600");
    await sql(
      `INSERT INTO listening (user_id, day, song_id, seconds, plays, data) VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE seconds = seconds + VALUES(seconds),
       plays = plays + VALUES(plays), data = VALUES(data)`,
      [req.userId, wibDay(), song.id, seconds, req.body.play === true ? 1 : 0, JSON.stringify(song)],
    );
    res.json({ success: true });
  }));

  // ringkasan N hari terakhir (tanggal WIB)
  router.get("/api/me/activity", auth(async (req, res) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const from = new Date(Date.now() + 7 * 3600 * 1000 - (days - 1) * 86400 * 1000)
      .toISOString().slice(0, 10);
    const where = "FROM listening WHERE user_id = ? AND day >= ?";
    const params = [req.userId, from];
    const [songs, daily] = await Promise.all([
      sql(`SELECT MAX(data) AS data, SUM(seconds) AS seconds, SUM(plays) AS plays
           ${where} GROUP BY song_id ORDER BY seconds DESC`, params),
      sql(`SELECT DATE_FORMAT(day, '%Y-%m-%d') AS date, SUM(seconds) AS seconds
           ${where} GROUP BY day ORDER BY day`, params),
    ]);

    const list = songs.map((r) => ({
      song: JSON.parse(r.data), seconds: Number(r.seconds), plays: Number(r.plays),
    }));
    const artists = new Map();
    for (const { song, seconds } of list) {
      if (song.artist) artists.set(song.artist, (artists.get(song.artist) ?? 0) + seconds);
    }
    res.json({
      success: true,
      totalSeconds: list.reduce((sum, s) => sum + s.seconds, 0),
      totalPlays: list.reduce((sum, s) => sum + s.plays, 0),
      topSongs: list.slice(0, 10),
      topArtists: [...artists].sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([name, seconds]) => ({ name, seconds })),
      daily: daily.map((r) => ({ date: r.date, seconds: Number(r.seconds) })),
    });
  }));

  // ===== Log aktivitas bebas (disimpan 90 hari) =====
  router.post("/api/me/events", auth(async (req, res) => {
    const events = req.body?.events;
    if (!Array.isArray(events) || !events.length || events.length > 50) {
      return fail(res, 400, "events harus berisi 1-50 item");
    }
    const rows = [];
    for (const event of events) {
      const type = String(event?.type || "");
      const data = JSON.stringify(event?.data ?? {});
      if (!/^[a-z_]{2,40}$/.test(type) || data.length > 2000) {
        return fail(res, 400, "type atau data event tidak valid");
      }
      rows.push([req.userId, type, data]);
    }
    await sql(
      `INSERT INTO events (user_id, type, data) VALUES ${rows.map(() => "(?, ?, ?)").join(", ")}`,
      rows.flat(),
    );
    await sql("DELETE FROM events WHERE user_id = ? AND created_at < NOW() - INTERVAL 90 DAY",
      [req.userId]);
    res.json({ success: true, saved: rows.length });
  }));

  router.get("/api/me/events", auth(async (req, res) => {
    const type = String(req.query.type || "");
    const rows = await sql(
      `SELECT type, data, UNIX_TIMESTAMP(created_at) AS at FROM events
       WHERE user_id = ?${type ? " AND type = ?" : ""}
       ORDER BY id DESC LIMIT 50 OFFSET ${offsetOf(req)}`,
      type ? [req.userId, type] : [req.userId],
    );
    res.json({ success: true, results: rows.map((r) => ({
      type: r.type, data: JSON.parse(r.data), at: Math.round(Number(r.at) * 1000),
    })) });
  }));

  router.delete("/api/me/events", auth(async (req, res) => {
    await sql("DELETE FROM events WHERE user_id = ?", [req.userId]);
    res.json({ success: true });
  }));

  // ===== Playlist buatan sendiri =====
  router.get("/api/me/playlists", auth(async (req, res) => {
    const rows = await sql(
      `SELECT p.id, p.name, p.is_public, COUNT(s.song_id) AS total FROM playlists p
       LEFT JOIN playlist_songs s ON s.playlist_id = p.id
       WHERE p.user_id = ? GROUP BY p.id, p.name, p.is_public ORDER BY p.id DESC`,
      [req.userId],
    );
    res.json({ success: true, results: rows.map(({ is_public, total, ...r }) =>
      ({ ...r, total: Number(total), isPublic: Boolean(is_public) })) });
  }));

  // default privat
  router.post("/api/me/playlists", auth(async (req, res) => {
    const name = String(req.body?.name || "").trim();
    if (!name || name.length > 100) return fail(res, 400, "Nama playlist tidak valid");
    const isPublic = req.body?.isPublic === true;
    const { insertId } = await sql(
      "INSERT INTO playlists (user_id, name, is_public) VALUES (?, ?, ?)",
      [req.userId, name, isPublic ? 1 : 0],
    );
    res.status(201).json({ success: true, id: insertId, name, isPublic });
  }));

  // ===== Playlist publik (tanpa login) =====
  const publicSelect = `SELECT p.id, p.name, u.name AS owner, u.username,
    COUNT(s.song_id) AS total FROM playlists p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN playlist_songs s ON s.playlist_id = p.id
    WHERE p.is_public = 1`;
  const publicGroup = "GROUP BY p.id, p.name, u.name, u.username";
  const toPublic = (r) => ({ ...r, total: Number(r.total), isPublic: true });

  router.get("/api/playlists/public", route(async (req, res) => {
    // playlist kosong tidak ditampilkan
    const rows = await sql(
      `${publicSelect} ${publicGroup} HAVING total > 0
       ORDER BY p.id DESC LIMIT 50 OFFSET ${offsetOf(req)}`,
    );
    res.json({ success: true, total: rows.length, results: rows.map(toPublic) });
  }));

  router.get("/api/playlists/public/:pid", route(async (req, res) => {
    const pid = String(req.params.pid);
    const [playlist] = await sql(`${publicSelect} AND p.id = ? ${publicGroup}`, [pid]);
    if (!playlist) return fail(res, 404, "Playlist tidak ditemukan");
    const rows = await sql(
      `SELECT data FROM playlist_songs WHERE playlist_id = ?
       ORDER BY added_at LIMIT 50 OFFSET ${offsetOf(req)}`,
      [pid],
    );
    res.json({
      success: true,
      playlist: toPublic(playlist),
      results: rows.map((r) => JSON.parse(r.data)),
    });
  }));

  // pastikan playlist milik pengguna yang login
  const own = (handler) => auth(async (req, res) => {
    const [playlist] = await sql("SELECT id FROM playlists WHERE id = ? AND user_id = ?",
      [String(req.params.pid), req.userId]);
    if (!playlist) return fail(res, 404, "Playlist tidak ditemukan");
    await handler(req, res, playlist.id);
  });

  // ganti nama dan/atau publik-privat
  router.patch("/api/me/playlists/:pid", own(async (req, res, id) => {
    const { name, isPublic } = req.body ?? {};
    const changes = {};
    if (name !== undefined) {
      changes.name = String(name).trim();
      if (!changes.name || changes.name.length > 100) {
        return fail(res, 400, "Nama playlist tidak valid");
      }
    }
    if (typeof isPublic === "boolean") changes.is_public = isPublic ? 1 : 0;
    const keys = Object.keys(changes);
    if (!keys.length) return fail(res, 400, "Tidak ada yang diubah");
    await sql(
      `UPDATE playlists SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
      [...keys.map((k) => changes[k]), id],
    );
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