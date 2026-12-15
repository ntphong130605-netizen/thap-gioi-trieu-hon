"use strict";
/* Máy chủ thời gian thực cho Thập Giới Triệu Hồn.
   - WebSocket /ws: chat thế giới, ghép trận, lời mời, truyền hành động PvP.
   - Xác thực bằng token đăng nhập Supabase (kiểm tra trực tiếp với Supabase).
   - Neon (Postgres): lưu kết quả PvP và điểm Elo.
   Biến môi trường: PORT, DATABASE_URL (Neon), SUPABASE_URL, SUPABASE_KEY, ORIGINS, DEV_AUTH (chỉ để test). */
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = +process.env.PORT || 8080;
const SUPABASE_URL = process.env.SUPABASE_URL || "https://ugaxkltkmkeyodctuswg.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_KEY || "sb_publishable_nllxzMbueZ_CAEIJaCWolw_ImQeGHFL";
const ORIGINS = (process.env.ORIGINS || "https://ntphong130605-netizen.github.io").split(",").map(s => s.trim()).filter(Boolean);
const DEV_AUTH = process.env.DEV_AUTH === "1";
const MAX_MSG = 256 * 1024;
const MAX_CONN = +process.env.MAX_CONN || 2000;
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* Tuần thi đấu: bắt đầu thứ Hai 00:00 giờ Việt Nam (UTC+7); khóa tuần = ngày thứ Hai (YYYY-MM-DD) */
function weekKey(t) {
  const d = new Date((t || Date.now()) + 7 * 3600e3); const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow); return d.toISOString().slice(0, 10);
}
function weekEnd(t) { const d = new Date(weekKey(t) + "T00:00:00Z"); return d.getTime() - 7 * 3600e3 + 7 * 86400e3; }

