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
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS owned_cars (
      user_id INTEGER NOT NULL,
      car_key TEXT NOT NULL,
      bought_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, car_key)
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
  for (const col of ["cash INTEGER NOT NULL DEFAULT 500", "god_unlocked INTEGER NOT NULL DEFAULT 0", "redeemed INTEGER NOT NULL DEFAULT 0", "mission_idx INTEGER NOT NULL DEFAULT 0", "story_done INTEGER NOT NULL DEFAULT 0", "fuel_cans INTEGER NOT NULL DEFAULT 0", "boat_owned INTEGER NOT NULL DEFAULT 0", "heli_owned INTEGER NOT NULL DEFAULT 0", "boat_fuel INTEGER NOT NULL DEFAULT 0", "heli_fuel INTEGER NOT NULL DEFAULT 0", "boat_count INTEGER NOT NULL DEFAULT 0", "heli_count INTEGER NOT NULL DEFAULT 0", "ever_cleared INTEGER NOT NULL DEFAULT 0", "bank_balance INTEGER NOT NULL DEFAULT 0", "chips INTEGER NOT NULL DEFAULT 0", "race_best INTEGER", "boat_tickets INTEGER NOT NULL DEFAULT 0", "return_pass INTEGER NOT NULL DEFAULT 0"]) {
    try { await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run(); } catch {}
  }
  // 船/直升机多辆:旧布尔迁移为数量(已有船/飞机 -> 数量 1,不清零)
  try { await env.DB.prepare("UPDATE users SET boat_count = 1 WHERE boat_owned = 1 AND boat_count = 0").run(); } catch {}
  try { await env.DB.prepare("UPDATE users SET heli_count = 1 WHERE heli_owned = 1 AND heli_count = 0").run(); } catch {}
  // 模式门控:ever_cleared=曾经通关一次(永久,剧情重置不清);已通关存档迁移置位
  try { await env.DB.prepare("UPDATE users SET ever_cleared = 1 WHERE story_done = 1 AND ever_cleared = 0").run(); } catch {}
  // Muse陪玩要联机陪玩,直接放行解锁
  try { await env.DB.prepare("UPDATE users SET ever_cleared = 1 WHERE username = 'Muse陪玩' AND ever_cleared = 0").run(); } catch {}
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

// 车库价目表(Ji 批准,颜色分档):服务器校验价格/余额,前端改包没用
const CAR_CATALOG = {
  'bicycle-cyan': 5000, 'bicycle-orange': 8000, 'bicycle-pink': 12000,
  'sedan-grey': 20000, 'sedan-silver': 50000, 'sedan-blue': 80000, 'sedan-black': 120000,
  'taxi-yellow': 500000,
  'suv-grey': 500000, 'suv-sand': 800000, 'suv-green': 1000000,
  'motorcycle-blue': 1000000, 'motorcycle-red': 1300000, 'motorcycle-black': 1600000,
  'sports-yellow': 2000000, 'sports-blue': 2300000, 'sports-purple': 2600000,
  'sports-orange': 3000000, 'sports-white': 3500000, 'sports-red': 4000000,
};
async function ownedCarKeys(env, userId) {
  const { results } = await env.DB.prepare(
    "SELECT car_key FROM owned_cars WHERE user_id = ? ORDER BY bought_at, car_key"
  ).bind(userId).all();
  return results.map((r) => r.car_key);
}

