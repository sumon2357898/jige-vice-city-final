// 霁哥罪恶城市 — 账号 + 联机 presence 后端 (Cloudflare Pages _worker.js + D1)
// 路由见 _routes.json:只有 /api/* 进 worker,其余静态资源由 Pages 直接 serve。
// 密码加盐 SHA-256 存 D1;session 为 HttpOnly cookie;presence 轮询同步位置/血量/车辆,
// 并捎带短期事件(开枪/命中/击杀),事件按自增 id 拉取去重,过期自动清理。

let schemaReady = false;

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS presence (
      user_id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      x REAL NOT NULL DEFAULT 0,
      y REAL NOT NULL DEFAULT 0,
      z REAL NOT NULL DEFAULT 0,
      yaw REAL NOT NULL DEFAULT 0,
      in_car INTEGER NOT NULL DEFAULT 0,
      hp REAL NOT NULL DEFAULT 100,
      car_type TEXT,
      car_color INTEGER,
      car_yaw REAL,
      updated_at INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`),
  ]);
  // v1 老表补列(已存在则报错忽略)
  for (const col of ["hp REAL NOT NULL DEFAULT 100", "car_type TEXT", "car_color INTEGER", "car_yaw REAL"]) {
    try { await env.DB.prepare(`ALTER TABLE presence ADD COLUMN ${col}`).run(); } catch {}
  }
  // 现金服务器存档 + 兑换码 527788(无敌解锁,每账号一次)
  for (const col of ["cash INTEGER NOT NULL DEFAULT 500", "god_unlocked INTEGER NOT NULL DEFAULT 0", "redeemed INTEGER NOT NULL DEFAULT 0", "mission_idx INTEGER NOT NULL DEFAULT 0", "story_done INTEGER NOT NULL DEFAULT 0"]) {
    try { await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run(); } catch {}
  }
  schemaReady = true;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}
function err(message, status = 400) {
  return json({ error: message }, status);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const COOKIE = "game_token";
function sessionCookie(token) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`;
}
function readCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

async function currentUser(request, env) {
  const token = readCookie(request, COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    "SELECT u.id, u.username, u.cash, u.god_unlocked, u.mission_idx, u.story_done, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?"
  ).bind(token).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, username: row.username, cash: row.cash, godUnlocked: !!row.god_unlocked, missionIdx: row.mission_idx || 0, storyDone: !!row.story_done };
}

async function startSession(env, userId) {
  const token = randomHex(32);
  await env.DB.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(token, userId, Date.now() + 30 * 24 * 3600 * 1000).run();
  return token;
}

function validUsername(name) {
  return typeof name === "string" && /^[\p{L}\p{N}_]{2,16}$/u.test(name.trim());
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, num(v)));
const CAR_TYPES = new Set(["sports", "sedan", "taxi", "police", "suv", "motorcycle", "bicycle"]);