/* ---------- Lưu trữ: Neon (Postgres) hoặc bộ nhớ khi chưa cấu hình ---------- */
function makeStore(pool) {
  if (!pool) {
    const rating = new Map(), matches = new Map(), wk = new Map();
    const addWk = (u, n, d, win) => { const k = weekKey() + "|" + u; const r = wk.get(k) || { uid: u, nick: "", pts: 0, w: 0, l: 0 }; r.pts += d; r.w += win ? 1 : 0; r.l += win ? 0 : 1; r.nick = n || r.nick; wk.set(k, r); };
    return {
      kind: "memory",
      async init() {},
      async rating(uid) { return rating.get(uid) || { uid, elo: 1000, w: 0, l: 0 }; },
      async record(m) {
        if (matches.has(m.room)) return null;
        matches.set(m.room, m);
        const get = u => rating.get(u) || { uid: u, nick: "", elo: 1000, w: 0, l: 0 };
        const a = get(m.a), b = get(m.b);
        const ea = 1 / (1 + Math.pow(10, (b.elo - a.elo) / 400));
        const sa = m.winner === m.a ? 1 : 0, K = 32;
        const da = Math.round(K * (sa - ea)), db = -da;
        a.elo += da; b.elo += db; a.nick = m.an || a.nick; b.nick = m.bn || b.nick;
        if (sa) { a.w++; b.l++; } else { b.w++; a.l++; }
        rating.set(m.a, a); rating.set(m.b, b);
        addWk(m.a, m.an, da, !!sa); addWk(m.b, m.bn, db, !sa);
        return { [m.a]: { delta: da, elo: a.elo, w: a.w, l: a.l }, [m.b]: { delta: db, elo: b.elo, w: b.w, l: b.l } };
      },
      async top(n) { return [...rating.values()].sort((x, y) => y.elo - x.elo).slice(0, n); },
      async weekTop(n, uid) {
        const p = weekKey() + "|", all = [...wk.entries()].filter(([k]) => k.startsWith(p)).map(([, v]) => v).sort((x, y) => y.pts - x.pts || y.w - x.w);
        const i = uid ? all.findIndex(r => r.uid === uid) : -1;
        return { week: weekKey(), end: weekEnd(), total: all.length, top: all.slice(0, n), me: i >= 0 ? { ...all[i], rank: i + 1 } : null };
      },
    };
  }
  return {
    kind: "postgres",
    async init() {
      await pool.query(`create table if not exists pvp_rating (
        uid text primary key, nick text not null default '', elo int not null default 1000,
        w int not null default 0, l int not null default 0, updated timestamptz not null default now())`);
      await pool.query(`create table if not exists pvp_match (
        id bigserial primary key, room text unique not null, a text not null, b text not null,
        winner text not null, reason text, at timestamptz not null default now())`);
      await pool.query(`create table if not exists pvp_week (
        wk text not null, uid text not null, nick text not null default '', pts int not null default 0,
        w int not null default 0, l int not null default 0, primary key (wk, uid))`);
      await pool.query(`create index if not exists pvp_rating_elo on pvp_rating (elo desc)`);
    },
    async rating(uid) {
      const r = await pool.query("select uid, nick, elo, w, l from pvp_rating where uid=$1", [uid]);
      return r.rows[0] || { uid, elo: 1000, w: 0, l: 0 };
    },
    async record(m) {
      const c = await pool.connect();
      try {
        await c.query("begin");
        const ins = await c.query("insert into pvp_match(room,a,b,winner,reason) values($1,$2,$3,$4,$5) on conflict (room) do nothing returning id",
          [m.room, m.a, m.b, m.winner, m.reason || ""]);
        if (!ins.rowCount) { await c.query("rollback"); return null; }
        await c.query("insert into pvp_rating(uid,nick) values($1,$2),($3,$4) on conflict (uid) do nothing", [m.a, m.an || "", m.b, m.bn || ""]);
        const rs = await c.query("select uid, elo from pvp_rating where uid in ($1,$2) order by uid for update", [m.a, m.b]);
        const el = {}; rs.rows.forEach(r => el[r.uid] = r.elo);
        const ea = 1 / (1 + Math.pow(10, (el[m.b] - el[m.a]) / 400)), sa = m.winner === m.a ? 1 : 0, K = 32;
        const da = Math.round(K * (sa - ea)), db = -da;
        const up = async (u, n, d, win) => (await c.query(
          "update pvp_rating set elo=elo+$2, w=w+$3, l=l+$4, nick=case when $5<>'' then $5 else nick end, updated=now() where uid=$1 returning elo,w,l",
          [u, d, win ? 1 : 0, win ? 0 : 1, n || ""])).rows[0];
        const ra = await up(m.a, m.an, da, sa === 1), rb = await up(m.b, m.bn, db, sa === 0);
        const wkk = weekKey();
        const uw = (u, n, d, win) => c.query("insert into pvp_week(wk,uid,nick,pts,w,l) values($1,$2,$3,$4,$5,$6) on conflict (wk,uid) do update set pts=pvp_week.pts+$4, w=pvp_week.w+$5, l=pvp_week.l+$6, nick=case when $3<>'' then $3 else pvp_week.nick end",
          [wkk, u, n || "", d, win ? 1 : 0, win ? 0 : 1]);
        await uw(m.a, m.an, da, sa === 1); await uw(m.b, m.bn, db, sa === 0);
        await c.query("commit");
        return { [m.a]: { delta: da, elo: ra.elo, w: ra.w, l: ra.l }, [m.b]: { delta: db, elo: rb.elo, w: rb.w, l: rb.l } };
      } catch (e) { try { await c.query("rollback"); } catch (_) {} throw e; }
      finally { c.release(); }
    },
    async weekTop(n, uid) {
      const wkk = weekKey();
      const t = (await pool.query("select uid, nick, pts, w, l from pvp_week where wk=$1 order by pts desc, w desc limit $2", [wkk, n])).rows;
      const tot = +(await pool.query("select count(*) c from pvp_week where wk=$1", [wkk])).rows[0].c;
      let me = null;
      if (uid) {
        const r = (await pool.query("select uid, nick, pts, w, l from pvp_week where wk=$1 and uid=$2", [wkk, uid])).rows[0];
        if (r) { const a = +(await pool.query("select count(*) c from pvp_week where wk=$1 and (pts>$2 or (pts=$2 and w>$3))", [wkk, r.pts, r.w])).rows[0].c; me = { ...r, rank: a + 1 }; }
      }
      return { week: wkk, end: weekEnd(), total: tot, top: t, me };
    },
    async top(n) {
      return (await pool.query("select uid, nick, elo, w, l from pvp_rating order by elo desc limit $1", [n])).rows;
    },
  };
}

/* ---------- Xác thực ---------- */
const authCache = new Map(); // token -> {uid, exp}
async function verify(token) {
  if (typeof token !== "string" || token.length > 4000) return null;
  if (DEV_AUTH && token.startsWith("dev:")) return token.slice(4).slice(0, 64);
  if (token.length < 8) return null;
  const c = authCache.get(token);
  if (c && c.exp > Date.now()) return c.uid;
  try {
    const r = await fetch(SUPABASE_URL + "/auth/v1/user", { headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + token } });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !j.id) return null;
    authCache.set(token, { uid: j.id, exp: Date.now() + 10 * 60 * 1000 });
    if (authCache.size > 5000) for (const k of authCache.keys()) { authCache.delete(k); if (authCache.size < 3000) break; }
    return j.id;
  } catch (e) { return null; }
}