async function currentUser(request, env) {
  const token = readCookie(request, COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    "SELECT u.id, u.username, u.cash, u.god_unlocked, u.mission_idx, u.story_done, u.fuel_cans, u.boat_owned, u.heli_owned, u.boat_count, u.heli_count, u.boat_fuel, u.heli_fuel, u.ever_cleared, u.redeemed, u.bank_balance, u.chips, u.race_best, u.boat_tickets, u.return_pass, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?"
  ).bind(token).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, username: row.username, cash: row.cash, godUnlocked: !!row.god_unlocked, missionIdx: row.mission_idx || 0, storyDone: !!row.story_done, ownedCars: await ownedCarKeys(env, row.id), fuelCans: row.fuel_cans || 0, boatOwned: (row.boat_count || 0) > 0, heliOwned: (row.heli_count || 0) > 0, boatCount: row.boat_count || 0, heliCount: row.heli_count || 0, boatFuel: row.boat_fuel || 0, heliFuel: row.heli_fuel || 0, everCleared: !!row.ever_cleared, bankBalance: row.bank_balance || 0, chips: row.chips || 0, raceBest: row.race_best || null, boatTickets: row.boat_tickets || 0, returnPass: !!row.return_pass, modesUnlocked: !!(row.ever_cleared || row.story_done || row.god_unlocked || row.redeemed) };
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
const CAR_TYPES = new Set(["sports", "sedan", "taxi", "police", "suv", "motorcycle", "bicycle", "boat", "heli"]);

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
        r = await env.DB.prepare("INSERT INTO users (username, pass_hash, salt, cash) VALUES (?, ?, ?, 100000)")
          .bind(username, hash, salt).run();
      } catch {
        return err("这个用户名已被注册，换一个或直接登录", 409);
      }
      const token = await startSession(env, r.meta.last_row_id);
      return json({ ok: true, user: { id: r.meta.last_row_id, username, cash: 100000, godUnlocked: false, missionIdx: 0, storyDone: false, ownedCars: [], fuelCans: 0, boatOwned: false, heliOwned: false, boatCount: 0, heliCount: 0, boatFuel: 0, heliFuel: 0, everCleared: false, bankBalance: 0, chips: 0, raceBest: null, boatTickets: 0, returnPass: false, modesUnlocked: false } }, 200,
        { "set-cookie": sessionCookie(token) });
    }

    if (path === "/api/login" && method === "POST") {
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const u = await env.DB.prepare("SELECT id, username, pass_hash, salt, cash, god_unlocked, mission_idx, story_done, fuel_cans, boat_owned, heli_owned, boat_count, heli_count, boat_fuel, heli_fuel, ever_cleared, redeemed, bank_balance, chips, race_best, boat_tickets, return_pass FROM users WHERE username = ?")
        .bind(username).first();
      if (!u || (await sha256Hex(u.salt + ":" + password)) !== u.pass_hash) {
        return err("用户名或密码不对", 401);
      }
      const token = await startSession(env, u.id);
      return json({ ok: true, user: { id: u.id, username: u.username, cash: u.cash, godUnlocked: !!u.god_unlocked, missionIdx: u.mission_idx || 0, storyDone: !!u.story_done, ownedCars: await ownedCarKeys(env, u.id), fuelCans: u.fuel_cans || 0, boatOwned: (u.boat_count || 0) > 0, heliOwned: (u.heli_count || 0) > 0, boatCount: u.boat_count || 0, heliCount: u.heli_count || 0, boatFuel: u.boat_fuel || 0, heliFuel: u.heli_fuel || 0, everCleared: !!u.ever_cleared, bankBalance: u.bank_balance || 0, chips: u.chips || 0, raceBest: u.race_best || null, boatTickets: u.boat_tickets || 0, returnPass: !!u.return_pass, modesUnlocked: !!(u.ever_cleared || u.story_done || u.god_unlocked || u.redeemed) } }, 200,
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
      // 527788 永久有效、不限次数:每次兑换 +50 亿(现金上限1000亿)并保持无敌解锁
      await env.DB.prepare(
        "UPDATE users SET cash = MIN(100000000000, cash + 5000000000), god_unlocked = 1, redeemed = 1 WHERE id = ?"
      ).bind(me.id).run();
      const u = await env.DB.prepare("SELECT cash FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, added: Math.max(0, u.cash - me.cash), godUnlocked: true, modesUnlocked: true });
    }

    if (path === "/api/cash" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const delta = Math.round(clamp(body.delta, -100000000000, 100000000000)); // 覆盖赌场最大单笔(赢50亿)/兑换+50亿,结果再钳 0..1000亿
      if (!delta) return json({ ok: true, cash: me.cash });
      await env.DB.prepare(
        "UPDATE users SET cash = MIN(100000000000, MAX(0, cash + ?)) WHERE id = ?"
      ).bind(delta, me.id).run();
      const u = await env.DB.prepare("SELECT cash FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash });
    }


    if (path === "/api/bank" && method === "POST") {
      // 银行存取:现金<->存款互转,服务器原子校验余额,防负数/超额
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const action = String(body.action || "");
      const amount = Math.floor(Number(body.amount));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000000) return err("金额要大于 0");
      let r;
      if (action === "deposit") {
        if ((me.bankBalance || 0) + amount > 100000000000) return err("银行余额上限1000亿，存不下了");
        r = await env.DB.prepare("UPDATE users SET cash = cash - ?, bank_balance = bank_balance + ? WHERE id = ? AND cash >= ? AND bank_balance + ? <= 100000000000").bind(amount, amount, me.id, amount, amount).run();
        if (!r.meta.changes) return err("现金不足，存不了这么多");
      } else if (action === "withdraw") {
        if (me.cash + amount > 100000000000) return err("随身现金上限1000亿，取不下了");
        r = await env.DB.prepare("UPDATE users SET bank_balance = bank_balance - ?, cash = cash + ? WHERE id = ? AND bank_balance >= ? AND cash + ? <= 100000000000").bind(amount, amount, me.id, amount, amount).run();
        if (!r.meta.changes) return err("银行存款不足，取不了这么多");
      } else return err("操作不对");
      const u = await env.DB.prepare("SELECT cash, bank_balance FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, bankBalance: u.bank_balance || 0 });
    }

    if (path === "/api/race" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const timeMs = Math.floor(Number(body.timeMs) || 0); // body 已在入口预解析
      if (timeMs < 20000 || timeMs > 600000) return err("成绩无效");
      await env.DB.prepare("UPDATE users SET race_best = ? WHERE id = ? AND (race_best IS NULL OR race_best > ?)").bind(timeMs, me.id, timeMs).run();
      const u = await env.DB.prepare("SELECT race_best FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, raceBest: u.race_best });
    }
    if (path === "/api/chips" && method === "POST") {
      // 筹码:现金<->筹码兑换 + 赌场下注结算,服务器原子校验余额/上限(筹码上限1000亿)
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const action = String(body.action || "");
      const amount = Math.floor(Number(body.amount));
      let r;
      if (action === "buy" || action === "sell") {
        if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000000) return err("金额要大于 0");
        if (action === "buy") {
          if ((me.chips || 0) + amount > 100000000000) return err("筹码上限1000亿，换不下了");
          r = await env.DB.prepare("UPDATE users SET cash = cash - ?, chips = chips + ? WHERE id = ? AND cash >= ? AND chips + ? <= 100000000000").bind(amount, amount, me.id, amount, amount).run();
          if (!r.meta.changes) return err("现金不足，换不了这么多筹码");
        } else {
          if (me.cash + amount > 100000000000) return err("随身现金上限1000亿，换不下了");
          r = await env.DB.prepare("UPDATE users SET chips = chips - ?, cash = cash + ? WHERE id = ? AND chips >= ? AND cash + ? <= 100000000000").bind(amount, amount, me.id, amount, amount).run();
          if (!r.meta.changes) return err("筹码不足，换不了这么多现金");
        }
      } else if (action === "bet") {
        const bet = Math.floor(Number(body.bet));
        const payout = Math.floor(Number(body.payout));
        if (!Number.isFinite(bet) || bet < 100000 || bet > 100000000) return err("下注必须在10万到1亿筹码之间");
        if (!Number.isFinite(payout) || payout < 0 || payout > bet * 50) return err("派彩不合法");
        r = await env.DB.prepare("UPDATE users SET chips = MIN(100000000000, chips - ? + ?) WHERE id = ? AND chips >= ?").bind(bet, payout, me.id, bet).run();
        if (!r.meta.changes) return err("筹码不足，去柜台兑换");
      } else return err("操作不对");
      const u = await env.DB.prepare("SELECT cash, chips FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, chips: u.chips || 0 });
    }

    if (path === "/api/ticket" && method === "POST") {
      // 船票:任務完成伺服器擲 1/5 掉往返船票;去程消耗一張+回程免費標記
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const action = String(body.action || "");
      if (action === "roll") {
        const granted = Math.random() < 0.2;
        if (granted) await env.DB.prepare("UPDATE users SET boat_tickets = boat_tickets + 1 WHERE id = ?").bind(me.id).run();
        const u = await env.DB.prepare("SELECT boat_tickets, return_pass FROM users WHERE id = ?").bind(me.id).first();
        return json({ ok: true, granted, boatTickets: u.boat_tickets || 0, returnPass: !!u.return_pass });
      }
      if (action === "use") {
        const dir = String(body.dir || "");
        let r;
        if (dir === "out") {
          r = await env.DB.prepare("UPDATE users SET boat_tickets = boat_tickets - 1, return_pass = 1 WHERE id = ? AND boat_tickets > 0").bind(me.id).run();
          if (!r.meta.changes) return err("没有船票，做送货/出租/赛车任务有机会获得往返船票");
        } else if (dir === "back") {
          r = await env.DB.prepare("UPDATE users SET return_pass = 0 WHERE id = ? AND return_pass = 1").bind(me.id).run();
          if (!r.meta.changes) {
            r = await env.DB.prepare("UPDATE users SET boat_tickets = boat_tickets - 1 WHERE id = ? AND boat_tickets > 0").bind(me.id).run();
            if (!r.meta.changes) return err("没有船票，做送货/出租/赛车任务有机会获得往返船票");
          }
        } else return err("方向不对");
        const u = await env.DB.prepare("SELECT boat_tickets, return_pass FROM users WHERE id = ?").bind(me.id).first();
        return json({ ok: true, boatTickets: u.boat_tickets || 0, returnPass: !!u.return_pass });
      }
      return err("操作不对");
    }

    if (path === "/api/buy-car" && method === "POST") {
      // 车库购车:价格/余额/重复购买全服务器校验,扣现金+入库一起走
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再买车", 401);
      const key = String(body.key || "");
      const price = CAR_CATALOG[key];
      if (!price) return err("这辆车不在售");
      if (me.ownedCars.includes(key)) return err("这辆车你已经拥有了", 409);
      if (me.cash < price) return err("现金不足，还差 $" + (price - me.cash).toLocaleString());
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET cash = cash - ? WHERE id = ? AND cash >= ?").bind(price, me.id, price),
        env.DB.prepare("INSERT INTO owned_cars (user_id, car_key) VALUES (?, ?)").bind(me.id, key),
      ]);
      const u = await env.DB.prepare("SELECT cash FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, key, price, cash: u.cash, ownedCars: await ownedCarKeys(env, me.id) });
    }

    if (path === "/api/buy-fuel" && method === "POST") {
      // 油桶 $10,000/桶,可囤,存账号
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再买油桶", 401);
      if (me.cash < 10000) return err("现金不足，油桶 $10,000 一桶");
      await env.DB.prepare("UPDATE users SET cash = cash - 10000, fuel_cans = fuel_cans + 1 WHERE id = ? AND cash >= 10000").bind(me.id).run();
      const u = await env.DB.prepare("SELECT cash, fuel_cans FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, fuelCans: u.fuel_cans });
    }

    if (path === "/api/use-fuel" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      if (!me.fuelCans) return err("没有油桶了，去车库买");
      await env.DB.prepare("UPDATE users SET fuel_cans = fuel_cans - 1 WHERE id = ? AND fuel_cans > 0").bind(me.id).run();
      const u = await env.DB.prepare("SELECT fuel_cans FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, fuelCans: u.fuel_cans });
    }

    if (path === "/api/lose-car" && method === "POST") {
      // 已购车辆爆炸:从已购列表移除,下一局车库不再出现,想开重新买
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const key = String(body.key || "");
      if (!CAR_CATALOG[key]) return err("车辆不存在");
      await env.DB.prepare("DELETE FROM owned_cars WHERE user_id = ? AND car_key = ?").bind(me.id, key).run();
      return json({ ok: true, ownedCars: await ownedCarKeys(env, me.id) });
    }

    if (path === "/api/buy-boat" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再买船", 401);
      if (me.cash < 30000000) return err("现金不足，船 $30,000,000，还差 $" + (30000000 - me.cash).toLocaleString());
      await env.DB.prepare("UPDATE users SET cash = cash - 30000000, boat_owned = 1, boat_count = boat_count + 1 WHERE id = ? AND cash >= 30000000").bind(me.id).run();
      const u = await env.DB.prepare("SELECT cash, boat_count FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, boatOwned: u.boat_count > 0, boatCount: u.boat_count });
    }
    if (path === "/api/buy-heli" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再买直升机", 401);
      if (me.cash < 100000000) return err("现金不足，直升机 $100,000,000，还差 $" + (100000000 - me.cash).toLocaleString());
      await env.DB.prepare("UPDATE users SET cash = cash - 100000000, heli_owned = 1, heli_count = heli_count + 1 WHERE id = ? AND cash >= 100000000").bind(me.id).run();
      const u = await env.DB.prepare("SELECT cash, heli_count FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, heliOwned: u.heli_count > 0, heliCount: u.heli_count });
    }
    if (path === "/api/buy-fuel-kind" && method === "POST") {
      // 三类燃油独立库存:车油桶走 /api/buy-fuel($10,000);船燃油 $1,000,000;直升机燃油 $10,000,000
      const me = await currentUser(request, env);
      if (!me) return err("请先登录再买燃油", 401);
      const kind = String(body.kind || "");
      const conf = { boat: { col: "boat_fuel", price: 1000000 }, heli: { col: "heli_fuel", price: 10000000 } }[kind];
      if (!conf) return err("燃油种类不存在");
      if (me.cash < conf.price) return err("现金不足，还差 $" + (conf.price - me.cash).toLocaleString());
      await env.DB.prepare(`UPDATE users SET cash = cash - ?, ${conf.col} = ${conf.col} + 1 WHERE id = ? AND cash >= ?`).bind(conf.price, me.id, conf.price).run();
      const u = await env.DB.prepare("SELECT cash, boat_fuel, heli_fuel FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, cash: u.cash, boatFuel: u.boat_fuel, heliFuel: u.heli_fuel });
    }
    if (path === "/api/use-fuel-kind" && method === "POST") {
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const kind = String(body.kind || "");
      const conf = { boat: { col: "boat_fuel", have: me.boatFuel }, heli: { col: "heli_fuel", have: me.heliFuel } }[kind];
      if (!conf) return err("燃油种类不存在");
      if (!conf.have) return err("没有这种燃油了，去黑市商店或码头买");
      await env.DB.prepare(`UPDATE users SET ${conf.col} = ${conf.col} - 1 WHERE id = ? AND ${conf.col} > 0`).bind(me.id).run();
      const u = await env.DB.prepare("SELECT boat_fuel, heli_fuel FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, boatFuel: u.boat_fuel, heliFuel: u.heli_fuel });
    }
    if (path === "/api/lose-vehicle" && method === "POST") {
      // 船/直升机爆炸:移除所有权,想再开重新买
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      const kind = String(body.kind || "");
      if (kind === "boat") await env.DB.prepare("UPDATE users SET boat_count = MAX(0, boat_count - 1), boat_owned = CASE WHEN boat_count - 1 > 0 THEN 1 ELSE 0 END WHERE id = ?").bind(me.id).run();
      else if (kind === "heli") await env.DB.prepare("UPDATE users SET heli_count = MAX(0, heli_count - 1), heli_owned = CASE WHEN heli_count - 1 > 0 THEN 1 ELSE 0 END WHERE id = ?").bind(me.id).run();
      else return err("载具不存在");
      const u = await env.DB.prepare("SELECT boat_count, heli_count FROM users WHERE id = ?").bind(me.id).first();
      return json({ ok: true, kind, boatCount: u.boat_count, heliCount: u.heli_count });
    }
    if (path === "/api/story" && method === "POST") {
      // 剧情存档:每账号一份 missionIdx/storyDone;reset 回第一章(现金/无敌不受影响)
      const me = await currentUser(request, env);
      if (!me) return err("请先登录", 401);
      if (body.reset) {
        // 重置只清进度;ever_cleared(通关过一次)永久保留,自由/联机不重新上锁
        await env.DB.prepare("UPDATE users SET mission_idx = 0, story_done = 0 WHERE id = ?").bind(me.id).run();
        return json({ ok: true, missionIdx: 0, storyDone: false, everCleared: me.everCleared, modesUnlocked: me.modesUnlocked });
      }
      const idx = Math.max(0, Math.min(30, Math.round(num(body.missionIdx))));
      const done = (body.storyDone || idx >= 20) ? 1 : 0;
      await env.DB.prepare("UPDATE users SET mission_idx = ?, story_done = ?, ever_cleared = MAX(ever_cleared, ?) WHERE id = ?").bind(idx, done, done, me.id).run();
      return json({ ok: true, missionIdx: idx, storyDone: !!done, everCleared: !!(me.everCleared || done), modesUnlocked: !!(me.modesUnlocked || done) });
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