// 只收白名单事件并清洗数值,防止伪造离谱伤害/坐标
function sanitizeEvent(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.kind === "shot") {
    const ends = Array.isArray(raw.ends) ? raw.ends.slice(0, 5).map((e) =>
      Array.isArray(e) ? [clamp(e[0], -400, 400), clamp(e[1], -10, 60), clamp(e[2], -400, 400)] : null
    ).filter(Boolean) : [];
    if (!ends.length) return null;
    return { kind: "shot", ox: clamp(raw.ox, -400, 400), oy: clamp(raw.oy, -10, 60),
      oz: clamp(raw.oz, -400, 400), ends, wep: clamp(raw.wep, 0, 3) | 0 };
  }
  if (raw.kind === "hit") {
    const targetId = num(raw.targetId) | 0;
    if (!targetId) return null;
    return { kind: "hit", targetId, dmg: clamp(raw.dmg, 1, 130), wep: clamp(raw.wep, 0, 3) | 0 };
  }
  if (raw.kind === "kill") {
    return { kind: "kill", killerId: num(raw.killerId) | 0,
      killerName: String(raw.killerName || "").slice(0, 16) };
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (!env.DB) return err("账号服务未配置", 503);
    await ensureSchema(env);
    const method = request.method;
    let body = {};
    if (method === "POST") {
      try { body = await request.json(); } catch { body = {}; }
    }

    if (path === "/api/register" && method === "POST") {
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!validUsername(username)) return err("用户名需 2-16 位（中文/字母/数字/下划线）");
      if (password.length < 4) return err("密码至少 4 位");
      const salt = randomHex(16);
      const hash = await sha256Hex(salt + ":" + password);
      let r;
      try {
        r = await env.DB.prepare("INSERT INTO users (username, pass_hash, salt) VALUES (?, ?, ?)")
          .bind(username, hash, salt).run();
      } catch {
        return err("这个用户名已被注册，换一个或直接登录", 409);
      }
      const token = await startSession(env, r.meta.last_row_id);
      return json({ ok: true, user: { id: r.meta.last_row_id, username, cash: 500, godUnlocked: false, missionIdx: 0, storyDone: false } }, 200,
        { "set-cookie": sessionCookie(token) });
    }

    if (path === "/api/login" && method === "POST") {
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const u = await env.DB.prepare("SELECT id, username, pass_hash, salt, cash, god_unlocked, mission_idx, story_done FROM users WHERE username = ?")
        .bind(username).first();
      if (!u || (await sha256Hex(u.salt + ":" + password)) !== u.pass_hash) {
        return err("用户名或密码不对", 401);
      }
      const token = await startSession(env, u.id);
      return json({ ok: true, user: { id: u.id, username: u.username, cash: u.cash, godUnlocked: !!u.god_unlocked, missionIdx: u.mission_idx || 0, storyDone: !!u.story_done } }, 200,
        { "set-cookie": sessionCookie(token) });
    }

    if (path === "/api/logout" && method === "POST") {
      const me = await currentUser(request, env);
      const token = readCookie(request, COOKIE);
      if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
      if (me) await env.DB.prepare("DELETE FROM presence WHERE user_id = ?").bind(me.id).run();
      return json({ ok: true }, 200,
        { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
    }

    if (path === "/api/me" && method === "GET") {
      const me = await currentUser(request, env);
      return json({ user: me });
    }

    if (path === "/api/redeem" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再兑换", 401);
      if (String(body.code || "").trim() !== "527788") return err("兑换码无效，请检查后重试");
      // 527788 永久有效、不限次数:每次兑换 +100 万并保持无敌解锁
      await env.DB.prepare(
        "UPDATE users SET cash = MIN(999999999, cash + 1000000), god_unlocked = 1, redeemed = 1 WHERE id = ?"
      ).bind(me.id).run();
      const u = await env.DB.prepare("SELECT cash FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, godUnlocked: true });
    }

    if (path === "/api/cash" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const delta = Math.round(clamp(body.delta, -50000, 50000));
      if (!delta) return json({ ok: true, cash: me.cash });
      await env.DB.prepare(
        "UPDATE users SET cash = MIN(999999999, MAX(0, cash + ?)) WHERE id = ?"
      ).bind(delta, me.id).run();
      const u = await env.DB.prepare("SELECT cash FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash });
    }

    if (path === "/api/story" && method === "POST") {
      // 剧情存档:每账号一份 missionIdx/storyDone;reset 回第一章(现金/无敌不受影响)
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      if (body.reset) {
        await env.DB.prepare("UPDATE users SET mission_idx = 0, story_done = 0 WHERE id = ?").bind(me.id).run();
        return json({ ok: true, missionIdx: 0, storyDone: false });
      }
      const idx = Math.max(0, Math.min(30, Math.round(num(body.missionIdx))));
      const done = body.storyDone ? 1 : 0;
      await env.DB.prepare("UPDATE users SET mission_idx = ?, story_done = ? WHERE id = ?").bind(idx, done, me.id).run();
      return json({ ok: true, missionIdx: idx, storyDone: !!done });
    }

    if (path === "/api/leave" && method === "POST") {
      // 退回主菜单:只下线 presence,账号 session 保持登录
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      await env.DB.prepare("DELETE FROM presence WHERE user_id = ?").bind(me.id).run();
      return json({ ok: true });
    }

    if (path === "/api/presence" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再联机", 401);
      const now = Date.now();
      const car = body.car && CAR_TYPES.has(body.car.type) ? body.car : null;
      await env.DB.prepare(
        `INSERT INTO presence (user_id, username, x, y, z, yaw, in_car, hp, car_type, car_color, car_yaw, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, x = excluded.x,
           y = excluded.y, z = excluded.z, yaw = excluded.yaw, in_car = excluded.in_car,
           hp = excluded.hp, car_type = excluded.car_type, car_color = excluded.car_color,
           car_yaw = excluded.car_yaw, updated_at = excluded.updated_at`
      ).bind(me.id, me.username, num(body.x), num(body.y), num(body.z), num(body.yaw),
        car ? 1 : 0, clamp(body.hp, 0, 100),
        car ? car.type : null, car ? (num(car.color) | 0) : null,
        car ? num(car.yaw) : null, now).run();

      // 捎带事件入库(每请求最多 20 条)
      const incoming = Array.isArray(body.events) ? body.events.slice(0, 20) : [];
      for (const raw of incoming) {
        const ev = sanitizeEvent(raw);
        if (!ev) continue;
        await env.DB.prepare(
          "INSERT INTO events (user_id, username, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)"
        ).bind(me.id, me.username, ev.kind, JSON.stringify(ev), now).run();
      }

      await env.DB.batch([
        env.DB.prepare("DELETE FROM presence WHERE updated_at < ?").bind(now - 10000),
        env.DB.prepare("DELETE FROM events WHERE created_at < ?").bind(now - 30000),
      ]);

      const { results } = await env.DB.prepare(
        "SELECT user_id, username, x, y, z, yaw, in_car, hp, car_type, car_color, car_yaw FROM presence WHERE updated_at >= ?"
      ).bind(now - 10000).all();

      // 事件拉取:since 为客户端已处理的最大事件 id;首次(since 缺失/0)只给游标不回放
      const since = body.since == null ? -1 : (num(body.since) | 0);
      let events = [];
      let lastEventId = since;
      if (since >= 0) {
        const { results: evRows } = await env.DB.prepare(
          "SELECT id, user_id, username, payload FROM events WHERE id > ? AND user_id != ? AND created_at >= ? ORDER BY id ASC LIMIT 100"
        ).bind(since, me.id, now - 30000).all();
        events = evRows.map((r) => {
          let p = {};
          try { p = JSON.parse(r.payload); } catch {}
          return { id: r.id, fromId: r.user_id, fromName: r.username, ...p };
        });
        if (events.length) lastEventId = events[events.length - 1].id;
      }
      if (events.length < 100) {
        const maxRow = await env.DB.prepare("SELECT MAX(id) AS m FROM events").first();
        lastEventId = Math.max(since, (maxRow && maxRow.m) || 0);
      }

      return json({
        online: results.length,
        players: results.filter((p) => p.user_id !== me.id).map((p) => ({
          id: p.user_id, username: p.username, x: p.x, y: p.y, z: p.z, yaw: p.yaw,
          inCar: !!p.in_car, hp: p.hp,
          car: p.car_type ? { type: p.car_type, color: p.car_color, yaw: p.car_yaw } : null,
        })),
        events,
        lastEventId,
      });
    }

    return err("接口不存在", 404);
  },
};