/* ---------- Trạng thái ---------- */
const channels = new Map();   // tên kênh -> Set<ws>
const byUid = new Map();      // uid -> Set<ws>
const rooms = new Map();      // phòng PvP -> {members:Set<uid>, names:{}, reports:{}, done:false, t}
let store, online = 0;

const isInbox = n => n.startsWith("inbox-");
const validName = n => typeof n === "string" && /^[A-Za-z0-9_:.\-]{1,80}$/.test(n);
function canJoin(ws, name) {
  if (name === "world" || name === "pvp-lobby") return true;
  if (isInbox(name)) return name === "inbox-" + ws.uid;
  if (name.startsWith("pvp-")) {
    const room = name.slice(4), set = channels.get(name);
    if (set && set.size >= 2 && !set.has(ws)) return false;
    return room.length >= 6;
  }
  return false;
}
function sendTo(set, obj, except) {
  if (!set) return;
  const s = JSON.stringify(obj);
  for (const w of set) if (w !== except && w.readyState === 1) w.send(s);
}
function leaveAll(ws) {
  for (const name of ws.chs) {
    const set = channels.get(name);
    if (set) { set.delete(ws); if (!set.size) channels.delete(name); }
    if (name.startsWith("pvp-") && name !== "pvp-lobby") roomLeft(name.slice(4), ws.uid);
  }
  ws.chs.clear();
}
function roomLeft(room, uid) {
  const r = rooms.get(room); if (!r) return;
  r.gone = r.gone || {}; r.gone[uid] = Date.now();
  setTimeout(() => settle(room, true), 16000);
}
/* kết quả PvP: hai bên báo trùng nhau thì ghi; một bên báo mà bên kia đã rời thì cũng ghi nếu bên báo là người thắng */
async function settle(room, late) {
  const r = rooms.get(room); if (!r || r.done) return;
  const ids = [...r.members]; if (ids.length !== 2) return;
  const [a, b] = ids, ra = r.reports[a], rb = r.reports[b];
  let winner = null, reason = "";
  if (ra && rb && ra === rb) { winner = ra; reason = "agree"; }
  else if (ra && rb && ra !== rb) { r.done = true; log("tranh chấp kết quả", room); notify(r, { t: "elo", room, err: "dispute" }); return; }
  else if (late) {
    const one = ra ? a : rb ? b : null;
    if (one && (ra || rb) === one) { winner = one; reason = "opponent-left"; }
  }
  if (!winner) return;
  r.done = true;
  try {
    const res = await store.record({ room, a, b, winner, reason, an: r.names[a], bn: r.names[b] });
    if (res) notify(r, { t: "elo", room, win: winner, ...{ r: res } });
  } catch (e) { log("lỗi ghi kết quả", e.message); }
  setTimeout(() => rooms.delete(room), 60000);
}
function notify(r, obj) {
  for (const u of r.members) {
    const mine = obj.r ? { t: "elo", room: obj.room, win: obj.win, you: obj.r[u] } : obj;
    sendTo(byUid.get(u), mine);
  }
}

