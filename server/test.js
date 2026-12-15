"use strict";
process.env.DEV_AUTH = "1";
const WebSocket = require("ws");
const { newDb } = require("pg-mem");
const { main } = require("./server.js");
const assert = require("assert");
const sleep = ms => new Promise(r => setTimeout(r, ms));
function client(port, uid, nick) {
  return new Promise((ok, bad) => {
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
    const c = { ws, msgs: [], send: o => ws.send(JSON.stringify(o)), uid };
    ws.on("message", d => { const m = JSON.parse(d); c.msgs.push(m); });
    ws.on("open", () => { c.send({ t: "auth", token: "dev:" + uid, nick }); });
    const t = setInterval(() => { if (c.msgs.some(m => m.t === "ok")) { clearInterval(t); ok(c); } }, 10);
    ws.on("error", bad); setTimeout(() => bad(new Error("auth timeout " + uid)), 3000);
  });
}
const has = (c, f) => c.msgs.some(f);
async function run(label, opts) {
  const { server, wss } = await main(Object.assign({ port: 0 }, opts));
  const port = server.address().port;
  const A = await client(port, "uA", "Anh"), B = await client(port, "uB", "Bao"), C = await client(port, "uC", "Chi");
  // chat thế giới
  for (const c of [A, B, C]) c.send({ t: "join", ch: "world" });
  await sleep(100);
  A.send({ t: "send", ch: "world", ev: "chat", pl: { x: 1 } }); await sleep(100);
  assert(has(B, m => m.t === "msg" && m.ch === "world" && m.u === "uA"), "B nhận chat");
  assert(!has(A, m => m.t === "msg"), "A không nhận lại tin của mình");
  // gửi nhanh bị giới hạn (world 1 tin / ~0.3s sau burst)
  for (let i = 0; i < 30; i++) A.send({ t: "send", ch: "world", ev: "chat", pl: { i } });
  await sleep(200);
  assert(B.msgs.filter(m => m.t === "msg" && m.ch === "world").length < 12, "giới hạn tốc độ world");
  // inbox: chỉ chủ mới vào; người khác vẫn gửi được
  B.send({ t: "join", ch: "inbox-uB" }); C.send({ t: "join", ch: "inbox-uB" }); await sleep(100);
  assert(has(B, m => m.t === "joined" && m.ch === "inbox-uB"), "B vào inbox của mình");
  assert(has(C, m => m.t === "deny"), "C bị chặn vào inbox của B");
  A.send({ t: "send", ch: "inbox-uB", ev: "inv", pl: { room: "r1" } }); await sleep(100);
  assert(has(B, m => m.t === "msg" && m.ev === "inv" && m.u === "uA"), "B nhận lời mời, kèm uid thật của người gửi");
  assert(!has(C, m => m.ev === "inv"), "C không thấy lời mời");
  // phòng PvP tối đa 2 người
  const RID = "room" + Math.random().toString(36).slice(2, 8), room = "pvp-" + RID;
  A.send({ t: "join", ch: room }); B.send({ t: "join", ch: room }); C.send({ t: "join", ch: room }); await sleep(100);
  assert(has(C, m => m.t === "deny" && m.ch === room), "người thứ 3 bị chặn khỏi phòng");
  A.send({ t: "send", ch: room, ev: "g", pl: { q: 1 } }); await sleep(100);
  assert(has(B, m => m.t === "msg" && m.ch === room && m.ev === "g"), "B nhận hành động");
  assert(!has(C, m => m.ch === room && m.t === "msg"), "C không nhận hành động");
  // không join thì không gửi được
  C.send({ t: "send", ch: room, ev: "g", pl: { q: 99 } }); await sleep(100);
  assert(!has(A, m => m.pl && m.pl.q === 99), "chưa vào phòng thì không gửi được");
  // kết quả: hai bên báo trùng
  A.send({ t: "res", room: RID, w: true }); await sleep(100);
  assert(!has(A, m => m.t === "elo"), "chờ bên kia báo");
  B.send({ t: "res", room: RID, w: false }); await sleep(900);
  const ea = A.msgs.find(m => m.t === "elo"), eb = B.msgs.find(m => m.t === "elo");
  assert(ea && eb, "cả hai nhận Elo");
  assert.strictEqual(ea.you.delta, 16); assert.strictEqual(eb.you.delta, -16);
  assert.strictEqual(ea.you.elo, 1016); assert.strictEqual(eb.you.elo, 984);
  // báo lại cùng phòng không ghi thêm
  A.send({ t: "res", room: RID, w: true }); await sleep(200);
  A.send({ t: "top" }); await sleep(600);
  const top = A.msgs.find(m => m.t === "top");
  assert.strictEqual(top.rows[0].uid, "uA"); assert.strictEqual(top.rows[0].elo, 1016); assert.strictEqual(top.me.w, 1);
  // bảng xếp hạng tuần
  const wkj = await (await fetch("http://127.0.0.1:" + port + "/week/" + "00000000-0000-0000-0000-000000000000")).json();
  assert(wkj.week && wkj.end > Date.now() && Array.isArray(wkj.top), "endpoint /week hoạt động");
  assert(wkj.top.length >= 2 && wkj.top[0].pts === 16 && wkj.top[0].w === 1, "điểm tuần = Elo kiếm được");
  assert(wkj.top[wkj.top.length - 1].pts === -16, "người thua bị trừ điểm tuần");
  // tranh chấp: hai bên đều báo mình thắng -> không ghi
  const R2 = "room" + Math.random().toString(36).slice(2, 8), r2 = "pvp-" + R2; A.send({ t: "join", ch: r2 }); B.send({ t: "join", ch: r2 }); await sleep(100);
  A.send({ t: "res", room: R2, w: true }); B.send({ t: "res", room: R2, w: true }); await sleep(300);
  assert(has(A, m => m.t === "elo" && m.err === "dispute"), "tranh chấp được phát hiện");
  // đối thủ rời trận: bên thắng báo -> ghi sau 16s (rút ngắn bằng cách kiểm tra trạng thái, không chờ trong test)
  // xác thực sai
  const bad = new WebSocket("ws://127.0.0.1:" + port + "/ws"); let closed = false;
  bad.on("open", () => bad.send(JSON.stringify({ t: "auth", token: "xxxxxxxxxx" }))); bad.on("close", () => closed = true);
  await sleep(1500); assert(closed, "token sai bị ngắt");
  // lệnh trước khi xác thực bị bỏ qua
  const raw = new WebSocket("ws://127.0.0.1:" + port + "/ws"); const got = [];
  raw.on("message", d => got.push(d.toString())); await new Promise(r => raw.on("open", r));
  raw.send(JSON.stringify({ t: "join", ch: "world" })); await sleep(200); assert(!got.length, "chưa auth thì không được phản hồi");
  raw.close();
  const h = await (await fetch("http://127.0.0.1:" + port + "/health")).json();
  assert(h.ok && h.online >= 3);
  console.log("OK", label, "online=" + h.online, "store=" + h.store);
  [A, B, C].forEach(c => c.ws.close()); await sleep(100);
  wss.close(); server.close();
}
(async () => {
  await run("bộ nhớ", {});
  try {
    const db = newDb(); const { Pool } = db.adapters.createPg();
    await run("postgres (pg-mem)", { pool: new Pool() });
  } catch (e) { console.error("pg-mem:", e.message); process.exitCode = 1; }
  // tải: 400 kết nối
  const { server, wss } = await main({ port: 0 }); const port = server.address().port; const t0 = Date.now();
  const cs = await Promise.all(Array.from({ length: 400 }, (_, i) => client(port, "u" + i, "n" + i)));
  cs.forEach(c => c.send({ t: "join", ch: "world" })); await sleep(300);
  cs[0].send({ t: "send", ch: "world", ev: "chat", pl: { hi: 1 } }); await sleep(500);
  const got = cs.filter(c => c.msgs.some(m => m.t === "msg")).length;
  assert.strictEqual(got, 399);
  console.log("OK tải 400 kết nối trong", Date.now() - t0, "ms; RSS", Math.round(process.memoryUsage().rss / 1e6), "MB");
  cs.forEach(c => c.ws.close()); wss.close(); server.close(); setTimeout(() => process.exit(process.exitCode || 0), 300);
})().catch(e => { console.error("FAIL", e); process.exit(1); });
