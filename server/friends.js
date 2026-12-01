// 売倍アイランド v13：フレンド機能（baibai-island-server に足す部品）
// しくみ：サーバーは何も保存しない（データベースなし）。いまページを開いている人（オンラインの人）の情報だけを、メモリに置く。
//   ・フレンドコード（数字12桁）と合言葉（ランダムな32文字）は、各自の端末が作る。サーバーは合言葉のハッシュで本人を確かめる
//   ・オンライン状態は、お互いが相手をフレンド一覧に入れている時だけ知らせる
//   ・サーバーを再起動すると、申請と招待は消える（フレンドの一覧は各自の端末にあるので消えない）
// 使い方（server.js）：
//   const friends = require('./friends');
//   app.use('/island/fr', guard, friends());   // ← 404 を返す処理（app.use((req,res)=>res.status(404)...)）より前に書く
'use strict';
const express = require('express');
const crypto = require('crypto');

const LIVE_MS = 35000;          // この時間、同期がなければオフライン（ゲームは10秒ごとに同期する）
const REQ_TTL = 10 * 60000;     // フレンド申請の有効時間（10分）
const INV_TTL = 5 * 60000;      // 招待の有効時間（5分）
const MAX_ON = 5000, MAX_F = 50, MAX_RQ = 20, MAX_IV = 10;
const RE_CODE = /^\d{12}$/, RE_TOK = /^[0-9a-f]{32}$/;
const ST = new Set(['title', 'solo', 'lobby', 'play', 'hide']);
const hashOf = tok => crypto.createHash('sha256').update('bbi-fr:' + tok).digest('hex').slice(0, 32);
const cleanName = s => String(s == null ? '' : s).replace(/[\u0000-\u001f<>&"'`]/g, '').trim().slice(0, 8);
const cleanLook = a => Array.isArray(a) ? a.slice(0, 8).map(v => Math.max(0, Math.min(99, v | 0))) : null;

module.exports = function friends() {
  const r = express.Router();
  const ON = new Map();       // フレンドコード → オンラインの人
  const hits = new Map();     // 回数の制限（キー → { n, t }）
  const now = () => Date.now();
  r.use((req, res, next) => {
    if (!res.getHeader('Access-Control-Allow-Origin') && !req.headers.origin) res.setHeader('Access-Control-Allow-Origin', '*');   // server.js 側で許可した場所は、そちらの設定をそのまま使う
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });
  r.use(express.text({ type: () => true, limit: '8kb' }));   // ゲームは text/plain で JSON を送る（ブラウザの事前確認なし）
  const ipOf = req => String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '');
  const over = (key, max, ms) => { const t = now(); let e = hits.get(key); if (!e || t - e.t > ms) { e = { n: 0, t }; hits.set(key, e); } e.n++; return e.n > max; };
  const body = req => { let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } } return b && typeof b === 'object' && !Array.isArray(b) ? b : null; };
  const live = p => !!(p && now() - p.seen < LIVE_MS);
  const sweep = () => { const t = now(); for (const [c, p] of ON) if (t - p.seen > LIVE_MS * 3) ON.delete(c); for (const [k, e] of hits) if (t - e.t > 120000) hits.delete(k); };
  const tm = setInterval(sweep, 30000); if (tm.unref) tm.unref();
  const mutual = (a, b) => !!(a && b && a !== b && live(a) && live(b) && a.f.get(b.c) === b.kh && b.f.get(a.c) === a.kh);
  const pub = p => ({ c: p.c, n: p.n, lk: p.lk, st: p.st, v: p.v });
  // 本人確認（コードと合言葉）。同じコードで別の合言葉の人がオンラインなら断る
  function start(req, res, max) {
    const ip = ipOf(req);
    if (over('ip:' + ip, 600, 60000)) { res.status(429).json({ e: 'many' }); return null; }
    const b = body(req); if (!b) { res.status(400).json({ e: 'bad' }); return null; }
    const c = String(b.c || ''), t = String(b.t || '');
    if (!RE_CODE.test(c) || !RE_TOK.test(t)) { res.status(400).json({ e: 'bad' }); return null; }
    if (over('c:' + c, max, 60000)) { res.status(429).json({ e: 'many' }); return null; }
    const kh = hashOf(t), p = ON.get(c);
    if (p && live(p) && p.kh !== kh) { res.status(409).json({ e: 'dup' }); return null; }
    return { b, c, kh, ip, p: p && p.kh === kh ? p : null };
  }
  // 同期（10秒ごと）：オンラインを保つ。フレンドのオンライン状態・届いた申請・招待・承認された申請を返す
  r.post('/sync', (req, res) => {
    const a = start(req, res, 40); if (!a) return;
    const b = a.b; let p = a.p;
    if (!p) {
      if (ON.size >= MAX_ON) sweep();
      if (ON.size >= MAX_ON) { res.status(503).json({ e: 'full' }); return; }
      p = { c: a.c, kh: a.kh, rq: [], iv: [], f: new Map(), b: new Set() }; ON.set(a.c, p);
    }
    p.seen = now(); p.n = cleanName(b.n) || 'プレイヤー'; p.lk = cleanLook(b.lk); p.st = ST.has(b.st) ? b.st : 'title'; p.v = String(b.v || '').slice(0, 24);
    p.f = new Map();
    for (const e of Array.isArray(b.f) ? b.f.slice(0, MAX_F) : []) if (Array.isArray(e) && RE_CODE.test(String(e[0])) && RE_TOK.test(String(e[1])) && String(e[0]) !== p.c) p.f.set(String(e[0]), String(e[1]));
    p.b = new Set((Array.isArray(b.b) ? b.b.slice(0, 100) : []).map(String).filter(x => RE_CODE.test(x)));
    const t = now(), on = [], acc = [];
    for (const [c] of p.f) { const q = ON.get(c); if (mutual(p, q) && q.st !== 'hide') on.push(pub(q)); }
    for (const c of (Array.isArray(b.o) ? b.o.slice(0, 20) : []).map(String)) {   // 申請した相手が、こちらを一覧に入れた（＝承認した）
      const q = ON.get(c); if (q && q !== p && live(q) && q.f.get(p.c) === p.kh && !p.f.has(c)) acc.push(Object.assign(pub(q), { k: q.kh }));
    }
    p.rq = p.rq.filter(x => t - x.at < REQ_TTL && !p.b.has(x.c) && !p.f.has(x.c));
    p.iv = p.iv.filter(x => x.exp > t);
    const iv = p.iv.splice(0).map(x => ({ id: x.id, c: x.c, n: x.n, room: x.room, md: x.md, v: x.v, ik: x.ik, ttl: x.exp - t }));   // 招待は1回だけ渡す
    res.json({ ok: 1, on, acc, rq: p.rq.map(x => ({ c: x.c, n: x.n, lk: x.lk, k: x.k })), iv, wait: 10000 });
  });
  // フレンド申請：相手がオンラインの時だけ届く。コードが違う時もオフラインの時も、同じ答え（404）
  r.post('/req', (req, res) => {
    const a = start(req, res, 20); if (!a) return;
    if (!live(a.p)) { res.status(403).json({ e: 'off' }); return; }
    const to = String(a.b.to || '');
    if (!RE_CODE.test(to) || to === a.c) { res.status(400).json({ e: 'bad' }); return; }
    const mk = 'miss:' + a.ip + ':' + a.c, m = hits.get(mk);
    if (m && now() - m.t < 60000 && m.n >= 5) { res.status(429).json({ e: 'many' }); return; }   // まちがいは1分に5回まで（総当たり対策）
    const q = ON.get(to);
    if (!q || !live(q) || q.st === 'hide' || q.b.has(a.c)) { over(mk, 5, 60000); res.status(404).json({ e: 'nf' }); return; }
    if (q.f.get(a.c) === a.p.kh) { res.json({ ok: 1, already: 1 }); return; }   // 相手はもう、こちらを一覧に入れている
    q.rq = q.rq.filter(x => x.c !== a.c); if (q.rq.length >= MAX_RQ) q.rq.shift();
    q.rq.push({ c: a.c, n: a.p.n, lk: a.p.lk, k: a.p.kh, at: now() });
    res.json({ ok: 1 });
  });
  // 申請への答え（承認・拒否）。承認した時は、申請した人の確認用ハッシュを返す
  r.post('/ans', (req, res) => {
    const a = start(req, res, 30); if (!a) return;
    if (!live(a.p)) { res.status(403).json({ e: 'off' }); return; }
    const from = String(a.b.from || ''), i = a.p.rq.findIndex(x => x.c === from);
    if (i < 0) { res.status(404).json({ e: 'nf' }); return; }
    const x = a.p.rq.splice(i, 1)[0];
    if (!a.b.yes) { res.json({ ok: 1 }); return; }
    res.json({ ok: 1, k: x.k, n: x.n, lk: x.lk });
  });
  // 招待（待機ルームのホストから、オンラインのフレンドへ）。お互いがフレンドの時だけ届く
  r.post('/inv', (req, res) => {
    const a = start(req, res, 30); if (!a) return;
    if (!live(a.p)) { res.status(403).json({ e: 'off' }); return; }
    const room = String(a.b.room || ''), ik = String(a.b.ik || '');
    if (!/^\d{4}$/.test(room) || !/^[0-9a-z]{8,24}$/.test(ik)) { res.status(400).json({ e: 'bad' }); return; }
    const md = a.b.md === 'solo' ? 'solo' : 'share'; let sent = 0;
    for (const to of (Array.isArray(a.b.to) ? a.b.to.slice(0, 10) : []).map(String)) {
      const q = ON.get(to); if (!mutual(a.p, q) || q.st === 'hide') continue;
      q.iv = q.iv.filter(x => x.c !== a.c); if (q.iv.length >= MAX_IV) q.iv.shift();
      q.iv.push({ id: crypto.randomBytes(6).toString('hex'), c: a.c, n: a.p.n, room, md, v: a.p.v, ik, exp: now() + INV_TTL }); sent++;
    }
    res.json({ ok: 1, sent });
  });
  r._debug = { ON };   // テスト用
  return r;
};