/* ---------- Xử lý tin nhắn ---------- */
function bucket(ws, cost) {
  const now = Date.now();
  ws.tok = Math.min(60, ws.tok + (now - ws.tt) / 1000 * 25); ws.tt = now;
  if (ws.tok < cost) return false;
  ws.tok -= cost; return true;
}
async function onMessage(ws, raw) {
  if (raw.length > MAX_MSG) return ws.close(1009, "too big");
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== "string") return;
  if (m.t === "ping") return ws.send('{"t":"pong"}');
  if (m.t === "auth") {
    if (ws.uid) return;
    const uid = await verify(m.token);
    if (!uid) { ws.send('{"t":"err","e":"auth"}'); return ws.close(4001, "auth"); }
    ws.uid = uid; ws.nick = String(m.nick || "").slice(0, 16);
    if (!byUid.has(uid)) byUid.set(uid, new Set());
    byUid.get(uid).add(ws);
    ws.send(JSON.stringify({ t: "ok", uid, online }));
    return;
  }
  if (!ws.uid) return;
  if (!bucket(ws, 1)) return;
  if (m.t === "join") {
    const name = m.ch; if (!validName(name) || !canJoin(ws, name)) return ws.send(JSON.stringify({ t: "deny", ch: name }));
    if (!channels.has(name)) channels.set(name, new Set());
    channels.get(name).add(ws); ws.chs.add(name);
    if (name.startsWith("pvp-") && name !== "pvp-lobby") {
      const room = name.slice(4); let r = rooms.get(room);
      if (!r) rooms.set(room, r = { members: new Set(), names: {}, reports: {}, done: false });
      if (r.members.size < 2 || r.members.has(ws.uid)) { r.members.add(ws.uid); r.names[ws.uid] = ws.nick; if (r.gone) delete r.gone[ws.uid]; }
    }
    ws.send(JSON.stringify({ t: "joined", ch: name }));
    return;
  }
  if (m.t === "leave") {
    const name = m.ch, set = channels.get(name);
    if (set) { set.delete(ws); if (!set.size) channels.delete(name); }
    ws.chs.delete(name); return;
  }
  if (m.t === "send") {
    const name = m.ch; if (!validName(name)) return;
    if (!ws.chs.has(name) && !isInbox(name)) return;
    if (name === "world") { if (!bucket(ws, 8)) return; }
    const out = { t: "msg", ch: name, ev: String(m.ev || "").slice(0, 20), pl: m.pl, u: ws.uid };
    if (isInbox(name)) {
      const uid = name.slice(6);
      return sendTo(byUid.get(uid), out, ws);
    }
    return sendTo(channels.get(name), out, ws);
  }
  if (m.t === "res") { // báo kết quả PvP: w = true nếu mình thắng
    const room = String(m.room || ""), r = rooms.get(room);
    if (!r || !r.members.has(ws.uid) || r.done) return;
    const other = [...r.members].find(u => u !== ws.uid);
    if (!other) return;
    r.reports[ws.uid] = m.w ? ws.uid : other;
    r.t = Date.now();
    await settle(room, false);
    if (!r.done) setTimeout(() => settle(room, true), 16000);
    return;
  }
  if (m.t === "top") {
    try { ws.send(JSON.stringify({ t: "top", rows: await store.top(20), me: await store.rating(ws.uid) })); } catch (e) {}
  }
}

/* ---------- Khởi động ---------- */
async function main(opts) {
  opts = opts || {};
  let pool = opts.pool || null;
  if (!pool && process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, ssl: process.env.DATABASE_SSL === "0" ? false : { rejectUnauthorized: false } });
  }
  store = makeStore(pool);
  await store.init();
  log("lưu trữ:", store.kind);

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin, okOrigin = origin && ORIGINS.includes(origin);
    const h = { "content-type": "application/json", "access-control-allow-origin": okOrigin ? origin : ORIGINS[0] || "*" };
    if (req.url === "/" || req.url === "/health") { res.writeHead(200, h); return res.end(JSON.stringify({ ok: true, online, channels: channels.size, store: store.kind })); }
    if (req.url === "/top") {
      try { res.writeHead(200, h); return res.end(JSON.stringify(await store.top(20))); }
      catch (e) { res.writeHead(500, h); return res.end('{"ok":false}'); }
    }
    const wm = /^\/week(?:\/([0-9a-fA-F-]{36}))?$/.exec((req.url || "").split("?")[0]);
    if (wm) {
      try { res.writeHead(200, h); return res.end(JSON.stringify(await store.weekTop(30, wm[1] || ""))); }
      catch (e) { res.writeHead(500, h); return res.end('{"ok":false}'); }
    }
    const mr = /^\/rating\/([0-9a-fA-F-]{36})$/.exec((req.url || "").split("?")[0]);
    if (mr) {
      try { res.writeHead(200, h); return res.end(JSON.stringify(await store.rating(mr[1]))); }
      catch (e) { res.writeHead(500, h); return res.end('{"ok":false}'); }
    }
    res.writeHead(404, h); res.end('{"ok":false}');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (req.url.split("?")[0] !== "/ws" || (origin && !ORIGINS.includes(origin) && !DEV_AUTH) || online >= MAX_CONN) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws));
  });
  wss.on("connection", ws => {
    online++; ws.chs = new Set(); ws.tok = 60; ws.tt = Date.now(); ws.alive = true; ws.uid = null;
    const to = setTimeout(() => { if (!ws.uid) ws.close(4002, "no auth"); }, 10000);
    ws.on("pong", () => { ws.alive = true; });
    ws.on("message", d => { onMessage(ws, d.toString()).catch(e => log("lỗi xử lý", e.message)); });
    ws.on("close", () => {
      online--; clearTimeout(to); leaveAll(ws);
      if (ws.uid) { const s = byUid.get(ws.uid); if (s) { s.delete(ws); if (!s.size) byUid.delete(ws.uid); } }
    });
    ws.on("error", () => {});
  });
  setInterval(() => { // dọn kết nối chết
    for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} }
  }, 30000);
  server.listen(opts.port != null ? opts.port : PORT, () => log("lắng nghe cổng", server.address().port));
  return { server, wss };
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { main };
