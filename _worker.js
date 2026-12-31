// 霁哥罪恶城市 — 账号 + 联机 presence 后端 (Cloudflare Pages _worker.js + D1)
// 路由见 _routes.json:只有 /api/* 进 worker,其余静态资源由 Pages 直接 serve。
// 密码加盐 SHA-256 存 D1;session 为 HttpOnly cookie;presence 轮询同步位置。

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
      updated_at INTEGER NOT NULL
    )`),
  ]);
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
    "SELECT u.id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?"
  ).bind(token).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, username: row.username };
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
      return json({ ok: true, user: { id: r.meta.last_row_id, username } }, 200,
        { "set-cookie": sessionCookie(token) });
    }

    if (path === "/api/login" && method === "POST") {
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const u = await env.DB.prepare("SELECT id, username, pass_hash, salt FROM users WHERE username = ?")
        .bind(username).first();
      if (!u || (await sha256Hex(u.salt + ":" + password)) !== u.pass_hash) {
        return err("用户名或密码不对", 401);
      }
      const token = await startSession(env, u.id);
      return json({ ok: true, user: { id: u.id, username: u.username } }, 200,
        { "set-cookie": sessionCookie(token) });
    }

    if (path === "/api/logout" && method === "POST") {
      const token = readCookie(request, COOKIE);
      if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
      const me = await currentUser(request, env);
      if (me) await env.DB.prepare("DELETE FROM presence WHERE user_id = ?").bind(me.id).run();
      return json({ ok: true }, 200,
        { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
    }

    if (path === "/api/me" && method === "GET") {
      const me = await currentUser(request, env);
      return json({ user: me });
    }

    if (path === "/api/presence" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再联机", 401);
      const now = Date.now();
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      await env.DB.prepare(
        `INSERT INTO presence (user_id, username, x, y, z, yaw, in_car, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, x = excluded.x,
           y = excluded.y, z = excluded.z, yaw = excluded.yaw, in_car = excluded.in_car,
           updated_at = excluded.updated_at`
      ).bind(me.id, me.username, num(body.x), num(body.y), num(body.z), num(body.yaw),
        body.inCar ? 1 : 0, now).run();
      await env.DB.prepare("DELETE FROM presence WHERE updated_at < ?").bind(now - 10000).run();
      const { results } = await env.DB.prepare(
        "SELECT user_id, username, x, y, z, yaw, in_car FROM presence WHERE updated_at >= ?"
      ).bind(now - 10000).all();
      return json({
        online: results.length,
        players: results.filter((p) => p.user_id !== me.id).map((p) => ({
          id: p.user_id, username: p.username, x: p.x, y: p.y, z: p.z, yaw: p.yaw,
          inCar: !!p.in_car,
        })),
      });
    }

    return err("接口不存在", 404);
  },
};
