'use strict';
const http = require('./cf/http');
const crypto = require('crypto');
const { WebSocketServer } = require('./cf/ws');
const L = require('./lib/ludo');
const { verifyInitData } = require('./lib/telegram');
const SK = require('./lib/skins');

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const DEV = process.env.DEV === '1';
const BOT_USERNAME = (process.env.BOT_USERNAME || '').replace(/^@/, '');
const MINI_APP_SHORT = (process.env.MINI_APP_SHORT || '').replace(/^\/+|\/+$/g, '');
const MINI_APP_URL = (process.env.MINI_APP_URL || '').replace(/\/+$/, '');
const WEBHOOK_URL = process.env.WEBHOOK_URL || (MINI_APP_URL + '/telegram-webhook');
const WEBHOOK_SECRET = crypto.createHash('sha256').update('ludo:' + BOT_TOKEN).digest('hex').slice(0, 48);

const MAX_PLAYERS = 4;
const SEARCH_MS = 20000;   // кездейсоқ ойынға ойыншы жинау уақыты
const TURN_MS = 25000;     // бір әрекетке берілетін уақыт
const AUTO_MS = 1200;      // автоматты ойыншының кідірісі
const ROOM_TTL = 30 * 60 * 1000;
const PINVITE_TTL = 30 * 1000;        // шақыру қанша секунд тұрады
const PDECLINE_LIMIT = 2;             // осынша рет қабылдамаса...
const PDECLINE_COOL = 2 * 60 * 1000;  // ...2 минут қайта шақыра алмайды
const PDECLINE_RESET = 10 * 60 * 1000;
const PLAYERS_LIMIT = 100;
const WATCH_LIMIT = 100;

const users = new Map();      // id -> { id, name, avatar, ws, game, watch }
const profiles = new Map();   // id -> { id, name, avatar, seen, dnd }  (бот ойыншыларының бәрі, офлайн да)
const pinvites = new Map();   // 'from>to' -> { from, to, timer }
const pdecl = new Map();      // 'from>to' -> { count, until, last }
const games = new Map();
const rooms = new Map();      // code -> { code, host, members:[id], at }
const userRoom = new Map();   // userId -> code
let queue = [];
let qTimer = null;
let qEnd = 0;
let gameSeq = 0;

// Кубик: криптографиялық кездейсоқ сан (Math.random орнына, әділдік үшін)
function rand6() {
  const b = new Uint32Array(1);
  for (;;) { globalThis.crypto.getRandomValues(b); if (b[0] < 4294967292) return 1 + (b[0] % 6); }   // 2^32 дейін біркелкі бөлу
}

// 0..n-1 аралығындағы біркелкі кездейсоқ бүтін сан (crypto, ауытқусыз)
function randInt(n) {
  const b = new Uint32Array(1), lim = 4294967296 - (4294967296 % n);
  for (;;) { globalThis.crypto.getRandomValues(b); if (b[0] < lim) return b[0] % n; }
}

const VIP_REFS = 5;                                  // VIP алу үшін шақырылатын дос саны
const VIP_DAYS = 7;                                  // VIP неше күнге беріледі
const VIP_MS = VIP_DAYS * 24 * 60 * 60 * 1000;
const isVip = p => Boolean(p && p.vipUntil && p.vipUntil > Date.now());

/* LudoKing Private: ақылы қызмет (Telegram Stars). Private иесінің ойын чатындағы хабарларын тек сол ойынның ойыншылары көреді. */
const PRIV_PRICE = 50;                               // бағасы: Stars
const PRIV_DAYS = 30;                                // неше күнге беріледі
const PRIV_MS = PRIV_DAYS * 24 * 60 * 60 * 1000;
const isPriv = p => Boolean(p && p.privUntil && p.privUntil > Date.now());

const isOnline = u => Boolean(u && u.ws && u.ws.readyState === 1);
const pub = u => { const p = profiles.get(u.id); return { id: u.id, name: u.name, avatar: u.avatar || null, vip: isVip(p) }; };
const inGame = u => Boolean(u && u.game && games.has(u.game));

/* ================= Сақтау: Upstash Redis (қосылмаса — Durable Object) =================
   Variables: UPSTASH_REDIS_REST_URL және UPSTASH_REDIS_REST_TOKEN.
   Кілт 'p:123' -> Redis hash 'ludo:p', өріс '123'. Ескі Durable Object деректері бірінші іске қосуда автоматты көшіріледі. */

const CF = globalThis.__CF || {};
const UP_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const UP = Boolean(UP_URL && UP_TOKEN);
console.log('сақтау:', UP ? 'Upstash Redis' : 'Durable Object');

async function upCmd(cmds) {                      // cmds: [['HSET', ...], ...] — бір pipeline сұранысы
  const r = await fetch(UP_URL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + UP_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(cmds)
  });
  if (!r.ok) throw new Error('upstash HTTP ' + r.status);
  const out = await r.json();
  const bad = Array.isArray(out) && out.find(x => x && x.error);
  if (bad) throw new Error('upstash: ' + bad.error);
  return out;
}
const upSplit = key => { const i = key.indexOf(':'); return ['ludo:' + key.slice(0, i), key.slice(i + 1)]; };
const upKeyN = new Map();                         // кілт -> қосылғаннан бері Upstash-қа неше рет жазылды (/debug үшін)
let upCmdN = 0;                                   // қосылғаннан бері Upstash-қа жіберілген жазу командаларының саны
const upPend = new Map();                         // кілт -> соңғы мән (қатар жазуды біріктіреміз)
const upLast = new Map();                         // кілт -> Upstash-қа соңғы жазылған JSON (өзгермесе қайта жазбаймыз)
let upTimer = null;
function upSchedule(ms) { if (!upTimer) upTimer = setTimeout(upFlush, ms); }
async function upFlush() {
  upTimer = null;
  if (!upPend.size) return;
  const batch = Array.from(upPend).map(([k, v]) => [k, v, JSON.stringify(v)]).filter(([k, , j]) => upLast.get(k) !== j);
  upPend.clear();
  if (!batch.length) return;
  try {
    for (let i = 0; i < batch.length; i += 200) {
      const chunk = batch.slice(i, i + 200);
      const cmds = chunk.map(([k, , j]) => { const [h, f] = upSplit(k); return ['HSET', h, f, j]; });
      await upCmd(cmds);
      upCmdN += cmds.length;
      chunk.forEach(([k, , j]) => { upLast.set(k, j); upKeyN.set(k, (upKeyN.get(k) || 0) + 1); });
    }
  } catch (e) {
    console.error('upstash сақтау қатесі:', e && e.message);
    batch.forEach(([k, v, j]) => { if (upLast.get(k) !== j && !upPend.has(k)) upPend.set(k, v); });   // қайта көреміз
    upSchedule(5000);
  }
}
async function upList(prefix) {
  const out = await upCmd([['HGETALL', 'ludo:' + prefix.replace(/:$/, '')]]);
  const r = out[0] && out[0].result, m = new Map();
  const put = (f, v) => { try { m.set(prefix + f, JSON.parse(v)); } catch (e) { /* бүлінген жазбаны өткізіп жібереміз */ } };
  if (Array.isArray(r)) for (let i = 0; i + 1 < r.length; i += 2) put(r[i], r[i + 1]);
  else if (r && typeof r === 'object') for (const f of Object.keys(r)) put(f, r[f]);
  return m;
}
function dbPut(key, val) {
  try {
    if (UP) { upPend.set(key, val); upSchedule(5000); }   // 5 секундта бір рет біріктіріп жазамыз (шашка ботындағыдай)
    else if (CF.putNow) Promise.resolve(CF.putNow(key, val)).catch(() => {});
  } catch (e) { /* сақтау қатесі ойынды тоқтатпайды */ }
}
async function dbList(prefix) {
  if (!UP) return CF.listNow ? CF.listNow(prefix) : new Map();
  const m = await upList(prefix);
  if (!m.size && CF.listNow) {                    // Upstash бос: ескі Durable Object деректерін бір рет көшіреміз
    const old = await CF.listNow(prefix);
    if (old && old.size) {
      for (const [k, v] of old) upPend.set(k, v);
      await upFlush();
      console.log('Durable Object -> Upstash көшірілді:', prefix, old.size);
      return old;
    }
  }
  return m;
}

function saveProfile(p) { dbPut('p:' + p.id, p); }
async function loadProfiles() {
  try {
    const m = await dbList('p:');
    for (const [, p] of m) if (p && p.id) profiles.set(String(p.id), p);
  } catch (e) { console.error('profiles load:', e && e.message); }
  await loadCfg();
}
const seenSavedAt = new Map();   // профиль id -> соңғы рет Upstash-қа «seen» жазылған уақыт (жадта ғана)
function touchProfile(u, seenNow) {
  let p = profiles.get(u.id);
  const now = Date.now();
  let changed = !p || p.name !== u.name || (p.avatar || null) !== (u.avatar || null);
  let isNewP = false;
  if (!p) { p = { id: u.id, name: u.name, avatar: u.avatar || null, seen: now, dnd: false, created: now }; profiles.set(u.id, p); isNewP = true; }
  p.name = u.name; p.avatar = u.avatar || null;
  const un = String(u.username || '').toLowerCase();
  if (un && p.username !== un) { p.username = un; changed = true; }
  if (isNewP) notifyNewUser(p, 'app');
  if (seenNow) p.seen = now;
  // «соңғы көрінген» уақытын Upstash-қа әр қосылғанда емес, 3 сағатта бір рет қана жазамыз (команда мен трафикті үнемдейміз)
  const seenDue = seenNow && now - Math.max(seenSavedAt.get(p.id) || 0, p.ss || 0) > 3 * 60 * 60000;   // p.ss: соңғы рет сақталған уақыт (қайта қосылғаннан кейін де есте қалады)
  if (changed || seenDue) { seenSavedAt.set(p.id, now); p.ss = now; playersBaseAt = 0; saveProfile(p); }
  return p;
}

/* ================= Ұпай, VIP, скиндер ================= */

const ownsSkin = (p, id) => Boolean(p && SK.byId[id] && (id === 'classic' || isVip(p) || (p.skins || []).includes(id)));
const skinOf = p => (p && ownsSkin(p, p.skin || 'classic') ? (p.skin || 'classic') : 'classic');

function meInfo(p) {
  return { t: 'me', admin: isAdmin(p.id), vip: isVip(p), left: isVip(p) ? p.vipUntil - Date.now() : 0, refs: (p.refs || []).length, need: VIP_REFS, days: VIP_DAYS, pts: p.pts || 0,
    wins: p.wins || 0, games: p.games || 0, skin: skinOf(p), skins: p.skins || [],
    priv: isPriv(p), privLeft: isPriv(p) ? p.privUntil - Date.now() : 0, privPrice: PRIV_PRICE,
    color: Number.isInteger(p.prefColor) ? p.prefColor : -1, theme: THEME_IDS.includes(p.theme) ? p.theme : 'classic' };
}
function sendMe(id) { const u = users.get(id), p = profiles.get(id); if (u && p) send(u, meInfo(p)); }

function addPoints(uid, pts) {
  const p = profiles.get(uid);
  if (!p || !pts) return;
  p.pts = (p.pts || 0) + pts;
  saveProfile(p);
  sendMe(uid);
}

// Реферал: дос сілтемемен ботқа бірінші рет кіріп «Бастау» басса, шақырушыға +1.
// 5 дос = 7 күн VIP. VIP кезінде де достар есептеледі: тағы 5 дос келсе, мерзім 7 күнге ұзарады (қалған күндер сақталады).
function creditRef(friendId, refId, name, avatar) {
  friendId = String(friendId || ''); refId = String(refId || '');
  if (!/^\d+$/.test(friendId) || !/^\d+$/.test(refId) || refId === friendId) return false;
  const inv = profiles.get(refId);
  if (!inv) return false;
  const now = Date.now();
  let p = profiles.get(friendId);
  if (!p) {   // дос ботқа алғаш рет кірді: профиль жасаймыз
    p = { id: friendId, name: String(name || 'Player').slice(0, 40), avatar: avatar || null, seen: now, dnd: false, created: now };
    profiles.set(friendId, p);
    playersBaseAt = 0;
  }
  if (p.refBy || !p.created || now - p.created > 30 * 60 * 1000) return false;   // тек жаңа қолданушы, тек бір рет
  p.refBy = refId;
  saveProfile(p);
  inv.refs = inv.refs || [];
  if (!inv.refs.includes(friendId)) inv.refs.push(friendId);
  const cnt = inv.refs.length;
  let unlocked = false, resumeDays = 0;
  const wasVip = isVip(inv);
  if (cnt >= VIP_REFS) {
    if (inv.vipPaused > 0) {   // дос кеткендіктен VIP тоқтатылған болса: сақталған күндерден жалғасады
      resumeDays = Math.max(1, Math.ceil(inv.vipPaused / VIP_DAY_MS));
      inv.vipUntil = Math.max(now, inv.vipUntil || 0) + inv.vipPaused;
      inv.vipPaused = 0;
    } else inv.vipUntil = Math.max(now, inv.vipUntil || 0) + VIP_MS;
    inv.vipRefs = inv.refs.slice(0, VIP_REFS);   // осы VIP-ті ашқан достар: біреуі кетсе, VIP тоқтатылады
    inv.refs = [];
    unlocked = true;
  }
  saveProfile(inv);
  sendMe(refId);
  if (unlocked) send(users.get(refId), { t: 'vip_unlocked', ext: wasVip });
  notifyRef(inv, p.name, cnt, unlocked, wasVip, resumeDays);
  return true;
}

// Дос қосылғанда шақырушыға жеке чатқа хабарлама: «дос кірді, VIP үшін 1 / 7»
function notifyRef(inv, friendName, cnt, unlocked, ext, resumeDays) {
  if (!BOT_TOKEN || DEV) return;
  try {
    const lg = langOf(inv);
    const name = String(friendName || '—').slice(0, 40);
    const text = resumeDays ? L10.refResume[lg](name, cnt, resumeDays)
      : unlocked ? L10.refVip[lg](name, cnt, VIP_DAYS, ext) : L10.refJoin[lg](name, cnt, VIP_REFS);
    tgApi('sendMessage', { chat_id: inv.id, text }).catch(() => {});
  } catch (e) { /* хабарлама жіберілмесе де, санақ сақталады */ }
}
function onRef(u, refId) { creditRef(u.id, refId, u.name, u.avatar); }

// Шақырылған дос ботты тастап кетсе (бұғаттаса): шақырушыға жеке хабарлама.
// Егер сол дос VIP ашқан 5 доспен болса — VIP тоқтатылады, қалған күндер сақталады; 5-ке толғанда сол күндерден жалғасады.
const VIP_DAY_MS = 24 * 60 * 60 * 1000;
function onFriendLeft(mc) {
  const st = mc && mc.new_chat_member && mc.new_chat_member.status;
  if (st !== 'kicked' && st !== 'left') return;
  const fid = String(mc.chat.id);
  const f = profiles.get(fid);
  if (!f || !f.refBy || f.refLeft) return;
  const inv = profiles.get(String(f.refBy));
  if (!inv) return;
  f.refLeft = true; saveProfile(f);   // бір дос үшін бір рет қана
  const inRefs = (inv.refs || []).includes(fid);
  const inVip = (inv.vipRefs || []).includes(fid);
  if (!inRefs && !inVip) return;
  if (inRefs) inv.refs = inv.refs.filter(x => x !== fid);
  let pausedDays = 0;
  if (inVip) {
    const pool = [...new Set([...(inv.vipRefs || []).filter(x => x !== fid), ...(inv.refs || [])])];
    if (isVip(inv)) {
      if (pool.length >= VIP_REFS) { inv.vipRefs = pool.slice(0, VIP_REFS); inv.refs = pool.slice(VIP_REFS); }   // басқа 5 дос бар: VIP сақталады
      else {
        const left = inv.vipUntil - Date.now();
        inv.vipPaused = (inv.vipPaused || 0) + left;
        inv.vipUntil = 0; inv.vipRefs = []; inv.refs = pool;
        pausedDays = Math.max(1, Math.ceil(inv.vipPaused / VIP_DAY_MS));
      }
    } else inv.vipRefs = inv.vipRefs.filter(x => x !== fid);   // VIP әлдеқашан бітті: ештеңе өзгермейді
  }
  saveProfile(inv);
  sendMe(inv.id);
  if (!pausedDays && !inRefs) return;
  if (!BOT_TOKEN || DEV) return;
  try {
    const lg = langOf(inv), name = String(f.name || '—').slice(0, 40), n = (inv.refs || []).length;
    const text = pausedDays ? L10.refPause[lg](name, n, VIP_REFS, pausedDays) : L10.refLeft[lg](name, n, VIP_REFS);
    tgApi('sendMessage', { chat_id: inv.id, text }).catch(() => {});
  } catch (e) { /* хабарлама кетпесе де есеп сақталады */ }
}

function grantSkin(uid, id, charge) {
  const p = profiles.get(uid);
  if (!p || !SK.byId[id]) return false;
  if (charge) {
    p.charges = p.charges || [];
    if (p.charges.includes(charge)) return true;      // қайталанған төлем хабарламасы
    p.charges.push(charge); if (p.charges.length > 30) p.charges.shift();
  }
  p.skins = p.skins || [];
  if (!p.skins.includes(id)) p.skins.push(id);
  p.skin = id;
  saveProfile(p);
  sendMe(uid);
  return true;
}

function grantPriv(uid, charge) {
  const p = profiles.get(uid);
  if (!p) return false;
  if (charge) {
    p.charges = p.charges || [];
    if (p.charges.includes(charge)) return true;      // қайталанған төлем хабарламасы
    p.charges.push(charge); if (p.charges.length > 30) p.charges.shift();
  }
  p.privUntil = Math.max(Date.now(), p.privUntil || 0) + PRIV_MS;   // белсенді болса, мерзім ұзарады
  saveProfile(p);
  sendMe(uid);
  return true;
}

async function privBuy(u) {
  const p = profiles.get(u.id);
  if (!p) return;
  if (DEV) { grantPriv(u.id, null); return; }         // сынақ режимінде төлемсіз
  if (!BOT_TOKEN) return send(u, { t: 'error', code: 'pay_unavail' });
  const r = await tgApi('createInvoiceLink', {
    title: 'LudoKing Private', description: 'LudoKing Private: ' + PRIV_DAYS + ' days',
    payload: 'priv:' + u.id, provider_token: '', currency: 'XTR', prices: [{ label: 'Private', amount: PRIV_PRICE }]
  });
  if (r && r.ok) send(u, { t: 'invoice', url: r.result, priv: true });
  else send(u, { t: 'error', code: 'pay_unavail' });
}

async function shopBuy(u, id) {
  if (String(id) === 'private') return privBuy(u);
  const sk = SK.byId[String(id)];
  const p = profiles.get(u.id);
  if (!sk || !sk.price || !p) return;
  if (ownsSkin(p, sk.id)) return send(u, { t: 'error', code: 'owned' });
  if (DEV) { grantSkin(u.id, sk.id, null); return; }  // сынақ режимінде төлемсіз
  if (!BOT_TOKEN) return send(u, { t: 'error', code: 'pay_unavail' });
  const r = await tgApi('createInvoiceLink', {
    title: 'Ludo: ' + sk.id, description: 'Ludo dice & token skin: ' + sk.id,
    payload: 'skin:' + sk.id + ':' + u.id, provider_token: '', currency: 'XTR', prices: [{ label: sk.id, amount: sk.price }]
  });
  if (r && r.ok) send(u, { t: 'invoice', url: r.result, skin: sk.id });
  else send(u, { t: 'error', code: 'pay_unavail' });
}

function send(u, msg) {
  if (!isOnline(u)) return;
  try { u.ws.send(JSON.stringify(msg)); } catch (e) { /* байланыс үзілсе, ештеңе істемейміз */ }
}

const safe = fn => (...a) => { try { fn(...a); } catch (e) { console.error('error:', e && e.stack || e); } };

/* ================= Кездейсоқ ойын: кезек ================= */

function cleanQueue() {
  queue = queue.filter(id => { const u = users.get(id); return isOnline(u) && !inGame(u); });
}

function broadcastQueue() {
  cleanQueue();
  const players = queue.map(id => pub(users.get(id)));
  const ms = Math.max(0, qEnd - Date.now());
  queue.forEach(id => send(users.get(id), { t: 'searching', count: players.length, max: MAX_PLAYERS, ms, players }));
}

function armQueue() {
  clearTimeout(qTimer);
  qEnd = Date.now() + SEARCH_MS;
  qTimer = setTimeout(safe(flushQueue), SEARCH_MS);
}

function flushQueue() {
  clearTimeout(qTimer);
  qTimer = null;
  cleanQueue();
  if (queue.length >= 2) {
    const take = queue.splice(0, MAX_PLAYERS);
    startGame(take.map(id => users.get(id)), true);   // ұпай тек кездейсоқ ойында
    if (queue.length) { armQueue(); broadcastQueue(); }
  } else {
    // 20 секундта қарсылас табылмады: іздеуді тоқтатып, бас мәзірге қайтарамыз
    const lone = queue.splice(0).map(id => users.get(id));
    lone.forEach(u => { if (isOnline(u)) { send(u, { t: 'error', code: 'no_players' }); send(u, { t: 'idle' }); } });
  }
}

function joinQueue(u) {
  if (inGame(u)) return sendGame(u);
  leaveRoom(u, true);
  if (!queue.includes(u.id)) queue.push(u.id);
  cleanQueue();
  if (queue.length >= MAX_PLAYERS) return flushQueue();   // 4 адам жиналса, бірден бастаймыз
  if (queue.length === 1 || !qTimer) armQueue();
  broadcastQueue();
}

function leaveQueue(u, silent) {
  if (!queue.includes(u.id)) return;
  queue = queue.filter(id => id !== u.id);
  if (!queue.length) { clearTimeout(qTimer); qTimer = null; } else broadcastQueue();
  if (!silent) send(u, { t: 'idle' });
}

/* ================= Доспен ойын: бөлме ================= */

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function roomMsg(r) {
  return { t: 'room', code: r.code, host: r.host, max: MAX_PLAYERS, members: r.members.map(id => pub(users.get(id))) };
}

function broadcastRoom(r) {
  const msg = roomMsg(r);
  r.members.forEach(id => send(users.get(id), msg));
}

function createRoom(u) {
  if (inGame(u)) return sendGame(u);
  leaveQueue(u, true);
  leaveRoom(u, true);
  const r = { code: newCode(), host: u.id, members: [u.id], at: Date.now() };
  rooms.set(r.code, r);
  userRoom.set(u.id, r.code);
  broadcastRoom(r);
}

function joinRoom(u, code) {
  if (inGame(u)) return sendGame(u);
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const r = rooms.get(code);
  if (!r) return send(u, { t: 'error', code: 'room_gone' });
  if (r.members.includes(u.id)) return broadcastRoom(r);
  if (r.members.length >= MAX_PLAYERS) return send(u, { t: 'error', code: 'room_full' });
  leaveQueue(u, true);
  leaveRoom(u, true);
  r.members.push(u.id);
  r.at = Date.now();
  userRoom.set(u.id, code);
  broadcastRoom(r);
}

function leaveRoom(u, silent) {
  const code = userRoom.get(u.id);
  if (!code) return;
  userRoom.delete(u.id);
  const r = rooms.get(code);
  if (!r) return;
  r.members = r.members.filter(id => id !== u.id);
  if (!r.members.length) rooms.delete(code);
  else {
    if (r.host === u.id) r.host = r.members[0];   // жаратушы шықса, хост келесі адамға ауысады
    broadcastRoom(r);
  }
  if (!silent) send(u, { t: 'idle' });
}

function startRoom(u) {
  const r = rooms.get(userRoom.get(u.id));
  if (!r || r.host !== u.id) return;
  const list = r.members.map(id => users.get(id)).filter(isOnline);
  if (list.length < 2) return;
  rooms.delete(r.code);
  r.members.forEach(id => userRoom.delete(id));
  startGame(list);
}

/* ================= Ойын ================= */

const cur = g => g.seats[g.turnIdx];
// Команда режимінде шығып кеткен (немесе жаны таусылған) ойыншының орнына оның серігі жүреді: екі түстің де кезегін сол ойнайды
const teamMate = (g, seat) => g.seats.find(s => s !== seat && s.team === seat.team);
function actorOf(g, seat) {
  seat = seat || cur(g);
  if (!seat) return null;
  if (g.mode === 'team' && seat.left) { const m = teamMate(g, seat); return m && !m.left ? m : null; }
  return seat.left ? null : seat;
}
const seatOf = (g, id) => g.seats.find(s => s.uid === id);

function snapshot(g, spectator) {
  return {
    t: 'game',
    spectator: Boolean(spectator),
    viewers: g.watchers.size,
    id: g.id,
    seats: g.seats.map(s => ({ color: s.color, id: s.uid, name: s.name, avatar: s.avatar, auto: s.auto, left: s.left, lives: s.lives == null ? 3 : s.lives, dice: s.shown, place: s.place, pts: s.pts, skin: s.skin, vip: s.vip, team: s.team == null ? null : s.team })),
    ranked: g.ranked, mode: g.mode || 'std', winTeam: g.winTeam == null ? null : g.winTeam,
    tokens: g.tokens,
    turn: cur(g).color,
    moveColor: ctrlColor(g, cur(g)),
    actor: (actorOf(g, cur(g)) || {}).uid || null,   // кімнің жүруге құқығы бар (команда: шыққан серіктің орнына)   // команда: серігінің тастарымен жүрсе, сол түс
    phase: g.phase,
    dice: g.dice,
    rollSeq: g.rollSeq,
    rollColor: g.rollColor,
    moveSeq: g.moveSeq,
    legal: g.phase === 'move' ? g.legal : [],
    ms: Math.max(0, g.deadline - Date.now()),
    winner: g.winner,
    reason: g.reason || null,
    last: g.last || null
  };
}

function sendGame(u) {
  const g = games.get(u.game);
  if (g) send(u, snapshot(g));
}

function broadcastGame(g) {
  saveGames();
  const msg = snapshot(g);
  g.seats.forEach(s => { if (!s.left) { const u = users.get(s.uid); if (u && u.game === g.id) send(u, msg); } });
  if (g.watchers.size) {
    const wm = snapshot(g, true);
    for (const id of g.watchers) { const u = users.get(id); if (u && u.watch === g.id) send(u, wm); }
  }
}

function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = randInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* ================= Ойындарды сақтау / қалпына келтіру =================
   Сервер (Durable Object) қайта қосылса, жадтағы ойындар жоғалмайды: күй Durable Object сақтауына
   жазылады да, іске қосылғанда қайта жүктеледі. Ойыншылар қайта қосылғанда ойынға өздігінен оралады. */
const GAMES_SAVE_MS = 3000;
let gmTimer = null;
const serGame = g => { const o = {}; for (const k of Object.keys(g)) { if (k === 'timer' || k === 'timerFn' || k === 'watchers') continue; o[k] = g[k]; } return o; };
function saveGames() {
  if (gmTimer) return;
  gmTimer = setTimeout(() => {
    gmTimer = null;
    try {
      if (!CF.putNow) return;
      Promise.resolve(CF.putNow('games:all', Array.from(games.values()).map(serGame))).catch(e => console.error('games save:', e && e.message));
    } catch (e) { console.error('games save:', e && e.message); }
  }, GAMES_SAVE_MS);
}
function resumeGame(g) {
  const seat = cur(g);
  if (!seat) return destroyGame(g);
  if (g.phase === 'wait') {              // кубик лақтырылған, автоматты әрекет күтіліп тұрған
    if (g.legal && g.legal.length === 1) { const only = g.legal[0]; setTimer(g, 1300, () => moveToken(g, only)); }
    else setTimer(g, 1700, () => nextTurn(g));
  } else {
    setTimer(g, seat.auto ? AUTO_MS : TURN_MS, () => onTimeout(g));   // ойыншыға толық жаңа уақыт беріледі
  }
}
async function restoreGames() {
  try {
    if (!CF.listNow) return;
    const m = await CF.listNow('games:');
    const list = m && m.get && m.get('games:all');
    if (!Array.isArray(list)) return;
    const now = Date.now();
    let n = 0;
    for (const o of list) {
      if (!o || !o.id || !Array.isArray(o.seats) || !o.seats.length || games.has(o.id)) continue;
      const g = Object.assign({}, o, { timer: null, timerFn: null, watchers: new Set(), emptySince: now });
      if (!Array.isArray(g.chat)) g.chat = [];
      games.set(g.id, g);
      const num = Number(String(g.id).slice(1));
      if (num > gameSeq) gameSeq = num;
      if (g.winner === null) resumeGame(g);
      n++;
    }
    console.log('ойындар қалпына келтірілді:', n);
  } catch (e) { console.error('games restore:', e && e.message); }
}
function findGameOf(id) {
  for (const g of games.values()) {
    if (g.winner !== null) continue;
    const s = seatOf(g, id);
    if (s && !s.left) return g;
  }
  return null;
}

const THEME_IDS = ['classic', 'dark', 'wood', 'marble', 'neon'];
const prefColorOf = p => (p && isVip(p) && Number.isInteger(p.prefColor) && p.prefColor >= 0 && p.prefColor <= 3) ? p.prefColor : null;

function startGame(list, ranked, opts) {
  opts = opts || {};
  const joined = list.filter(Boolean).slice(0, MAX_PLAYERS);   // қосылу ретімен
  if (joined.length < 2) return null;
  const n = joined.length;
  const baseColors = L.COLORS_FOR[n];
  // VIP ұнайтын түсін қосылу ретімен алады (бос болса). 2 ойыншыда қарама-қарсы жұп (қызыл+сары немесе жасыл+көк),
  // 3 ойыншыда кез келген 3 түс болуы мүмкін, сондықтан түстер жиынын таңдаулы түстерге қарай таңдаймыз.
  // Қалғандарға қалған түстер кездейсоқ беріледі. Жүріс реті түстердің сағат бағытымен сақталады.
  const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));
  const candidates = [baseColors];
  const addCand = c => { if (!candidates.some(x => sameSet(x, c))) candidates.push(c); };
  if (n === 2) { addCand([0, 2]); addCand([1, 3]); }
  else if (n === 3) { [[0, 1, 2], [0, 1, 3], [0, 2, 3], [1, 2, 3]].forEach(addCand); }
  const prefs = joined.map(u => prefColorOf(profiles.get(u.id)));
  const assign = set => {   // қосылу ретімен: ертерек қосылған ойыншының таңдауы маңыздырақ
    const free = new Set(set), pick = new Map(); let score = 0;
    joined.forEach((u, i) => { const pc = prefs[i]; if (pc !== null && free.has(pc)) { pick.set(u.id, pc); free.delete(pc); score += Math.pow(2, joined.length - i); } });
    return { set, pick, score };
  };
  let best = null;
  for (const c of candidates) { const r = assign(c); if (!best || r.score > best.score) best = r; }   // тең болса, әдепкі жиын қалады
  let colors = best.set.slice().sort((a, b) => a - b);   // сағат бағыты: қызыл → жасыл → сары → көк
  const pick = best.pick;
  const rest = colors.filter(c => ![...pick.values()].includes(c));
  list = shuffle(joined.slice());
  let ri = 0;
  let ordered = list.map(u => ({ u, color: pick.has(u.id) ? pick.get(u.id) : rest[ri++] })).sort((x, y) => x.color - y.color);
  if (opts.mode === 'team') {   // команда: 2+2, серіктестер қарама-қарсы отырады (A: 0+2, B: 1+3)
    const tm = opts.teams || {};
    const A = shuffle(joined.filter(u => tm[u.id] === 0)), B = shuffle(joined.filter(u => tm[u.id] === 1));
    if (joined.length !== 4 || A.length !== 2 || B.length !== 2) return null;
    colors = [0, 1, 2, 3];
    ordered = [{ u: A[0], color: 0 }, { u: B[0], color: 1 }, { u: A[1], color: 2 }, { u: B[1], color: 3 }];
    list = joined.slice();
  }
  const g = {
    id: 'g' + (++gameSeq),
    seats: ordered.map(({ u, color }) => { const p = profiles.get(u.id); return { uid: u.id, name: u.name, avatar: u.avatar || null, color, auto: false, miss: 0, lives: 3, left: false, shown: rand6(), place: null, pts: 0, vip: isVip(p), skin: skinOf(p), team: opts.mode === 'team' ? L.teamOf(color) : null }; }),
    ranked: Boolean(ranked), places: [], mode: opts.mode || 'std', winTeam: null,
    tokens: opts.mode === 'random' ? L.randomTokens(colors) : L.newTokens(colors),
    turnIdx: randInt(ordered.length), phase: 'roll', dice: null, legal: [], rollSeq: 0, rollColor: null, moveSeq: 0, chat: [], sixes: 0,
    deadline: 0, timer: null, watchers: new Set(), winner: null, reason: null, last: null, at: Date.now(), emptySince: 0
  };
  games.set(g.id, g);
  list.forEach(u => { u.game = g.id; leaveQueue(u, true); leaveRoom(u, true); });
  beginTurn(g);
  return g;
}

function setTimer(g, ms, fn) {
  clearTimeout(g.timer);
  g.deadline = Date.now() + ms;
  g.timerFn = fn;
  g.timer = setTimeout(safe(() => { g.timerFn = null; fn(); }), ms);
}

// Қорғаныс: егер setTimeout өшіп қалса (мысалы Durable Object қайта іске қосылса),
// мерзімі өткен әрекетті қолмен орындаймыз. Хабарлама келгенде және 20 сек сайын тексеріледі.
function checkOverdue(g) {
  if (!g || g.winner !== null || !g.timerFn || !g.deadline) return;
  if (Date.now() < g.deadline + 1500) return;
  const fn = g.timerFn;
  g.timerFn = null;
  clearTimeout(g.timer);
  safe(fn)();
}

function beginTurn(g) {
  g.phase = 'roll';
  g.dice = null;
  g.legal = [];
  const seat = cur(g), ac = actorOf(g, seat) || seat;
  setTimer(g, ac.auto ? AUTO_MS : TURN_MS, () => onTimeout(g));
  broadcastGame(g);
}

function onTimeout(g) {
  if (g.winner !== null) return;
  const seat = actorOf(g, cur(g)) || cur(g);   // команда: шығып кеткеннің кезегінде жанды серігі жоғалтады
  // 25 секундта жүрмесе: 1 жан кетеді, кезек келесі адамға өтеді
  if (seat.lives == null) seat.lives = 3;
  seat.lives--;
  if (seat.lives <= 0) return eliminate(g, seat);
  nextTurn(g);
}

// жаны таусылған ойыншы ойыннан шығарылады, қалғандар жалғастырады
function eliminate(g, seat) {
  seat.left = true;
  seat.auto = true;
  seat.lives = 0;
  const u = users.get(seat.uid);
  if (u && u.game === g.id) { u.game = null; send(u, { t: 'kicked' }); send(u, { t: 'idle' }); }
  if (checkEnd(g)) return;
  if (cur(g) === seat) nextTurn(g); else broadcastGame(g);
}

/* ---- Орындар: бірінші болып финишке жеткен 1-орын, ойын қалғандарға жалғаса береді ---- */
const activeSeats = g => g.seats.filter(s => !s.left && s.place == null);

function assignPlace(g, seat) {
  const place = g.places.length + 1;
  g.places.push(seat.color);
  seat.place = place;
  seat.pts = 0;   // ұпай берілмейді (кездейсоқ ойында да)
}

// Белсенді ойыншы 1-ге түссе, ол соңғы орынды алады да ойын аяқталады
// Команда режимі: бір команданың кемінде бір мүшесі (тасы финишке жетпей) шығып кетсе, команда жеңіледі
function teamProg(g, tm) { return [tm, tm + 2].reduce((a, c) => a + g.tokens[c].reduce((x, v) => x + (v < 0 ? 0 : v), 0), 0); }
function finishTeam(g, tm, reason) {
  if (g.winner !== null) return;
  g.winTeam = tm;
  g.places = [];
  g.seats.forEach(s => { s.pts = 0; s.place = s.team === tm ? 1 : 2; if (s.place === 1) g.places.push(s.color); });
  finish(g, g.places[0], reason);
}
function checkEndTeam(g) {
  if (g.seats.every(s => s.left)) { destroyGame(g); return true; }
  // команда режимі: командалардың бірінен бір ойыншы шығып кетсе (немесе жаны таусылып шығарылса), ойын бірден аяқталады:
  // шыққан ойыншының командасы жеңіледі, қарсы команда жеңеді
  const lost = tm => g.seats.some(s => s.team === tm && s.left);
  const l0 = lost(0), l1 = lost(1);
  if (!l0 && !l1) return false;
  finishTeam(g, l0 ? 1 : 0, 'forfeit');
  return true;
}

function checkEnd(g) {
  if (g.winner !== null) return true;
  if (g.mode === 'team') return checkEndTeam(g);
  const a = activeSeats(g);
  if (a.length > 1) return false;
  if (a.length === 1) assignPlace(g, a[0]);
  if (!g.places.length) { destroyGame(g); return true; }
  finish(g, g.places[0], 'win');
  return true;
}

// Барлық тасы үйде тұрған ойыншыға ұзақ уақыт алты түспесе, PITY_ROLLS-ші лақтыруда алты кепілделеді
const PITY_ROLLS = Number(process.env.PITY_ROLLS) || 5;   // 4 тасы да үйде болса, ең көбі осынша лақтыруда алты кепілделеді
// Кепіл тек 4 тасы да үйде тұрғанда жұмыс істейді. Бір тас шыққаннан кейін алты түсу мүмкіндігі қалыпты (таза кездейсоқ).
function stuckAtHome(g, color) {
  const a = g.tokens && g.tokens[color];
  return Array.isArray(a) && a.length === 4 && a.every(x => x === -1);
}

// Команда режимі: өз 4 тасы финишке жеткен ойыншы серігінің тастарымен жүре береді
const ctrlColor = (g, seat) => (g.mode === 'team' && L.won(g.tokens, seat.color)) ? L.partnerOf(seat.color) : seat.color;

function roll(g) {
  const seat = cur(g), cc = ctrlColor(g, seat);
  let d = rand6();
  if (stuckAtHome(g, cc)) {
    if (d === 6) seat.noSix = 0;
    else if ((seat.noSix || 0) + 1 >= PITY_ROLLS) { d = 6; seat.noSix = 0; }
    else seat.noSix = (seat.noSix || 0) + 1;
  } else seat.noSix = 0;
  g.dice = d;
  seat.shown = d;                        // кубикте соңғы түскен сан тұра береді
  g.rollColor = seat.color;
  g.rollSeq++;
  g.sixes = d === 6 ? g.sixes + 1 : 0;
  g.legal = g.sixes >= 3 ? [] : L.legal(g.tokens, cc, d);
  if (!g.legal.length) {                 // жүріс жоқ (немесе қатарынан үш алты): кезек ауысады
    g.phase = 'wait';
    setTimer(g, 1700, () => nextTurn(g));
  } else if (g.legal.length === 1) {     // жалғыз мүмкіндік: өзі жүреді
    g.phase = 'wait';
    const only = g.legal[0];
    setTimer(g, 1300, () => moveToken(g, only));
  } else {
    g.phase = 'move';
    setTimer(g, (actorOf(g, seat) || seat).auto ? AUTO_MS : TURN_MS, () => onTimeout(g));
  }
  broadcastGame(g);
}

function moveToken(g, i) {
  if (g.winner !== null) return;
  const seat = cur(g), cc = ctrlColor(g, seat);
  const d = g.dice;
  if (!Number.isInteger(i) || !L.legal(g.tokens, cc, d).includes(i)) return;
  const r = L.move(g.tokens, cc, i, d, g.mode === 'team');
  g.last = { color: cc, i, from: r.from, to: r.to, captured: r.captured };
  g.moveSeq++;
  if (g.mode === 'team') {               // команда: екі серіктестің 8 тасы да финишке жетсе, команда жеңеді
    const tm = L.teamOf(cc);
    if (L.won(g.tokens, tm) && L.won(g.tokens, tm + 2)) return finishTeam(g, tm, 'win');
    if (r.extra) return beginTurn(g);
    return nextTurn(g);
  }
  if (L.won(g.tokens, seat.color)) {     // 4 фишка финишке жетті: орын беріледі, қалғандар ойнай береді
    assignPlace(g, seat);
    if (checkEnd(g)) return;
    return nextTurn(g);
  }
  if (r.extra) return beginTurn(g);      // 6 / жеу / финиш: тағы лақтырады
  nextTurn(g);
}

function nextTurn(g) {
  g.sixes = 0;
  for (let k = 0; k < g.seats.length; k++) {
    g.turnIdx = (g.turnIdx + 1) % g.seats.length;
    if (g.mode === 'team' ? Boolean(actorOf(g, cur(g))) : (!cur(g).left && cur(g).place == null)) break;
  }
  beginTurn(g);
}

// Статистика: ойын саны мен жеңіс (Upstash / Durable Object сақтауында)
function recordStats(g, color) {
  stats.games++; saveStats();
  g.seats.forEach(s => {
    const p = profiles.get(s.uid);
    if (!p) return;
    p.games = (p.games || 0) + 1;
    if (g.mode === 'team' ? s.team === g.winTeam : s.color === color) p.wins = (p.wins || 0) + 1;
    saveProfile(p);
    sendMe(s.uid);
  });
  playersBaseAt = 0;
}

function finish(g, color, reason) {
  if (g.winner !== null) return;
  if (g.ranked) { try { awardRating(g); } catch (e) { console.error('rating:', e && e.message); } }   // рейтинг ұпайы: тек кездейсоқ ойында
  recordStats(g, color);
  clearTimeout(g.timer);
  g.winner = color;
  g.reason = reason;
  g.phase = 'over';
  g.deadline = Date.now();
  broadcastGame(g);
  postGroupResults(g);
}

function leaveGame(u) {
  const g = games.get(u.game);
  u.game = null;
  if (!g) return send(u, { t: 'idle' });
  const seat = seatOf(g, u.id);
  send(u, { t: 'idle' });
  if (!seat || seat.left || g.winner !== null) { if (g.winner !== null) maybeDrop(g); return; }
  seat.left = true;
  seat.auto = true;
  if (checkEnd(g)) return;
  if (cur(g) === seat) nextTurn(g); else broadcastGame(g);
}

function maybeDrop(g) {
  if (g.watchers.size) return;           // көрермендер бар болса, нәтиже экраны сақталады
  if (g.seats.every(s => s.left || !(users.get(s.uid) && users.get(s.uid).game === g.id))) destroyGame(g);
}

function destroyGame(g) {
  clearTimeout(g.timer);
  dropStartMsg(g);
  games.delete(g.id);
  saveGames();
  for (const id of g.watchers) { const w = users.get(id); if (w && w.watch === g.id) { w.watch = null; send(w, { t: 'idle' }); } }
  g.watchers.clear();
  g.seats.forEach(s => { const u = users.get(s.uid); if (u && u.game === g.id) u.game = null; });
}


/* ================= Чат ================= */
const CHAT_MAX = 200, CHAT_GAP = 600;
function chatMsg(u, text) {
  text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
  if (!text) return;
  const now = Date.now();
  if (now - (u.lastChat || 0) < CHAT_GAP) return;
  u.lastChat = now;
  let targets, color = null, spec = false;
  const prof = profiles.get(u.id);
  const vip = isVip(prof);
  const g = games.get(u.game) || games.get(u.watch);
  if (g && g.id === u.watch && g.id !== u.game) {
    // көрермен: чатты тек VIP көреді және жаза алады
    if (!vip) return send(u, { t: 'error', code: 'vip_only' });
    spec = true;
    targets = g.seats.filter(s => !s.left).map(s => users.get(s.uid));
  } else if (g) {
    const seat = seatOf(g, u.id);
    if (!seat || seat.left) return;
    color = seat.color;
    targets = g.seats.filter(s => !s.left).map(s => users.get(s.uid));
  } else {
    const r = rooms.get(userRoom.get(u.id));
    if (!r) return;
    targets = r.members.map(id => users.get(id));
  }
  const priv = isPriv(prof);   // Private иесінің хабары: көрермендерге (VIP-ке де) жіберілмейді
  const msg = { t: 'chat', id: u.id, name: u.name, color, text, at: now, vip, spec, priv };
  if (g) {
    g.chat.push(msg); if (g.chat.length > 50) g.chat.shift();
    if (!priv) for (const id of g.watchers) { const w = users.get(id); const wp = profiles.get(id); if (w && wp && isVip(wp)) targets.push(w); }   // VIP көрермендер де көреді
  }
  targets.forEach(x => send(x, msg));
}

/* ================= Ойыншылар тізімі, шақыру, көру ================= */

let playersBase = null;
let playersBaseAt = 0;
const activeGame = u => Boolean(u && u.game && games.has(u.game) && games.get(u.game).winner === null);

function playersBaseList() {
  const now = Date.now();
  if (playersBase && now - playersBaseAt < 5000) return playersBase;   // ~1500 профильді жиі сұрыптамау үшін
  const list = [];
  for (const [id, p] of profiles) {
    if (p.blocked) continue;
    const u = users.get(id);
    const on = isOnline(u);
    const busy = on && activeGame(u);
    list.push({ id, name: p.name, avatar: p.avatar || null, status: on ? (busy ? 'game' : 'online') : 'offline',
      watch: busy, dnd: Boolean(p.dnd), vip: isVip(p), seen: on ? now : (p.seen || 0) });
  }
  const order = { online: 0, game: 1, offline: 2 };
  list.sort((a, b) => (order[a.status] - order[b.status]) || (b.seen - a.seen));
  playersBase = list;
  playersBaseAt = now;
  return list;
}

function coolLeft(from, to) {
  const rec = pdecl.get(from + '>' + to);
  return rec && rec.until > Date.now() ? Math.ceil((rec.until - Date.now()) / 1000) : 0;
}

function playersPayload(me) {
  const base = playersBaseList();
  const sentTo = new Set();
  for (const k of pinvites.keys()) if (k.startsWith(me + '>')) sentTo.add(k.slice(me.length + 1));
  const list = [];
  let onlineCount = 0;
  for (const e of base) {
    if (e.id === me) continue;
    if (e.status !== 'offline') onlineCount++;
    if (list.length >= PLAYERS_LIMIT) continue;
    list.push(Object.assign({}, e, { sent: sentTo.has(e.id), cool: coolLeft(me, e.id) }));
  }
  const mine = profiles.get(me);
  return { t: 'players', list, total: base.length - (profiles.has(me) ? 1 : 0), onlineCount, dnd: Boolean(mine && mine.dnd), ttl: PINVITE_TTL / 1000 };
}

// notify: 'to' | 'from' | 'both' | 'none'
function endPInvite(key, reason, notify, extra) {
  const inv = pinvites.get(key);
  if (!inv) return;
  clearTimeout(inv.timer);
  pinvites.delete(key);
  if (notify === 'to' || notify === 'both') send(users.get(inv.to), { t: 'pinvite_end', from: inv.from, reason });
  if (notify === 'from' || notify === 'both') send(users.get(inv.from), Object.assign({ t: 'pinvite_end', to: inv.to, reason }, extra || {}));
}

function clearPInvitesOf(id) {
  for (const [key, inv] of pinvites) if (inv.from === id || inv.to === id) endPInvite(key, 'unavailable', 'both');
}

function sendPInvite(u, toId) {
  toId = String(toId || '');
  const target = users.get(toId);
  if (!toId || toId === u.id) return send(u, { t: 'error', code: 'pinvite_invalid' });
  if (activeGame(u)) return send(u, { t: 'error', code: 'busy' });
  if (!isOnline(target)) return send(u, { t: 'error', code: 'pinvite_offline' });
  if (activeGame(target)) return send(u, { t: 'error', code: 'pinvite_busy' });
  const tp = profiles.get(toId);
  if (tp && tp.dnd) return send(u, { t: 'error', code: 'pinvite_dnd' });
  const cl = coolLeft(u.id, toId);
  if (cl > 0) return send(u, { t: 'error', code: 'pinvite_cool', left: cl });
  const key = u.id + '>' + toId;
  if (pinvites.has(key)) return send(u, { t: 'pinvite_sent', to: toId });
  for (const [k, inv] of pinvites) if (inv.from === u.id) endPInvite(k, 'cancelled', 'to');   // бір уақытта бір ғана шығыс шақыру
  leaveQueue(u, true);
  leaveRoom(u, true);
  const inv = { from: u.id, to: toId, timer: null };
  inv.timer = setTimeout(safe(() => endPInvite(key, 'expired', 'both')), PINVITE_TTL);
  pinvites.set(key, inv);
  playersBaseAt = 0;
  send(u, { t: 'pinvite_sent', to: toId });
  send(target, { t: 'pinvite_in', from: pub(u), ttl: PINVITE_TTL / 1000 });
}

function cancelPInvite(u, toId) {
  toId = String(toId || '');
  endPInvite(u.id + '>' + toId, 'cancelled', 'to');
  send(u, { t: 'pinvite_end', to: toId, reason: 'cancelled' });
}

function answerPInvite(u, fromId, accept) {
  fromId = String(fromId || '');
  const key = fromId + '>' + u.id;
  const inv = pinvites.get(key);
  if (!inv) return send(u, { t: 'pinvite_end', from: fromId, reason: 'expired' });
  if (!accept) {
    const now = Date.now();
    const rec = pdecl.get(key) || { count: 0, until: 0, last: 0 };
    if (now - rec.last > PDECLINE_RESET) rec.count = 0;
    rec.count++;
    rec.last = now;
    let cool = 0;
    if (rec.count >= PDECLINE_LIMIT) { rec.count = 0; rec.until = now + PDECLINE_COOL; cool = PDECLINE_COOL / 1000; }
    pdecl.set(key, rec);
    return endPInvite(key, 'declined', 'from', cool ? { cool } : undefined);
  }
  const from = users.get(inv.from);
  if (!isOnline(from) || activeGame(from) || activeGame(u)) return endPInvite(key, 'unavailable', 'both');
  endPInvite(key, 'accepted', 'none');
  pdecl.delete(key);
  clearPInvitesOf(u.id);
  clearPInvitesOf(from.id);
  unwatch(u); unwatch(from);
  startGame([from, u]);                   // 1-ге 1 Лудо
}

function unwatch(u) {
  if (!u || !u.watch) return;
  const g = games.get(u.watch);
  u.watch = null;
  if (g) { g.watchers.delete(u.id); maybeDrop(g); }
}

function watchStart(u, playerId) {
  const target = users.get(String(playerId || ''));
  const g = target && games.get(target.game);
  if (!g || g.winner !== null || activeGame(u) || (g.watchers.size >= WATCH_LIMIT && !g.watchers.has(u.id))) {
    return send(u, { t: 'error', code: 'watch_unavailable' });
  }
  unwatch(u);
  leaveQueue(u, true);
  leaveRoom(u, true);
  g.watchers.add(u.id);
  u.watch = g.id;
  send(u, snapshot(g, true));
  const wp = profiles.get(u.id);
  if (isVip(wp)) send(u, { t: 'chat_hist', list: (g.chat || []).filter(m => !m.priv) });   // Private хабарлары көрермендерге көрінбейді
  broadcastGame(g);                        // көрермен санын жаңартамыз
}

/* ================= Хабарламалар ================= */

function handle(u, m) {
  if (m.t === 'find' || m.t === 'room_create' || m.t === 'room_join') unwatch(u);
  switch (m.t) {
    case 'players_get': return send(u, playersPayload(u.id));
    case 'rank_get': return sendRank(u, m.tab === 'all' ? 'all' : 'wk');
    case 'pinvite_send': return sendPInvite(u, m.to);
    case 'pinvite_cancel': return cancelPInvite(u, m.to);
    case 'pinvite_answer': return answerPInvite(u, m.from, Boolean(m.accept));
    case 'watch_start': return watchStart(u, m.id);
    case 'watch_stop': unwatch(u); return send(u, { t: 'idle' });
    case 'dnd_set': {
      const p = touchProfile(u, false);
      p.dnd = Boolean(m.on);
      playersBaseAt = 0;
      saveProfile(p);
      return send(u, { t: 'dnd', on: p.dnd });
    }
    case 'ping': {
      send(u, { t: 'pong' });
      const g = games.get(u.game);
      // клиент ескірген күйде тұрса (хабарлама жоғалса), ағымдағы күйді бірден қайта жібереміз
      if (g && g.winner === null && m.ph !== undefined && (m.ph !== g.phase || m.ms !== g.moveSeq || m.rs !== g.rollSeq || m.tn !== cur(g).color)) sendGame(u);
      return;
    }
    case 'me_get': case 'shop_get': { const p = profiles.get(u.id); return p && send(u, meInfo(p)); }
    case 'pref_set': {   // баптаулар: ұнайтын түс пен тақта тақырыбы (екеуі де VIP үшін)
      const p = profiles.get(u.id);
      if (!p) return;
      if (m.color !== undefined) {
        const c = Number(m.color);
        if (c === -1) delete p.prefColor;
        else if (isVip(p) && [0, 1, 2, 3].includes(c)) p.prefColor = c;
        else return send(u, { t: 'pref_denied' });
      }
      if (m.theme !== undefined) {
        if (THEME_IDS.includes(m.theme) && (m.theme === 'classic' || isVip(p))) p.theme = m.theme;
        else return send(u, { t: 'pref_denied' });
      }
      saveProfile(p);
      return send(u, meInfo(p));
    }
    case 'ref': return onRef(u, m.id);
    case 'shop_buy': return void shopBuy(u, m.id).catch(e => console.error('shop:', e && e.message));
    case 'skin_set': {
      const p = profiles.get(u.id);
      if (!p || !ownsSkin(p, String(m.id))) return;
      p.skin = String(m.id); saveProfile(p); return sendMe(u.id);
    }
    case 'sticker': {
      const g = games.get(u.game);
      const seat = g && seatOf(g, u.id);
      if (!seat || seat.left || g.winner !== null) return;
      const set = (SK.byId[seat.skin] || {}).stickers || [];
      const k = Number(m.k), now = Date.now();
      if (!Number.isInteger(k) || !set[k] || now - (u.lastSticker || 0) < 1500) return;
      u.lastSticker = now;
      const msg = { t: 'sticker', color: seat.color, e: set[k] };
      g.seats.forEach(x => { if (!x.left) send(users.get(x.uid), msg); });
      for (const id of g.watchers) send(users.get(id), msg);
      return;
    }
    case 'chat': return chatMsg(u, m.text);
    case 'find': return joinQueue(u);
    case 'cancel': return leaveQueue(u);
    case 'room_create': return createRoom(u);
    case 'room_join': return joinRoom(u, m.code);
    case 'room_start': return startRoom(u);
    case 'room_leave': return leaveRoom(u);
    case 'leave': return leaveGame(u);
    case 'roll': {
      const g = games.get(u.game);
      if (!g) return;
      const seat = seatOf(g, u.id);
      if (g.phase !== 'roll' || !seat || actorOf(g, cur(g)) !== seat) return sendGame(u);   // телефон мен сервер күйі сәйкес емес: ағымдағы күйді қайта жіберіп синхрондаймыз
      seat.auto = false; seat.miss = 0;
      return roll(g);
    }
    case 'move': {
      const g = games.get(u.game);
      if (!g) return;
      const seat = seatOf(g, u.id);
      if (g.phase !== 'move' || !seat || actorOf(g, cur(g)) !== seat || !g.legal.includes(m.i)) return sendGame(u);   // синхрондау
      seat.auto = false; seat.miss = 0;
      return moveToken(g, m.i);
    }
  }
}

function onAuth(ws, m) {
  ensureTick();   // ойыншы келді: тазалау таймерін қайта қосамыз
  let info = null;
  if (DEV && m.dev && m.dev.id) {
    info = { id: 'dev' + String(m.dev.id).slice(0, 20), name: String(m.dev.name || 'Dev').slice(0, 40), avatar: null };
  } else {
    info = verifyInitData(m.initData, BOT_TOKEN);
  }
  if (!info) {
    ws.send(JSON.stringify({ t: 'error', code: 'auth' }));
    return ws.close();
  }
  info.id = String(info.id);
  const bp = profiles.get(info.id);
  if (bp && bp.blocked && !isAdmin(info.id)) {   // блокталған: мини апп ашылмайды
    try { ws.send(JSON.stringify({ t: 'blocked' })); } catch (e) { /* жабылған */ }
    return ws.close();
  }
  let u = users.get(info.id);
  if (u && u.ws && u.ws !== ws) { send(u, { t: 'replaced' }); u.ws.close(); }
  if (!u) { u = { id: info.id, game: null, ws: null }; users.set(info.id, u); }
  u.name = info.name; u.avatar = info.avatar || null; u.username = info.username || ''; u.ws = ws;
  if (!u.game) { const og = findGameOf(u.id); if (og) u.game = og.id; }   // сервер қайта қосылғаннан кейін ойынға қайтару
  ws.user = u;
  const prof = touchProfile(u, true);
  send(u, { t: 'hello', me: pub(u), bot: BOT_USERNAME, app: MINI_APP_SHORT, dnd: Boolean(prof.dnd), catalog: SK.SKINS, info: meInfo(prof) });
  const g = games.get(u.game);
  if (g) {
    const seat = seatOf(g, u.id);
    if (seat && !seat.left) { seat.auto = false; seat.miss = 0; if (u.avatar) seat.avatar = u.avatar; }
    sendGame(u);
    send(u, { t: 'chat_hist', list: g.chat || [] });
  } else u.game = null;
}

function onClose(ws) {
  const u = ws.user;
  if (!u || u.ws !== ws) return;
  u.ws = null;
  leaveQueue(u, true);
  leaveRoom(u, true);
  clearPInvitesOf(u.id);
  unwatch(u);
  touchProfile(u, true);
  // байланыс үзілсе, автомат жүрмейді: 25 секундта жүрмесе жаны кете береді
}

const wss = new WebSocketServer({ path: '/ws' });
wss.on('connection', ws => {
  ws.on('message', safe(d => {
    let m;
    try { m = JSON.parse(typeof d === 'string' ? d : String(d)); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    // флуд қорғанысы: секундына 30-дан артық хабарлама өтпейді
    const now = Date.now();
    if (now - (ws.rateAt || 0) >= 1000) { ws.rateAt = now; ws.rateN = 0; }
    if (++ws.rateN > 30) return;
    if (m.t === 'auth') return onAuth(ws, m);
    if (ws.user) {
      const gg = games.get(ws.user.game) || games.get(ws.user.watch);
      if (gg) checkOverdue(gg);
      handle(ws.user, m);
    }
  }));
  ws.on('close', safe(() => onClose(ws)));
});

// Қалдықтарды тазалау. Ойыншы да, ойын да, бөлме де жоқ болса, таймер тоқтайды: сонда Durable Object ұйықтап, duration үнемделеді.
let tickTimer = null;
const tick = safe(() => {
  const now = Date.now();
  rkRoll();   // апта ауысса, ТОП 3-ке VIP береміз
  for (const r of rooms.values()) if (now - r.at > ROOM_TTL) {
    r.members.forEach(id => { userRoom.delete(id); send(users.get(id), { t: 'idle' }); });
    rooms.delete(r.code);
  }
  for (const g of games.values()) {
    checkOverdue(g);
    const online = g.seats.filter(s => !s.left && isOnline(users.get(s.uid))).length;
    if (online) g.emptySince = 0;
    else if (!g.emptySince) g.emptySince = now;
    if ((g.emptySince && now - g.emptySince > 60000) || (g.winner !== null && now - g.deadline > 10 * 60000)) destroyGame(g);
  }
  for (const [id, u] of users) {
    if (isOnline(u)) {   // VIP мерзімі біткенде клиентке жаңа күйді жібереміз
      const v = isVip(profiles.get(id));
      if (u.vipSeen !== undefined && u.vipSeen !== v) sendMe(id);
      u.vipSeen = v;
    }
  }
  for (const [id, u] of users) if (!isOnline(u) && !inGame(u)) users.delete(id);
  for (const [k, rec] of pdecl) if (rec.until < now && now - rec.last > PDECLINE_RESET) pdecl.delete(k);   // жад ағып кетпеуі үшін
  let anyOnline = false;
  for (const u of users.values()) if (isOnline(u)) { anyOnline = true; break; }
  if (!anyOnline && !games.size && !rooms.size && !queue.length && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
});
function ensureTick() { if (!tickTimer) tickTimer = setInterval(tick, 20000); }
ensureTick();

/* ================= Telegram бот ================= */

const TXT = {
  kk: { start: '🎲 <b>Ludo ойынына қош келдің!</b>\n\n🔥 Достарыңмен ойна, қарсыластарыңды жең және нағыз Ludo чемпионы атан!\n\n👇 Ойынды бастау үшін төмендегі батырманы бас!\n\n🌐 Тіл: /language', play: '🎮 ОЙНАУ', cmd: 'Ойынды ашу', helpCmd: 'Көмек', rulesCmd: 'Ойын ережелері', langCmd: 'Тілді өзгерту', langPrompt: '🌐 Тілді таңдаңыз:', langSet: '✅ Тіл қойылды: Қазақша',
    help: '🎲 <b>Лудо</b>\n/start — ойынды ашу\n/rules — ережелер\n/help — көмек\n/language — тіл',
    rules: '📖 <b>Ережелер</b>\n• 6 шықса фишка үйден шығады\n• 6 / жеп алу / финишке жету — қосымша лақтыру\n• Қатарынан 3 алты — кезек өтеді\n• ☆ және бастапқы ұяшықтарда фишканы жеуге болмайды\n• Финишке дәл сан керек\n• 4 фишкасын бірінші жеткізген жеңеді\n• Бір әрекетке 25 секунд, 3 рет өткізсе ойыннан шығарылады' },
  uz: { start: '🎲 <b>Ludo o‘yiniga xush kelibsiz!</b>\n\n🔥 Do‘stlaring bilan o‘yna, raqiblaringni yeng va haqiqiy Ludo chempioni bo‘l!\n\n👇 O‘yinni boshlash uchun quyidagi tugmani bos!\n\n🌐 Til: /language', play: '🎮 O‘ynash', cmd: 'O‘yinni ochish', helpCmd: 'Yordam', rulesCmd: 'O‘yin qoidalari', langCmd: 'Tilni o‘zgartirish', langPrompt: '🌐 Tilni tanlang:', langSet: '✅ Til o‘rnatildi: O‘zbekcha',
    help: '🎲 <b>Ludo</b>\n/start — o‘yinni ochish\n/rules — qoidalar\n/help — yordam\n/language — til',
    rules: '📖 <b>Qoidalar</b>\n• 6 tushsa, tosh uydan chiqadi\n• 6 / urib olish / marraga yetish — qo‘shimcha tashlash\n• Ketma-ket 3 ta oltilik — navbat o‘tadi\n• ☆ va boshlang‘ich kataklarda toshni urib bo‘lmaydi\n• Marraga aniq son kerak\n• 4 toshini birinchi yetkazgan g‘olib\n• Har yurishga 25 soniya, 3 marta o‘tkazsa o‘yindan chiqariladi' },
  ru: { start: '🎲 <b>Добро пожаловать в Ludo!</b>\n\n🔥 Играй с друзьями, побеждай соперников и стань настоящим чемпионом Ludo!\n\n👇 Нажми кнопку ниже, чтобы начать игру!\n\n🌐 Язык: /language', play: '🎮 Играть', cmd: 'Открыть игру', helpCmd: 'Помощь', rulesCmd: 'Правила игры', langCmd: 'Сменить язык', langPrompt: '🌐 Выберите язык:', langSet: '✅ Язык установлен: Русский',
    help: '🎲 <b>Лудо</b>\n/start — открыть игру\n/rules — правила\n/help — помощь\n/language — язык',
    rules: '📖 <b>Правила</b>\n• Фишка выходит из дома при выпадении 6\n• 6 / съедение / финиш — дополнительный бросок\n• Три шестёрки подряд — ход переходит\n• На звёздах и стартовых клетках фишку съесть нельзя\n• В финиш нужно точное число\n• Побеждает тот, кто первым приведёт 4 фишки\n• 25 секунд на ход, 3 пропуска — выбываешь из игры' }
};
// Бөлмеге шақыру сілтемесімен /start басқан адамға арнайы хабар
const ROOM_TXT = {
  kk: { invited: (n, c) => `🎲 <b>${n}</b> сізді ойынға шақырды!\n\n🚪 Бөлме коды: <b>${c}</b>\n\n👇 Бөлмеге қосылу үшін төмендегі батырманы басыңыз.`, join: '🚪 Бөлмеге қосылу', gone: '😕 Бұл бөлме жабылған немесе табылмады.\n\n👇 Жаңа ойын бастау үшін төмендегі батырманы басыңыз.', full: '😕 Бұл бөлме толып қалған.\n\n👇 Жаңа ойын бастау үшін төмендегі батырманы басыңыз.' },
  uz: { invited: (n, c) => `🎲 <b>${n}</b> sizni o‘yinga taklif qildi!\n\n🚪 Xona kodi: <b>${c}</b>\n\n👇 Xonaga qo‘shilish uchun quyidagi tugmani bosing.`, join: '🚪 Xonaga qo‘shilish', gone: '😕 Bu xona yopilgan yoki topilmadi.\n\n👇 Yangi o‘yin boshlash uchun quyidagi tugmani bosing.', full: '😕 Bu xona to‘lgan.\n\n👇 Yangi o‘yin boshlash uchun quyidagi tugmani bosing.' },
  ru: { invited: (n, c) => `🎲 <b>${n}</b> приглашает вас в игру!\n\n🚪 Код комнаты: <b>${c}</b>\n\n👇 Нажмите кнопку ниже, чтобы присоединиться к комнате.`, join: '🚪 Войти в комнату', gone: '😕 Эта комната закрыта или не найдена.\n\n👇 Нажмите кнопку ниже, чтобы начать новую игру.', full: '😕 Эта комната заполнена.\n\n👇 Нажмите кнопку ниже, чтобы начать новую игру.' }
};
const pickLang = c => { c = String(c || '').slice(0, 2).toLowerCase(); return TXT[c] ? c : 'kk'; };

// Боттың жеке чаттағы тілі (/language арқылы таңдалады). Мини аппқа әсер етпейді: ол өз тілін өзі таңдайды.
const botLangOf = from => {
  const p = from && profiles.get(String(from.id));
  return p && TXT[p.botLang] ? p.botLang : 'kk';   // тіл таңдалмаса — басты тіл қазақша
};
const LANGS = [['kk', '🇰🇿 Қазақша'], ['ru', '🇷🇺 Русский'], ['uz', '🇺🇿 O‘zbekcha']];
const langKb = () => ({ inline_keyboard: LANGS.map(([c, n]) => [{ text: n, callback_data: 'l:' + c }]) });
const botCmds = c => [{ command: 'start', description: TXT[c].cmd }, { command: 'language', description: TXT[c].langCmd }, { command: 'rules', description: TXT[c].rulesCmd }, { command: 'help', description: TXT[c].helpCmd }];

async function langCb(cb) {
  const code = String(cb.data || '').slice(2);
  tgApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
  const chat = cb.message && cb.message.chat && cb.message.chat.id;
  if (!TXT[code] || !chat || !cb.from) return;
  const p = touchBotUser(cb.from);
  if (!p || (p.blocked && !isAdmin(p.id))) return;
  if (p.botLang !== code) { p.botLang = code; saveProfile(p); }
  tgApi('deleteMessage', { chat_id: chat, message_id: cb.message.message_id }).catch(() => {});
  tgApi('sendMessage', { chat_id: chat, text: TXT[code].langSet }).catch(() => {});
  tgApi('setMyCommands', { commands: botCmds(code), scope: { type: 'chat', chat_id: chat } }).catch(() => {});   // команда мәзірі де таңдалған тілде болсын
}

/* Уақытша хабарламалар (тіркеу, режим таңдау, «ойын басталды»): сервер қайта қосылса да өшіріліп тұруы үшін есепте тұрады.
   Хабарлама өшірілгенде (tgApi deleteMessage) есептен өзі шығады. */
const tmpMsgs = new Map();   // 'chat:mid' -> { chat, mid, at }
let tmpTimer = null;
function tmpSave() {
  if (tmpTimer) return;
  tmpTimer = setTimeout(() => { tmpTimer = null; dbPut('cfg:tmp', [...tmpMsgs.values()]); }, 2000);
}
function tmpAdd(chat, mid) { if (!chat || !mid) return; tmpMsgs.set(chat + ':' + mid, { chat, mid, at: Date.now() }); tmpSave(); }
function tmpDel(chat, mid) { if (tmpMsgs.delete(chat + ':' + mid)) tmpSave(); }
// Сервер қайта қосылғанда жадтағы тіркеулер жоғалады: сол кездегі өшпей қалған хабарламаларды тазалаймыз
async function sweepOrphans(list) {
  for (const m of list.slice(0, 80)) {
    if (!m || !m.chat || !m.mid) continue;
    await tgApi('deleteMessage', { chat_id: m.chat, message_id: m.mid }).catch(() => {});
    await sleep(60);
  }
  tmpSave();   // есепті жаңартады (тек жаңа хабарламалар қалады)
}

async function tgApi(method, data) {
  if (method === 'deleteMessage' && data) tmpDel(data.chat_id, data.message_id);
  const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 15000);   // Telegram жауап бермесе, ойын қатып қалмасын
  try {
    const r = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: ac.signal
    });
    return await r.json();
  } finally { clearTimeout(tm); }
}

const parsePay = (payload, fromId) => {
  const m = /^skin:([a-z]+):(\d+)$/.exec(String(payload || ''));
  return m && SK.byId[m[1]] && SK.byId[m[1]].price && m[2] === String(fromId) ? m[1] : null;
};

const parsePriv = (payload, fromId) => { const m = /^priv:(\d+)$/.exec(String(payload || '')); return Boolean(m && m[1] === String(fromId)); };

const GROUP_BTN = { kk: '👥 Группада ойнау', ru: '👥 Играть в группе', uz: '👥 Guruhda o‘ynash' };
const MAIN_GROUP_URL = process.env.MAIN_GROUP_URL || 'https://t.me/+aXw35eR4SORmODYx';
const MAIN_GROUP_BTN = { kk: '💬 Басты топ', ru: '💬 Главная группа', uz: '💬 Asosiy guruh' };

async function handleUpdate(update) {
  if (update && update.my_chat_member) {
    const mc = update.my_chat_member;
    if (mc.chat && mc.chat.type === 'private') return onFriendLeft(mc);   // жеке чат: қолданушы ботты бұғаттады
    return onBotAdded(mc);
  }
  const gch = update && ((update.message && update.message.chat) || (update.callback_query && update.callback_query.message && update.callback_query.message.chat));
  if (gch && gch.type !== 'private') { const gr = touchGroup(gch, true); if (gr && gr.blocked) return; }   // блокталған топта бот жауап бермейді
  if (gch && gch.type !== 'private') {                        // топта көрінген/қосылған адамдарды тізімге жазамыз (рейтингте көрсету үшін)
    const m = update.message, cq = update.callback_query;
    try {
      if (m && m.from) rosterAdd(gch.id, m.from);
      if (m && Array.isArray(m.new_chat_members)) m.new_chat_members.forEach(u => rosterAdd(gch.id, u));
      if (cq && cq.from) rosterAdd(gch.id, cq.from);
    } catch (e) { console.error('roster:', e && e.message); }
  }
  const pq = update && update.pre_checkout_query;
  if (pq) {   // Stars төлемін растау: тек біздің тапсырыс, дұрыс сома, ойыншыда әлі жоқ скин
    if (parsePriv(pq.invoice_payload, pq.from && pq.from.id)) {   // LudoKing Private төлемі
      const okp = pq.currency === 'XTR' && pq.total_amount === PRIV_PRICE;
      await tgApi('answerPreCheckoutQuery', okp ? { pre_checkout_query_id: pq.id, ok: true } : { pre_checkout_query_id: pq.id, ok: false, error_message: 'Order is not available' });
      return;
    }
    const id = parsePay(pq.invoice_payload, pq.from && pq.from.id);
    const p = profiles.get(String(pq.from && pq.from.id));
    const ok = Boolean(id && pq.currency === 'XTR' && pq.total_amount === SK.byId[id].price && !(p && ownsSkin(p, id)));
    await tgApi('answerPreCheckoutQuery', ok ? { pre_checkout_query_id: pq.id, ok: true } : { pre_checkout_query_id: pq.id, ok: false, error_message: 'Order is not available' });
    return;
  }
  if (update && update.callback_query) {
    const cq = update.callback_query, d = String(cq.data || '');
    const safe = async fn => {
      try { return await fn(cq); }
      catch (e) { console.error('callback:', d, e && e.message); tgApi('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {}); }
    };
    if (d.startsWith('pm:')) return safe(modeCb);
    if (d.startsWith('p:') || d.startsWith('pt:')) return safe(lobbyCb);
    if (d.startsWith('gl:')) return safe(groupLangCb);
    return safe(d.startsWith('l:') ? langCb : adminCb);
  }
  const msg = update && update.message;
  const sp = msg && msg.successful_payment;
  if (sp) {
    if (parsePriv(sp.invoice_payload, msg.from && msg.from.id)) {   // LudoKing Private төлемі өтті
      if (sp.currency === 'XTR') grantPriv(String(msg.from.id), sp.telegram_payment_charge_id);
      return;
    }
    const id = parsePay(sp.invoice_payload, msg.from && msg.from.id);
    if (id && sp.currency === 'XTR') grantSkin(String(msg.from.id), id, sp.telegram_payment_charge_id);
    return;
  }
  if (msg && msg.from && msg.chat && msg.chat.type === 'private') {
    const bu = touchBotUser(msg.from);
    const fid = String(msg.from.id);
    const acmd = typeof msg.text === 'string' ? (msg.text.match(/^\/(\w+)/) || [])[1] : '';
    if (isAdmin(fid)) {
      if (acmd === 'admin') { track(msg.chat.id, msg.message_id); await showMenu(msg.chat.id, fid); return; }
      if (acmd) { adminState.delete(fid); await cleanChat(msg.chat.id); }
      else { if (adminState.has(fid)) track(msg.chat.id, msg.message_id); if (await adminMsg(msg)) return; }
    }
    if (bu && bu.blocked && !isAdmin(fid)) return;   // блокталған: жауап берілмейді
  }
  if (!msg || typeof msg.text !== 'string') return;
  const cmd = (msg.text.match(/^\/(\w+)/) || [])[1];
  const tgLang = pickLang(msg.from && msg.from.language_code);   // мини аппқа берілетін тіл (Telegram тілі)
  const lang = botLangOf(msg.from);                              // боттың жеке чаттағы тілі
  if (cmd === 'help' || cmd === 'rules') {
    await tgApi('sendMessage', { chat_id: msg.chat.id, text: TXT[lang][cmd], parse_mode: 'HTML' });
    return;
  }
  if (msg.chat.type !== 'private') syncGroupCmds(msg.chat.id);   // /exit мәзірде көрінуі үшін топтың командалар тізімін жаңартамыз
  if (cmd === 'language' && msg.chat.type !== 'private') return openGroupLang(msg);
  if (cmd === 'reyting' || cmd === 'rating') {
    if (msg.chat.type === 'private') { await tgApi('sendMessage', { chat_id: msg.chat.id, text: GT[lang].onlyGroup }); return; }
    return showRating(msg.chat.id);
  }
  if (cmd === 'language') {
    await tgApi('sendMessage', { chat_id: msg.chat.id, text: TXT[lang].langPrompt, reply_markup: langKb() });
    return;
  }
  if (cmd === 'play') {
    if (msg.chat.type === 'private') {
      await tgApi('sendMessage', { chat_id: msg.chat.id, text: GT[lang].onlyGroup });
      return;
    }
    return openLobby(msg.chat.id, msg.from);
  }
  if (cmd === 'exit') {
    if (msg.chat.type === 'private') { await tgApi('sendMessage', { chat_id: msg.chat.id, text: GT[lang].onlyGroup }); return; }
    return exitLobby(msg);
  }
  if (cmd !== 'start') return;
  const param = (msg.text.split(/\s+/)[1] || '').trim();
  const room = /^room_[A-Za-z0-9]{4,8}$/.test(param) ? param.slice(5) : '';
  const ref = /^ref_\d{1,15}$/.test(param) ? param.slice(4) : '';
  if (ref && msg.from) creditRef(msg.from.id, ref, [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username, null);
  // Шақыру сілтемесімен келгенге бөлек хабар: кім шақырды, бөлме коды және «Бөлмеге қосылу» батырмасы
  let r = null;
  if (room) { r = rooms.get(room.toUpperCase()); if (r && r.members.length >= MAX_PLAYERS && !r.members.includes(String(msg.from && msg.from.id))) r = { full: true }; }
  if (room && r && !r.full) {
    const host = profiles.get(String(r.host));
    const RT = ROOM_TXT[lang] || ROOM_TXT.kk;
    const roomUrl = MINI_APP_URL + '/?lang=' + tgLang + '&room=' + room.toUpperCase();
    await tgApi('sendMessage', {
      chat_id: msg.chat.id, parse_mode: 'HTML',
      text: RT.invited(esc((host && host.name) || '—'), esc(room.toUpperCase())),
      reply_markup: { inline_keyboard: [[{ text: RT.join, web_app: { url: roomUrl } }]] }
    });
    return;
  }
  const url = MINI_APP_URL + '/?lang=' + tgLang + (ref ? '&ref=' + ref : '');
  const RT = ROOM_TXT[lang] || ROOM_TXT.kk;
  await tgApi('sendMessage', {
    chat_id: msg.chat.id, text: room ? (r && r.full ? RT.full : RT.gone) : TXT[lang].start, parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: TXT[lang].play, web_app: { url } }]]
      .concat(BOT_USERNAME ? [[{ text: GROUP_BTN[lang] || GROUP_BTN.kk, url: `https://t.me/${BOT_USERNAME}?startgroup=true` }]] : [])
      .concat([[{ text: MAIN_GROUP_BTN[lang] || MAIN_GROUP_BTN.kk, url: MAIN_GROUP_URL }]]) }
  });
}

async function setupTelegram() {
  if (!BOT_TOKEN || DEV || process.env.SKIP_WEBHOOK === '1') return;
  try {
    const cmds = botCmds;
    await tgApi('setMyCommands', { commands: cmds('kk') });
    for (const code of ['uz', 'ru']) {
      await tgApi('setMyCommands', { commands: cmds(code), language_code: code });
    }
    for (const c of ['kk', 'ru', 'uz']) {   // топтағы мәзір: тек /play және /language
      await tgApi('setMyCommands', Object.assign({ commands: groupCmds(c), scope: { type: 'all_group_chats' } }, c === 'kk' ? {} : { language_code: c }));
    }
    const r = await tgApi('setWebhook', { url: WEBHOOK_URL, secret_token: WEBHOOK_SECRET, allowed_updates: ['message', 'pre_checkout_query', 'callback_query', 'my_chat_member'] });
    console.log('Telegram webhook:', r.description);
  } catch (e) { console.error('Telegram баптау қатесі:', e && e.message); }
}

/* ================= Админ панель (/admin) ================= */

const MAIN_ADMIN = '8032280418';          // бас админ (өзгертуге және өшіруге болмайды)
let adminIds = [];                         // қосымша админдер
const stats = { games: 0 };                // барлық ойналған ойын саны
const adminState = new Map();              // adminId -> { step, ... }
let broadcasting = false;

const isMain = id => String(id) === MAIN_ADMIN;
const isAdmin = id => isMain(id) || adminIds.includes(String(id));
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const realId = id => /^\d+$/.test(String(id));
const DAY_MS = 24 * 60 * 60 * 1000;

// статистика ғана өзгергенде тек соны жазамыз (админдер мен рұқсаттарды қайта жазбаймыз: әр ойында 3 команданың орнына 1)
let statsTimer = null;
function saveStats() {   // статистиканы әр ойыннан кейін емес, минутына бір рет жазамыз
  if (statsTimer) return;
  statsTimer = setTimeout(() => { statsTimer = null; dbPut('cfg:stats', stats); }, 60000);
}
function saveCfg() {
  dbPut('cfg:admins', adminIds);
  dbPut('cfg:stats', stats);
  dbPut('cfg:perms', adminPerms);
}
// ───── Бот қашан өшіп-қосылғаны және неге өшкені: журнал (/debug бетінде көрінеді) ─────
const bootAt = Date.now();
let bootLog = [];            // [{ t:'start'|'stop'|'crash', at, why, down?, lastAlive?, rss? }] (соңғы 60)
let prevAlive = null;        // алдыңғы жұмыстың соңғы «тірімін» белгісі
const errRing = [];          // соңғы қателер (тек жадта)
{
  const ce = console.error.bind(console);
  console.error = (...a) => {
    try {
      errRing.push({ at: Date.now(), m: a.map(x => typeof x === 'string' ? x : (x && x.message) || String(x)).join(' ').slice(0, 300) });
      if (errRing.length > 40) errRing.shift();
    } catch (e) { /* журнал қатесі ойынды тоқтатпайды */ }
    ce(...a);
  };
}
const upSec = () => Math.round((Date.now() - bootAt) / 1000);
const rssMb = () => { try { return Math.round(process.memoryUsage().rss / 1048576); } catch (e) { return 0; } };
function pushBoot(ev) { bootLog.push(ev); if (bootLog.length > 60) bootLog.shift(); dbPut('cfg:bootlog', bootLog); }
function beat(extra) { dbPut('cfg:alive', Object.assign({ at: Date.now(), rss: rssMb(), up: upSec(), on: users.size, g: games.size, rm: rooms.size }, extra || {})); }
function recordBoot() {
  const last = bootLog[bootLog.length - 1];
  let why, from = 0;
  if (last && last.t === 'stop') { why = 'алдыңғы рет: ' + last.why; from = last.at; }
  else if (last && last.t === 'crash') { why = 'алдыңғы рет: қатемен құлады'; from = last.at; }
  else if (prevAlive) { why = 'алдыңғы рет: хабарсыз тоқтады (жад таусылды / сервер ұйықтады / қуат үзілді болуы мүмкін)'; from = prevAlive.at; }
  else why = 'алғашқы іске қосылу';
  pushBoot({ t: 'start', at: bootAt, why, down: from ? bootAt - from : 0, lastAlive: prevAlive ? prevAlive.at : 0, rss: prevAlive ? prevAlive.rss : 0, on: prevAlive ? prevAlive.on : undefined, g: prevAlive ? prevAlive.g : undefined, up: prevAlive ? prevAlive.up : undefined });
  beat();
  const hb = setInterval(beat, 15 * 60000);   // 15 минут сайын «тірімін» (үзіліс уақытын шамалап білу үшін)
  if (hb.unref) hb.unref();
}
let stopping = false;
async function onStop(t, why, code) {
  if (stopping) return; stopping = true;
  try { pushBoot({ t, at: Date.now(), why, up: upSec(), rss: rssMb() }); beat({ stopped: true }); } catch (e) { /* ештеңе */ }
  try { if (UP) await Promise.race([upFlush(), new Promise(r => setTimeout(r, 2500))]); else await new Promise(r => setTimeout(r, 400)); } catch (e) { /* ештеңе */ }
  try { if (typeof process.exit === 'function') process.exit(code); } catch (e) { /* бұл ортада шығу жоқ */ }
}
try {
  if (typeof process.on === 'function') {
    process.on('SIGTERM', () => onStop('stop', 'SIGTERM: сервер өшірілді / ұйқыға кетті / жаңа деплой', 0));
    process.on('SIGINT', () => onStop('stop', 'SIGINT: қолмен тоқтатылды', 0));
    process.on('uncaughtException', err => { console.error('uncaught:', err && err.stack || err); onStop('crash', String((err && err.stack) || err).slice(0, 400), 1); });
    process.on('unhandledRejection', r => { console.error('unhandled:', r && r.stack || r); });
  }
} catch (e) { /* бұл ортада сигналдар жоқ болуы мүмкін */ }

/* ---- Сағат сайын: соңғы сағатта ботқа қосылған адамдар тізімі негізгі админге жіберіледі (жаңа адам болмаса, жіберілмейді) ---- */
let hourlyList = { on: true, at: 0 };   // on: қосулы ма, at: соңғы жіберілген уақыт (қайта қосылғанда қайталамау үшін сақталады)
async function sendNewUsers(since) {
  const now = Date.now();
  const fresh = [...profiles.values()].filter(p => realId(p.id) && p.created && p.created > since).sort((a, b) => a.created - b.created);
  if (!fresh.length) return true;
  const hm = ts => new Date(ts + 5 * 3600000).toISOString().slice(11, 16);   // UTC+5
  const hours = Math.max(1, Math.round((now - since) / 3600000));
  const head = `📋 <b>Соңғы ${hours} сағатта ботқа қосылғандар</b>: ${fresh.length}\n\n`;
  const lines = fresh.map((p, i) => {
    const link = p.username ? `https://t.me/${p.username}` : `tg://user?id=${p.id}`;
    return `${i + 1}. <a href="${link}">${esc(p.name || '—')}</a>${p.username ? ' @' + esc(p.username) : ''} · <code>${p.id}</code> · ${hm(p.created)}`;
  });
  const chunks = []; let cur = head;
  for (const l of lines) { if (cur.length + l.length + 1 > 3800) { chunks.push(cur); cur = ''; } cur += l + '\n'; }
  chunks.push(cur);
  let ok = true;
  for (const text of chunks) {
    const r = await tgApi('sendMessage', { chat_id: MAIN_ADMIN, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    if (!r || !r.ok) ok = false;
  }
  return ok;
}
let hourlyTimer = null;
function startHourlyList() {
  if (hourlyTimer) return;
  hourlyTimer = setInterval(async () => {
    if (!hourlyList.on || !BOT_TOKEN || DEV || !MAIN_ADMIN) return;
    const prev = hourlyList.at || 0, now = Date.now();
    if (now - prev < 3600000) return;
    hourlyList.at = now; dbPut('cfg:hlist', hourlyList);
    const since = prev ? Math.max(prev, now - 24 * 3600000) : now - 3600000;   // алғашқы жолы: соңғы 1 сағат
    let ok = false;
    try { ok = await sendNewUsers(since); } catch (e) { console.error('hlist:', e && e.message); }
    if (!ok) { hourlyList.at = prev; dbPut('cfg:hlist', hourlyList); }   // жіберілмесе, келесі тексеруде қайталайды
  }, 5 * 60000);
  if (hourlyTimer.unref) hourlyTimer.unref();
}

async function loadCfg() {
  try {
    const m = await dbList('cfg:');
    const a = m.get('cfg:admins');
    if (Array.isArray(a)) adminIds = a.map(String);
    const s = m.get('cfg:stats');
    if (s && Number.isFinite(s.games)) stats.games = s.games;
    if (s && Number.isFinite(s.groupGames)) stats.groupGames = s.groupGames;
    const tmo = m.get('cfg:tmp');
    if (Array.isArray(tmo) && tmo.length) sweepOrphans(tmo).catch(() => {});
    const hl = m.get('cfg:hlist');
    if (hl && typeof hl === 'object') hourlyList = { on: hl.on !== false, at: Number(hl.at) || 0 };
    startHourlyList();
    const bj = m.get('cfg:bcjob');
    if (bj && Array.isArray(bj.ids) && bj.i < bj.ids.length) bcJob = bj;
    const pm = m.get('cfg:perms');
    if (pm && typeof pm === 'object') adminPerms = pm;
    const bl = m.get('cfg:bootlog');
    if (Array.isArray(bl)) bootLog = bl.slice(-60);
    const al = m.get('cfg:alive');
    if (al && typeof al === 'object' && !al.stopped) prevAlive = al;
    try { recordBoot(); } catch (e) { console.error('bootlog:', e && e.message); }
    const rk = m.get('cfg:rk');
    if (rk && typeof rk === 'object') rkState = rk;
    setTimeout(() => { try { rkRoll(); } catch (e) { console.error('rkRoll:', e && e.message); } }, 8000);
    const grm = await dbList('gr:');
    for (const [, v] of grm) if (v && v.id) groups.set(String(v.id), v);
    const gm = await dbList('g:');
    for (const [k, v] of gm) if (v && GT[v.lang]) groupLang.set(k.slice(2), v.lang);
    const rm = await dbList('r:');
    for (const [k, v] of rm) if (v && typeof v === 'object') ratings.set(k.slice(2), v);
    const rom = await dbList('ro:');
    for (const [k, v] of rom) if (v && typeof v === 'object') rosters.set(k.slice(3), v);
  } catch (e) { console.error('cfg load:', e && e.message); }
}

const L10 = {
  blocked: { kk: '🚫 Сіз блокталдыңыз. Ботты пайдалану мүмкін емес.', uz: '🚫 Siz bloklandingiz. Botdan foydalana olmaysiz.', ru: '🚫 Вы заблокированы. Использование бота недоступно.' },
  unblocked: { kk: '✅ Блок алынды. Қайта ойнай аласыз.', uz: '✅ Blok olib tashlandi. Qayta o‘ynashingiz mumkin.', ru: '✅ Блокировка снята. Можно играть снова.' },
  refJoin: {
    kk: (name, n, m) => `👥 ${name} сіздің сілтемеңізбен қосылды!\n\n👑 VIP үшін: ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}\n\nТағы ${Math.max(0, m - n)} дос шақырсаңыз, VIP ашылады.`,
    uz: (name, n, m) => `👥 ${name} sizning havolangiz orqali qo‘shildi!\n\n👑 VIP uchun: ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}\n\nYana ${Math.max(0, m - n)} ta do‘st taklif qilsangiz, VIP ochiladi.`,
    ru: (name, n, m) => `👥 ${name} присоединился по вашей ссылке!\n\n👑 До VIP: ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}\n\nОсталось пригласить ещё: ${Math.max(0, m - n)}.`
  },
  refVip: {
    kk: (name, n, days, ext) => `🎉 ${name} сіздің сілтемеңізбен қосылды!\n\n👑 ${n} / ${n}: ` + (ext ? `VIP мерзімі ${days} күнге ұзартылды!` : `сізге ${days} күнге VIP ашылды!`),
    uz: (name, n, days, ext) => `🎉 ${name} sizning havolangiz orqali qo‘shildi!\n\n👑 ${n} / ${n}: ` + (ext ? `VIP muddati ${days} kunga uzaytirildi!` : `sizga ${days} kunlik VIP ochildi!`),
    ru: (name, n, days, ext) => `🎉 ${name} присоединился по вашей ссылке!\n\n👑 ${n} / ${n}: ` + (ext ? `VIP продлён на ${days} дн.!` : `вам открыт VIP на ${days} дн.!`)
  },
  refLeft: {
    kk: (name, n, m) => `😔 ${name} ботты тастап кетті.\n\n👑 VIP үшін: ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}`,
    uz: (name, n, m) => `😔 ${name} botni tark etdi.\n\n👑 VIP uchun: ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}`,
    ru: (name, n, m) => `😔 ${name} покинул бота.\n\n👑 До VIP: ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}`
  },
  refPause: {
    kk: (name, n, m, d) => `⚠️ ${name} ботты тастап кетті, сондықтан VIP тоқтатылды.\n\n⏳ Қалған мерзім сақталды: ${d} күн\n👑 ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}\n\nТағы ${Math.max(0, m - n)} дос шақырсаңыз, VIP қалған ${d} күннен жалғасады.`,
    uz: (name, n, m, d) => `⚠️ ${name} botni tark etdi, shuning uchun VIP to‘xtatildi.\n\n⏳ Qolgan muddat saqlandi: ${d} kun\n👑 ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}\n\nYana ${Math.max(0, m - n)} ta do‘st taklif qilsangiz, VIP qolgan ${d} kundan davom etadi.`,
    ru: (name, n, m, d) => `⚠️ ${name} покинул бота, поэтому VIP приостановлен.\n\n⏳ Оставшийся срок сохранён: ${d} дн.\n👑 ${n} / ${m}\n${'🟨'.repeat(n)}${'⬜'.repeat(Math.max(0, m - n))}\n\nПригласите ещё ${Math.max(0, m - n)}, и VIP продолжится с оставшихся ${d} дн.`
  },
  refResume: {
    kk: (name, n, d) => `🎉 ${name} сіздің сілтемеңізбен қосылды!\n\n👑 ${n} / ${n}: VIP қайта ашылды, қалған ${d} күннен жалғасады!`,
    uz: (name, n, d) => `🎉 ${name} sizning havolangiz orqali qo‘shildi!\n\n👑 ${n} / ${n}: VIP qayta ochildi, qolgan ${d} kundan davom etadi!`,
    ru: (name, n, d) => `🎉 ${name} присоединился по вашей ссылке!\n\n👑 ${n} / ${n}: VIP снова открыт, продолжится с оставшихся ${d} дн.!`
  },
  vip: { kk: n => `👑 Сізге ${n} күнге VIP берілді!`, uz: n => `👑 Sizga ${n} kunlik VIP berildi!`, ru: n => `👑 Вам выдан VIP на ${n} дн.!` }
};
const langOf = p => (p && L10.blocked[p.lang] ? p.lang : 'kk');

function findUser(q) {
  q = String(q || '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '').trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) return profiles.get(q) || null;
  q = q.toLowerCase();
  for (const p of profiles.values()) if (p.username && p.username === q) return p;
  return null;
}
const label = p => `<b>${esc(p.name || '—')}</b>${p.username ? ' @' + esc(p.username) : ''} (<code>${p.id}</code>)`;

// Жаңа пайдаланушы қосылғанда админдерге жеке чатқа хабарлама жібереді; атын басса, аккаунтына өтеді
function notifyNewUser(p, via, followUp) {
  try {
    if (!p || !realId(p.id)) return;
    // username жоқ және ботқа әлі /start баспаған адамның аккаунтын Telegram ашуға рұқсат бермейді: кейін /start басқанда қайта хабарлаймыз
    if (!followUp && via === 'app' && !p.username) p.nt = 1;
    const total = [...profiles.keys()].filter(realId).length;
    const link = p.username ? `https://t.me/${p.username}` : `tg://user?id=${p.id}`;
    const text = (followUp ? '🔓 <b>Аккаунтына енді өтуге болады</b> (ботқа /start басты)' : '🆕 <b>Жаңа пайдаланушы қосылды</b>') + '\n\n'
      + `👤 <a href="${link}">${esc(p.name || '—')}</a>\n`
      + (p.username ? `🔗 @${esc(p.username)}\n` : '')
      + `🆔 <code>${p.id}</code>\n`
      + `📲 ${via === 'bot' ? 'Бот арқылы' : 'Мини-апп арқылы'}\n`
      + `👥 Барлық ойыншылар: <b>${total}</b>`
      + (!followUp && p.nt ? '\n\n⚠️ Username жоқ: ботқа /start баспайынша аты сілтеме болмайды. Басқанда бұл жерге қайта хабар келеді.' : '');
    const to = new Set([MAIN_ADMIN, ...adminIds].map(String));
    for (const a of to) {
      if (!a || a === String(p.id) || !can(a, 'stats')) continue;
      tgApi('sendMessage', { chat_id: a, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }).catch(() => {});
    }
  } catch (e) { /* хабарлама жібере алмаса, ойынға кедергі болмасын */ }
}

// Ботқа жазған әр адамды профильге қосады (статистика үшін), username мен тілді сақтайды
function touchBotUser(from) {
  if (!from || !from.id) return null;
  const id = String(from.id), now = Date.now();
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || 'Player';
  let p = profiles.get(id), changed = false, isNewP = false;
  if (!p) { p = { id, name: name.slice(0, 40), avatar: null, seen: now, dnd: false, created: now }; profiles.set(id, p); changed = true; isNewP = true; }
  const un = String(from.username || '').toLowerCase();
  if (un !== (p.username || '')) { p.username = un; changed = true; }
  if (isNewP) notifyNewUser(p, 'bot');
  else if (p.nt) { delete p.nt; changed = true; notifyNewUser(p, 'bot', true); }   // мини-аппқа кірген, енді ботқа да жазды
  const lg = String(from.language_code || '').slice(0, 2).toLowerCase();
  if (L10.blocked[lg] && p.lang !== lg) { p.lang = lg; changed = true; }
  if (p.tgGone) { delete p.tgGone; changed = true; }   // қайта жазды: хабарлама жіберуге болады
  if (changed) { playersBaseAt = 0; saveProfile(p); }
  return p;
}

function blockUser(p) {
  p.blocked = true;
  saveProfile(p);
  playersBaseAt = 0;
  const u = users.get(p.id);
  if (u) {
    try { unwatch(u); leaveQueue(u, true); leaveRoom(u, true); clearPInvitesOf(u.id); leaveGame(u); } catch (e) { /* ештеңе етпейді */ }
    send(u, { t: 'blocked' });
    try { if (u.ws) u.ws.close(); } catch (e) { /* жабылып қойған */ }
  }
  tgApi('sendMessage', { chat_id: p.id, text: L10.blocked[langOf(p)] }).catch(() => {});
}
function unblockUser(p) {
  delete p.blocked;
  saveProfile(p);
  playersBaseAt = 0;
  tgApi('sendMessage', { chat_id: p.id, text: L10.unblocked[langOf(p)] }).catch(() => {});
}
function giveVip(p, days, keepRefs) {
  p.vipUntil = Math.max(Date.now(), p.vipUntil || 0) + days * DAY_MS;
  if (!keepRefs) p.refs = [];   // реферал сыйлығында ғана нөлге түседі; админ бергенде сақталады
  saveProfile(p);
  sendMe(p.id);
  tgApi('sendMessage', { chat_id: p.id, text: L10.vip[langOf(p)](days) }).catch(() => {});
}

async function storageLine() {
  if (!UP) return '💾 Сақтау: <b>Durable Object</b> (Upstash қосылмаған)';
  try {
    const out = await upCmd([['HLEN', 'ludo:p']]);
    return `💾 Сақтау: <b>Upstash Redis ✅</b>\n🗂 Redis-тегі профильдер: <b>${out[0].result}</b>` + (upPend.size ? ` (жазылуды күтуде: ${upPend.size})` : '');
  } catch (e) { return '💾 Сақтау: <b>Upstash ⚠️ қате</b>: ' + esc(e && e.message); }
}
async function statsText() {
  const now = Date.now();
  const startToday = Math.floor((now + 5 * 3600000) / DAY_MS) * DAY_MS - 5 * 3600000;   // UTC+5 бойынша «бүгін»
  let total = 0, today = 0, vip = 0, blocked = 0, online = 0;
  for (const p of profiles.values()) {
    if (!realId(p.id)) continue;
    total++;
    if (p.created && p.created >= startToday) today++;
    if (isVip(p)) vip++;
    if (p.blocked) blocked++;
  }
  for (const u of users.values()) if (isOnline(u) && realId(u.id)) online++;
  let live = 0;
  for (const g of games.values()) if (g.winner === null) live++;
  const ag = activeGroups(), open = ag.filter(g => g.username).length;
  const bg = [...groups.values()].filter(g => g.blocked).length;
  return '📊 <b>БОТ СТАТИСТИКАСЫ</b>\n\n'
    + `👥 Қосылған топтар: <b>${ag.length}</b>\n`
    + `🌐 Ашық топтар: <b>${open}</b>\n`
    + `🔒 Жабық топтар: <b>${ag.length - open}</b>\n`
    + `🚫 Блокталған топтар: <b>${bg}</b>\n\n`
    + `🎮 Барлық ойындар: <b>${stats.games}</b>\n`
    + `👥 Топтағы ойындар: <b>${stats.groupGames || 0}</b>\n`
    + `⚔️ Белсенді ойындар: <b>${live}</b>\n\n`
    + `👤 Барлық ойыншылар: <b>${total}</b>\n`
    + `🆕 Бүгін қосылғандар: <b>${today}</b>\n`
    + `🟢 Қазір онлайн: <b>${online}</b>\n`
    + `👑 VIP: <b>${vip}</b>\n`
    + `🚫 Блокталған ойыншылар: <b>${blocked}</b>\n\n`
    + await storageLine();
}


/* ---- Топтар тізімі (бот қосылған топтар) ---- */
const groups = new Map();   // chatId -> { id, title, username, type, added, active, blocked, games }
function saveGroup(g) { dbPut('gr:' + g.id, g); }

// Топтың сілтемесін алады: ашық топ — t.me/username; жабық топ — бот админ болса, шақыру сілтемесі (бір рет алынып сақталады)
async function ensureGroupLink(g) {
  if (!g || g.active === false) return (g && g.link) || '';
  if (g.username) {
    const l = 'https://t.me/' + g.username;
    if (g.link !== l) { g.link = l; saveGroup(g); }
    return g.link;
  }
  if (g.link) return g.link;
  if (g.linkTry && Date.now() - g.linkTry < 10 * 60 * 1000) return '';   // админ емес топтарды жиі қайталап сұрамаймыз
  g.linkTry = Date.now();
  let link = '';
  const c = await tgApi('getChat', { chat_id: g.id }).catch(() => null);
  if (c && c.ok && c.result) link = c.result.invite_link || (c.result.username ? 'https://t.me/' + c.result.username : '');
  if (!link) {
    const r = await tgApi('exportChatInviteLink', { chat_id: g.id }).catch(() => null);
    if (r && r.ok && typeof r.result === 'string') link = r.result;
  }
  if (link) g.link = link;
  saveGroup(g);
  return link;
}
function touchGroup(chat, active) {
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return null;
  const id = String(chat.id);
  let g = groups.get(id), ch = false;
  if (!g) { g = { id, title: '', username: '', type: chat.type, added: Date.now(), active: true, blocked: false, games: 0 }; groups.set(id, g); ch = true; }
  const title = String(chat.title || '').slice(0, 60), un = String(chat.username || '').toLowerCase();
  if (title && title !== g.title) { g.title = title; ch = true; }
  if (un !== (g.username || '')) { g.username = un; ch = true; }
  if (chat.type !== g.type) { g.type = chat.type; ch = true; }
  if (active != null && g.active !== active) { g.active = active; ch = true; }
  if (ch) saveGroup(g);
  return g;
}

/* ---- Админ құқықтары ---- */
const PERMS = [
  ['stats', '📊 Статистика'], ['groups', '👥 Қосылған топтар'], ['games', '🎮 Белсенді ойындар'],
  ['bc_groups', '📣 Топтарға хабарлама'], ['bc_users', '📨 Пайдаланушыларға хабарлама'],
  ['vip', '👑 VIP беру'], ['priv', '🔒 Private беру'], ['block', '⛔ Пайдаланушыны блоктау'],
  ['grpmgmt', '🚫 Топтарды басқару'], ['admins', '👑 Админдерді басқару']
];
const DEFAULT_PERMS = PERMS.map(p => p[0]).filter(k => k !== 'admins');
let adminPerms = {};                                   // adminId -> [рұқсат кілттері]
const can = (id, k) => isMain(id) || (adminIds.includes(String(id)) && (adminPerms[String(id)] || DEFAULT_PERMS).includes(k));
const fmtDate = ts => ts ? new Date(ts + 5 * 3600000).toISOString().slice(0, 10) : '—';

const MAINBTN = [{ text: '🏠 Басты мәзір', callback_data: 'a:menu' }];
const BACK = { inline_keyboard: [MAINBTN] };
const PANEL = '🔐 <b>LUDO BOT ADMIN PANEL</b>\n\nБасқару бөлімін таңдаңыз:';
const adminMenu = id => {
  const btns = [];
  const add = (perm, text, cb) => { if (can(id, perm)) btns.push({ text, callback_data: cb }); };
  add('stats', '📊 Статистика', 'a:stats');
  add('groups', '👥 Топтар', 'a:gl:0');
  add('games', '🎮 Ойындар', 'a:games');
  add('bc_groups', '📣 Топқа хабар', 'a:bcg');
  add('bc_users', '📨 Жекеге хабар', 'a:bc');
  add('vip', '👑 VIP беру', 'a:vip');
  add('priv', '🔒 Private беру', 'a:priv');
  add('block', '⛔ Блоктау', 'a:ub');
  add('grpmgmt', '🚫 Топ басқару', 'a:gm');
  add('admins', '👑 Админдер', 'a:admins');
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));   // әр қатарда 2 батырма
  if (isMain(id)) rows.push([{ text: hourlyList.on ? '⏰ Сағаттық жаңалар: ✅ қосулы' : '⏰ Сағаттық жаңалар: ❌ өшірулі', callback_data: 'a:hl' }]);
  rows.push([{ text: '🔄 Жаңарту', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
};
// Админ чатындағы хабарламаларды есептеп тұрамыз (профильде сақталады), қажетсіз болғанда өшіреміз
function track(chat, mid) {
  const p = profiles.get(String(chat));
  if (!p || !mid) return;
  p.am = p.am || [];
  if (p.am.includes(mid)) return;
  p.am.push(mid);
  if (p.am.length > 40) p.am.shift();
  saveProfile(p);
}
// keep-тен басқа бәрін өшіреді (панель, сұрау, қателер, админ жазған хабарламалар)
async function cleanChat(chat, keep) {
  const p = profiles.get(String(chat));
  if (!p || !p.am || !p.am.length) return;
  const ids = p.am.filter(m => m !== keep);
  p.am = keep && p.am.includes(keep) ? [keep] : [];
  saveProfile(p);
  await Promise.all(ids.map(m => tgApi('deleteMessage', { chat_id: chat, message_id: m }).catch(() => {})));
}
// mid берілсе — сол хабарламаның өзін жаңартады (жаңа хабарлама жібермейді), болмаса жаңа хабарлама жібереді
const say = async (chat, text, kb, mid) => {
  if (mid) {
    const r = await tgApi('editMessageText', { chat_id: chat, message_id: mid, text, parse_mode: 'HTML', reply_markup: kb || undefined }).catch(() => null);
    if (r && (r.ok || /not modified/i.test(r.description || ''))) { track(chat, mid); return r; }
  }
  const r = await tgApi('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', reply_markup: kb || undefined });
  if (r && r.ok && r.result) track(chat, r.result.message_id);
  return r;
};
// Админ панель: ескі панель мен қалған хабарламалардың бәрі өшіріледі, тек бір ғана жаңа панель қалады
const showMenu = async (chat, id, mid, notice) => {
  adminState.delete(String(id));
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '') + PANEL, adminMenu(id), mid);
};

const PAGE_SIZE = 8;
const activeGroups = () => [...groups.values()].filter(g => g.active !== false).sort((a, b) => (b.added || 0) - (a.added || 0));

async function groupsScreen(chat, mid, page, notice) {
  const all = activeGroups(), pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
  page = Math.min(Math.max(0, page | 0), pages - 1);
  const slice = all.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  await Promise.all(slice.map(g => ensureGroupLink(g).catch(() => '')));
  const rows = slice.map((g, i) => {
    const row = [{ text: `${page * PAGE_SIZE + i + 1}. ${g.blocked ? '🚫 ' : ''}${g.title || g.id}`.slice(0, 40), callback_data: 'a:g:' + g.id }];
    if (g.link) row.push({ text: '🔗', url: g.link });
    return row;
  });
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ Алдыңғы', callback_data: 'a:gl:' + (page - 1) });
  if (page < pages - 1) nav.push({ text: 'Келесі ➡️', callback_data: 'a:gl:' + (page + 1) });
  if (nav.length) rows.push(nav);
  rows.push(MAINBTN);
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '') + `👥 <b>ҚОСЫЛҒАН ТОПТАР</b>\n\n📊 Жалпы топ: <b>${all.length}</b>\n📄 Бет: <b>${page + 1}/${pages}</b>` + (all.length ? '' : '\n\nӘзірге топ жоқ.'), { inline_keyboard: rows }, mid);
}

async function groupScreen(chat, mid, from, id, notice) {
  const g = groups.get(String(id));
  if (!g) return groupsScreen(chat, mid, 0, '❗ Топ табылмады.');
  const rows = [];
  const link = await ensureGroupLink(g).catch(() => '');
  if (link) rows.push([{ text: '🔗 Топқа өту', url: link }]);
  if (can(from, 'grpmgmt')) rows.push([g.blocked ? { text: '✅ Блоктан шығару', callback_data: 'a:gu:' + g.id } : { text: '🚫 Топты блоктау', callback_data: 'a:gb:' + g.id }]);
  rows.push([{ text: '⬅️ Топтар тізімі', callback_data: 'a:gl:0' }], MAINBTN);
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '')
    + `👥 <b>${esc(g.title || g.id)}</b>\n\n🆔 <code>${g.id}</code>\n`
    + (g.username ? `🌐 Ашық топ: @${esc(g.username)}\n` : '🔒 Жабық топ\n')
    + (link ? `🔗 Сілтеме: ${esc(link)}\n` : '🔗 Сілтеме: жоқ (ботқа топта админ құқығы және «Шақыру сілтемелері» рұқсаты керек)\n')
    + `🎮 Топтағы ойындар: <b>${g.games || 0}</b>\n📅 Қосылған күні: <b>${fmtDate(g.added)}</b>\n`
    + `🔖 Күйі: ${g.active === false ? '❌ Бот топтан шыққан' : g.blocked ? '🚫 Блокталған' : '✅ Белсенді'}`, { inline_keyboard: rows }, mid);
}

function setGroupBlocked(id, v) {
  const g = groups.get(String(id));
  if (!g) return null;
  g.blocked = v; saveGroup(g);
  if (v) { for (const [k, l] of lobbies) if (l.chat === Number(g.id)) { clearTimeout(l.timer); lobbies.delete(k); } }
  return g;
}

async function gamesScreen(chat, mid) {
  const live = [...games.values()].filter(g => g.winner === null);
  const lines = live.slice(0, 15).map((g, i) => `${i + 1}. ` + g.seats.map(s => `${COLOR_DOT[s.color] || '⚪'} ${esc(s.name)}${s.left ? ' ❌' : ''}`).join(' · ')
    + (g.groupChat ? ` — 👥 ${esc((groups.get(String(g.groupChat)) || {}).title || 'топ')}` : ''));
  await cleanChat(chat, mid);
  return say(chat, `🎮 <b>БЕЛСЕНДІ ОЙЫНДАР</b>\n\n⚔️ Жүріп жатқан ойын: <b>${live.length}</b>\n\n` + (lines.join('\n') || 'Қазір ойын жоқ.'),
    { inline_keyboard: [[{ text: '🔄 Жаңарту', callback_data: 'a:games' }], MAINBTN] }, mid);
}

async function usersBlockScreen(chat, mid, notice) {
  const bl = [...profiles.values()].filter(p => realId(p.id) && p.blocked);
  const rows = [[{ text: '➕ Блоктау', callback_data: 'a:block' }]]
    .concat(bl.slice(0, 30).map(p => [{ text: `🔒 ${p.username ? '@' + p.username : (p.name || '—')} · ${p.id}`.slice(0, 60), callback_data: 'a:uu:' + p.id }]), [MAINBTN]);
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '') + `⛔ <b>ПАЙДАЛАНУШЫНЫ БЛОКТАУ</b>\n\nБлокталғандар: <b>${bl.length}</b>\n\nБлокталған адам Mini App-ты аша алмайды және ботқа жаза алмайды. Блоктан шығару үшін тізімдегі адамды басыңыз.`, { inline_keyboard: rows }, mid);
}

async function groupsManageScreen(chat, mid, notice) {
  const bl = [...groups.values()].filter(g => g.blocked);
  const rows = [[{ text: '➕ Топты блоктау', callback_data: 'a:gadd' }]]
    .concat(bl.slice(0, 30).map(g => [{ text: `🔒 ${g.title || g.id}`.slice(0, 60), callback_data: 'a:g:' + g.id }]), [[{ text: '👥 Барлық топтар', callback_data: 'a:gl:0' }], MAINBTN]);
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '') + `🚫 <b>ТОПТАРДЫ БАСҚАРУ</b>\n\nБлокталған топтар: <b>${bl.length}</b>\n\nБлокталған топта бот жұмыс істемейді. Блоктан шығару үшін тізімдегі топты басыңыз.`, { inline_keyboard: rows }, mid);
}

async function adminsScreen(chat, mid, notice) {
  const rows = [[{ text: '➕ Админ қосу', callback_data: 'a:adm_add' }]];
  for (const i of adminIds) { const p = profiles.get(i); rows.push([{ text: ('👤 ' + (p ? (p.username ? '@' + p.username : p.name) + ' · ' : '') + i).slice(0, 60), callback_data: 'a:ap:' + i }]); }
  rows.push(MAINBTN);
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '') + `👑 <b>АДМИНДЕРДІ БАСҚАРУ</b>\n\n👑 Негізгі админ: <code>${MAIN_ADMIN}</code>\n👥 Қосымша админдер: <b>${adminIds.length}</b>\n\nАдмин қосу немесе тізімнен админді таңдаңыз:`, { inline_keyboard: rows }, mid);
}

async function adminPermScreen(chat, mid, id, notice) {
  if (!adminIds.includes(id)) return adminsScreen(chat, mid, '❗ Мұндай админ жоқ.');
  const perms = adminPerms[id] || DEFAULT_PERMS, p = profiles.get(id);
  const granted = PERMS.filter(([k]) => perms.includes(k)).map(([, t]) => t).join('\n') || 'Рұқсат берілмеген';
  const rows = PERMS.map(([k, t]) => [{ text: (perms.includes(k) ? '✅ ' : '❌ ') + t, callback_data: `a:pt:${id}:${k}` }]);
  rows.push([{ text: '🗑 Админді өшіру', callback_data: 'a:ad:' + id }], [{ text: '⬅️ Админдер тізімі', callback_data: 'a:admins' }]);
  await cleanChat(chat, mid);
  return say(chat, (notice ? notice + '\n\n' : '') + `👤 <b>Админ:</b> ${p ? label(p) : `<code>${id}</code>`}\n\n<b>Берілген рұқсаттар:</b>\n${granted}\n\nРұқсаттарды өзгерту үшін төмендегі батырмаларды басыңыз.`, { inline_keyboard: rows }, mid);
}

// батырма → қажетті рұқсат
const PERM_OF = { stats: 'stats', gl: 'groups', g: 'groups', games: 'games', bcg: 'bc_groups', bcg_go: 'bc_groups', bc: 'bc_users', bc_go: 'bc_users', bc_next: 'bc_users', bc_stop: 'bc_users',
  vip: 'vip', priv: 'priv', ub: 'block', block: 'block', unblock: 'block', uu: 'block', gm: 'grpmgmt', gb: 'grpmgmt', gu: 'grpmgmt', gadd: 'grpmgmt',
  admins: 'admins', adm_add: 'admins', ap: 'admins', pt: 'admins', ad: 'admins' };

async function adminCb(cb) {
  const from = String(cb.from && cb.from.id);
  const chat = cb.message && cb.message.chat && cb.message.chat.id;
  const answer = (text, alert) => tgApi('answerCallbackQuery', Object.assign({ callback_query_id: cb.id }, text ? { text, show_alert: Boolean(alert) } : {})).catch(() => {});
  if (!chat || !isAdmin(from)) return answer();
  const d = String(cb.data || '');
  const parts = d.split(':'), act = parts[1];
  let perm = PERM_OF[act];
  if (act === 'bc_next' || act === 'bc_stop') perm = bcJob && bcJob.toGroups ? 'bc_groups' : 'bc_users';
  if (perm && !can(from, perm)) return answer('🚫 Рұқсат жоқ', true);
  await answer('Дайын!');
  const mid = cb.message.message_id;
  track(chat, mid);
  const ask = (step, text) => { adminState.set(from, { step, panel: mid }); return say(chat, text, BACK, mid); };
  switch (act) {
    case 'menu': return showMenu(chat, from, mid);
    case 'stats': adminState.delete(from); return say(chat, await statsText(), adminMenu(from), mid);
    case 'gl': adminState.delete(from); return groupsScreen(chat, mid, Number(parts[2]) || 0);
    case 'g': return groupScreen(chat, mid, from, parts[2]);
    case 'gb': { const g = setGroupBlocked(parts[2], true); return groupScreen(chat, mid, from, parts[2], g ? '🚫 Топ блокталды.' : '❗ Топ табылмады.'); }
    case 'gu': { const g = setGroupBlocked(parts[2], false); return groupScreen(chat, mid, from, parts[2], g ? '✅ Топ блоктан шығарылды.' : '❗ Топ табылмады.'); }
    case 'games': adminState.delete(from); return gamesScreen(chat, mid);
    case 'bcg': return ask('bcg_content', '📣 <b>Топтарға хабарлама</b>\n\nБарлық топқа жіберілетін хабарламаны жіберіңіз: мәтін, сілтеме немесе сурет (жазуымен).');
    case 'bc': return ask('bc_content', '📨 <b>Пайдаланушыларға хабарлама</b>\n\nБарлық пайдаланушыларға жіберілетін хабарламаны жіберіңіз: мәтін, сілтеме немесе сурет (жазуымен).');
    case 'bc_go': case 'bcg_go': {
      const toGroups = act === 'bcg_go';
      const st = adminState.get(from);
      // жіберілетін хабарламаның ID-і батырманың ішінде (parts[2]) — сервер қайта қосылып, жады тазарса да жұмыс істейді
      const srcMid = Number(parts[2]) || (st && st.step === (toGroups ? 'bcg_confirm' : 'bc_confirm') ? st.mid : 0);
      adminState.delete(from);
      if (!srcMid) return say(chat, '❗ Хабарлама табылмады немесе ескірген. Қайтадан бастаңыз.', BACK, mid);
      if (broadcasting || bcJob) return say(chat, '⏳ Басқа хабарлама жіберіліп жатыр. Күте тұрыңыз немесе алдымен тоқтатыңыз.', { inline_keyboard: [[{ text: '⏹ Тоқтату', callback_data: 'a:bc_stop' }], MAINBTN] }, mid);
      bcJob = { adminChat: chat, fromChat: chat, mid: srcMid, toGroups, ids: bcTargets(toGroups), i: 0, ok: 0, fail: 0, errs: {} };
      if (!bcJob.ids.length) { bcJob = null; return showMenu(chat, from, mid, '❗ Жіберілетін алушы жоқ.'); }
      { const ap = profiles.get(String(chat)); if (ap && ap.am) { ap.am = ap.am.filter(x => x !== srcMid); saveProfile(ap); } }
      return bcRun(chat, mid);
    }
    case 'bc_next': {
      if (broadcasting) return answer('⏳ Жіберіліп жатыр…');
      return bcRun(chat, mid);
    }
    case 'bc_stop': {
      const j = bcJob; bcJob = null; dbPut('cfg:bcjob', null); dropSrc(j);
      return showMenu(chat, from, mid, j ? `⏹ Жіберу тоқтатылды.\n\n📬 Жеткізілді: <b>${j.ok}</b>\n⚠️ Жеткізілмеді: <b>${j.fail}</b>\n⏳ Жіберілмей қалды: <b>${j.ids.length - j.i}</b>` : null);
    }
    case 'hl': {
      if (!isMain(from)) return showMenu(chat, from, mid);
      hourlyList.on = !hourlyList.on; dbPut('cfg:hlist', hourlyList);
      return showMenu(chat, from, mid, hourlyList.on ? '✅ Сағат сайын жаңа қосылғандар тізімі қосылды.' : '⏸ Сағат сайынғы тізім өшірілді.');
    }
    case 'vip': return ask('vip_user', '👑 VIP беру\n\nПайдаланушының <b>ID</b> немесе <b>@username</b> жіберіңіз:');
    case 'priv': return ask('priv_user', '🔒 <b>Private беру</b>\n\nПайдаланушының <b>ID</b> немесе <b>@username</b> жіберіңіз:');
    case 'ub': case 'unblock': adminState.delete(from); return usersBlockScreen(chat, mid);
    case 'block': return ask('block', '⛔ Блоктау\n\nПайдаланушының <b>ID</b> немесе <b>@username</b> жіберіңіз:');
    case 'uu': {
      const p = profiles.get(parts[2]);
      if (p && p.blocked) { unblockUser(p); return usersBlockScreen(chat, mid, `✅ ${label(p)} блоктан шығарылды.`); }
      return usersBlockScreen(chat, mid);
    }
    case 'gm': adminState.delete(from); return groupsManageScreen(chat, mid);
    case 'gadd': return ask('gblock', '🚫 Топты блоктау\n\nТоптың <b>ID</b> нөмірін жіберіңіз (мысалы: <code>-1001234567890</code>). ID-ді «Қосылған топтар» тізімінен табуға болады.');
    case 'admins': adminState.delete(from); return adminsScreen(chat, mid);
    case 'adm_add': return ask('adm_add', '➕ Жаңа админнің Telegram <b>ID</b> нөмірін жіберіңіз:');
    case 'ap': return adminPermScreen(chat, mid, parts[2]);
    case 'pt': {
      const id = parts[2], k = parts[3];
      if (!adminIds.includes(id) || !PERMS.some(p => p[0] === k)) return;
      const cur = new Set(adminPerms[id] || DEFAULT_PERMS);
      if (cur.has(k)) cur.delete(k); else cur.add(k);
      adminPerms[id] = [...cur]; saveCfg();
      return adminPermScreen(chat, mid, id);
    }
    case 'ad': {
      const id = parts[2];
      if (!adminIds.includes(id)) return adminsScreen(chat, mid);
      adminIds = adminIds.filter(i => i !== id); delete adminPerms[id]; saveCfg();
      tgApi('sendMessage', { chat_id: id, text: 'ℹ️ Админ құқығыңыз алынды.' }).catch(() => {});
      return adminsScreen(chat, mid, `✅ <code>${id}</code> админдерден өшірілді.`);
    }
  }
}

// Админнің қадамдық жауабын өңдейді. true қайтарса — хабарлама осында қолданылды.
async function adminMsg(msg) {
  const from = String(msg.from.id), chat = msg.chat.id;
  const st = adminState.get(from);
  if (!st) return false;
  const text = String(msg.text || '').trim();
  const panel = st.panel;
  // админ жазған хабарламаны бірден өшіреміз (тек таратылатын хабарлама қалады: copyMessage үшін керек)
  if (st.step !== 'bc_content' && st.step !== 'bcg_content') tgApi('deleteMessage', { chat_id: chat, message_id: msg.message_id }).catch(() => {});
  const err = async t => { await say(chat, t, BACK, panel); return true; };

  if (st.step === 'bc_content' || st.step === 'bcg_content') {
    const toGroups = st.step === 'bcg_content';
    const n = bcTargets(toGroups).length;
    if (!n) return err(toGroups ? '❗ Белсенді топ жоқ.' : '❗ Жіберілетін пайдаланушы жоқ.');
    st.step = toGroups ? 'bcg_confirm' : 'bc_confirm'; st.chat = chat;
    const lab = await say(chat, '👇 Хабарлама осылай көрінеді.');
    const pr = await tgApi('copyMessage', { chat_id: chat, from_chat_id: chat, message_id: msg.message_id }).catch(() => null);
    if (!pr || !pr.ok || !pr.result) {
      if (lab && lab.ok && lab.result) tgApi('deleteMessage', { chat_id: chat, message_id: lab.result.message_id }).catch(() => {});
      st.step = toGroups ? 'bcg_content' : 'bc_content';
      return err('❗ Бұл хабарлама түрін жіберуге болмайды. Мәтін, сілтеме немесе сурет (жазуымен) жіберіңіз:');
    }
    const pmid = pr.result.message_id;
    track(chat, pmid);
    tgApi('deleteMessage', { chat_id: chat, message_id: msg.message_id }).catch(() => {});   // көшірмеміз бар, түпнұсқа қайталанбасын
    st.mid = pmid;
    await say(chat, `Барлығы <b>${n}</b> ${toGroups ? 'топқа' : 'пайдаланушыға'} жіберілсін бе?`, {
      inline_keyboard: [[{ text: '✅ Жіберу', callback_data: (toGroups ? 'a:bcg_go:' : 'a:bc_go:') + pmid }, { text: '❌ Бас тарту', callback_data: 'a:menu' }]]
    });
    return true;
  }
  if (st.step === 'adm_add' || st.step === 'adm_del') {
    if (!can(from, 'admins')) { adminState.delete(from); return true; }
    if (!/^\d{4,15}$/.test(text)) return err('❗ ID тек сан болуы керек. Қайта жіберіңіз:');
    if (isMain(text)) return err('⭐ Бұл — бас админ, өзгертуге болмайды.');
    let note;
    if (st.step === 'adm_add') {
      if (!adminIds.includes(text)) { adminIds.push(text); adminPerms[text] = DEFAULT_PERMS.slice(); }
      saveCfg();
      tgApi('sendMessage', { chat_id: text, text: '👮 Сізге админ құқығы берілді. Панельді ашу: /admin' }).catch(() => {});
      note = `✅ <code>${text}</code> админ болып қосылды.`;
    } else {
      if (!adminIds.includes(text)) return err('❗ Мұндай админ жоқ. Басқа ID жіберіңіз:');
      adminIds = adminIds.filter(i => i !== text);
      saveCfg();
      tgApi('sendMessage', { chat_id: text, text: 'ℹ️ Админ құқығыңыз алынды.' }).catch(() => {});
      note = `✅ <code>${text}</code> админдерден өшірілді.`;
    }
    adminState.delete(from);
    await adminsScreen(chat, panel, note);
    return true;
  }

  if (st.step === 'gblock') {
    const g = groups.get(text);
    if (!g) return err('❗ Мұндай топ табылмады. ID-ді «Қосылған топтар» тізімінен қарап, қайта жіберіңіз:');
    setGroupBlocked(g.id, true);
    adminState.delete(from);
    await groupsManageScreen(chat, panel, `🚫 «${esc(g.title || g.id)}» тобы блокталды.`);
    return true;
  }

  // қалған қадамдар: пайдаланушыны ID / @username арқылы іздейді
  if (st.step === 'block' || st.step === 'unblock' || st.step === 'vip_user' || st.step === 'priv_user') {
    const p = findUser(text);
    if (!p) return err('❗ Пайдаланушы табылмады (ол ботқа кемінде бір рет кірген болуы керек). ID немесе @username қайта жіберіңіз:');
    if (st.step === 'block') {
      if (isAdmin(p.id)) return err('❗ Админді блоктауға болмайды.');
      blockUser(p);
      adminState.delete(from);
      await usersBlockScreen(chat, panel, `🚫 ${label(p)} блокталды.`);
    } else if (st.step === 'unblock') {
      unblockUser(p);
      adminState.delete(from);
      await usersBlockScreen(chat, panel, `✅ ${label(p)} блоктан шығарылды.`);
    } else if (st.step === 'priv_user') {
      adminState.set(from, { step: 'priv_days', uid: p.id, panel });
      const left = isPriv(p) ? ` Қазір белсенді: ${Math.ceil((p.privUntil - Date.now()) / 86400000)} күн қалды.` : '';
      await say(chat, `🔒 ${label(p)}${left}\n\nНеше күнге Private берілсін? (санды жазыңыз, мысалы: 30; <b>0</b> — Private-ті алып тастау)`, BACK, panel);
    } else {
      adminState.set(from, { step: 'vip_days', uid: p.id, panel });
      await say(chat, `👑 ${label(p)}\n\nНеше күнге VIP берілсін? (санды жазыңыз, мысалы: 7)`, BACK, panel);
    }
    return true;
  }
  if (st.step === 'priv_days') {
    const n = Number(text);
    const p = profiles.get(st.uid);
    if (!Number.isInteger(n) || n < 0 || n > 3650) return err('❗ 0-ден 3650-ге дейінгі бүтін сан жазыңыз:');
    if (!p) { adminState.delete(from); return true; }
    if (n === 0) {
      p.privUntil = 0; saveProfile(p); sendMe(p.id);
      await showMenu(chat, from, panel, `✅ ${label(p)} пайдаланушысынан Private алынып тасталды.`);
      return true;
    }
    p.privUntil = Math.max(Date.now(), p.privUntil || 0) + n * DAY_MS;
    saveProfile(p); sendMe(p.id);
    const lg = typeof langOf === 'function' ? langOf(p) : 'kk';
    const MSG = { kk: `🔒 Сізге ${n} күнге LudoKing Private берілді!`, ru: `🔒 Вам выдан LudoKing Private на ${n} дн.!`, uz: `🔒 Sizga ${n} kunga LudoKing Private berildi!` };
    tgApi('sendMessage', { chat_id: p.id, text: MSG[lg] || MSG.kk }).catch(() => {});
    await showMenu(chat, from, panel, `✅ ${label(p)} пайдаланушысына <b>${n}</b> күнге Private берілді.`);
    return true;
  }
  if (st.step === 'vip_days') {
    const n = Number(text);
    const p = profiles.get(st.uid);
    if (!Number.isInteger(n) || n < 1 || n > 3650) return err('❗ 1-ден 3650-ге дейінгі бүтін сан жазыңыз:');
    if (!p) { adminState.delete(from); return true; }
    giveVip(p, n, true);
    await showMenu(chat, from, panel, `✅ ${label(p)} пайдаланушысына <b>${n}</b> күнге VIP берілді.`);
    return true;
  }
  return false;
}

// Барлығына хабарлама: copyMessage — мәтін, сурет, сілтеме, форматтау бәрі сол күйінде барады.
// Cloudflare тегін жоспарында бір сұранысқа 50 сыртқы шақыру ғана рұқсат, сондықтан хабарлама бөліктермен
// жіберіледі: әр бөліктен кейін Durable Object alarm келесі бөлікті өзі іске қосады (батырма басудың қажеті жоқ). Ақылы жоспарда BC_STEP=900 қойсаңыз, бәрі бірден кетеді.
const BC_STEP = Number(process.env.BC_STEP) || 30;
let bcJob = null;   // { adminChat, fromChat, mid, toGroups, ids, i, ok, fail, errs }

const bcTargets = toGroups => {
  const ids = [];
  if (toGroups) { for (const g of groups.values()) if (g.active !== false && !g.blocked) ids.push(String(g.id)); }
  else for (const p of profiles.values()) if (realId(p.id) && !p.blocked && !p.tgGone) ids.push(String(p.id));
  return ids;
};

// tgApi сияқты, бірақ тоқтап қалмайды (10 сек) және қатені лақтырмай қайтарады
const dropSrc = j => { if (j && j.fromChat && j.mid) tgApi('deleteMessage', { chat_id: j.fromChat, message_id: j.mid }).catch(() => {}); };
async function bcApi(method, data) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 10000);
  try {
    const r = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: ac.signal
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: 'fetch: ' + (e && e.message || e) };
  } finally { clearTimeout(t); }
}

async function bcSendOne(id, j) {
  for (let a = 0; a < 2; a++) {
    const r = await bcApi('copyMessage', { chat_id: id, from_chat_id: j.fromChat, message_id: j.mid });
    if (r && r.ok) return { ok: true };
    if (r && r.error_code === 429 && a === 0) {
      const w = (r.parameters && r.parameters.retry_after) || 3;
      if (w > 15) return { ok: false, desc: '429 retry_after ' + w, stop: true };
      await sleep(w * 1000 + 200);
      continue;
    }
    const desc = (r && r.description) || 'жауап жоқ';
    return { ok: false, desc, stop: /too many subrequests/i.test(desc) };
  }
  return { ok: false, desc: '429' };
}

async function bcRun(adminChat, panelMid) {
  const j = bcJob;
  if (!j) return showMenu(adminChat, adminChat, panelMid, '❗ Жіберілетін хабарлама табылмады.');
  if (panelMid) j.panel = panelMid;
  broadcasting = true;
  let stopped = false;
  try {
    const end = Math.min(j.i + BC_STEP, j.ids.length);
    for (; j.i < end; j.i++) {
      const id = j.ids[j.i];
      const r = await bcSendOne(id, j);
      if (r.stop) { stopped = true; j.errs[r.desc] = (j.errs[r.desc] || 0) + 1; break; }   // осы бөлікте шектеу бітті: қайталап жібереміз
      if (r.ok) j.ok++;
      else {
        j.fail++;
        const key = String(r.desc || '').slice(0, 80);
        j.errs[key] = (j.errs[key] || 0) + 1;
        if (j.toGroups) { if (/kicked|not found|not a member|deactivated/i.test(r.desc || '')) { const gr = groups.get(id); if (gr) { gr.active = false; saveGroup(gr); } } }
        else if (/blocked by the user|deactivated|chat not found|can't initiate|forbidden/i.test(r.desc || '')) {   // ботты бұғаттаған: келесіде қайта жібермейміз
          const p = profiles.get(id); if (p) { p.tgGone = true; saveProfile(p); }
        }
      }
      await sleep(40);
    }
  } catch (e) {
    console.error('broadcast:', e && e.message);
  } finally { broadcasting = false; }
  dbPut('cfg:bcjob', j.i >= j.ids.length ? null : j);
  const left = j.ids.length - j.i;
  const errTxt = Object.entries(j.errs).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `• ${esc(k)} — ${n}`).join('\n');
  const stat = `📬 Жеткізілді: <b>${j.ok}</b>\n⚠️ Жеткізілмеді: <b>${j.fail}</b>` + (errTxt ? `\n\n<b>Себептері:</b>\n${errTxt}` : '');
  if (left > 0) {
    let auto = false;
    if (CF.setAlarm) { try { await CF.setAlarm(1500); auto = true; } catch (e) { console.error('alarm:', e && e.message); } }
    const rows = auto ? [] : [[{ text: `▶️ Жалғастыру (қалды: ${left})`, callback_data: 'a:bc_next' }]];
    rows.push([{ text: '⏹ Тоқтату', callback_data: 'a:bc_stop' }]);
    const r = await say(adminChat, `📤 <b>Жіберу жүріп жатыр:</b> ${j.i} / ${j.ids.length}\n\n${stat}\n\n` + (auto ? '⏳ Қалғаны автоматты түрде жіберіледі. Ештеңе басудың қажеті жоқ.' : 'Келесі бөлікті жіберу үшін «Жалғастыру» басыңыз.'), { inline_keyboard: rows }, panelMid);
    if (r && r.ok && r.result && r.result.message_id) j.panel = r.result.message_id;
    return r;
  }
  bcJob = null; dropSrc(j);
  return showMenu(adminChat, adminChat, panelMid, `✅ Хабарлама жіберілді.\n\n${stat}`);
}

// Durable Object alarm шақырады (cf/worker.js): келесі бөлікті автоматты жібереді
async function bcAlarm() {
  const j = bcJob;
  if (!j || broadcasting) return;
  try { await bcRun(j.adminChat, j.panel); }
  catch (e) {
    console.error('bc alarm:', e && e.message);
    j.retries = (j.retries || 0) + 1;
    if (bcJob === j && j.retries < 5 && CF.setAlarm) { try { await CF.setAlarm(5000); } catch (e2) { /* соңы */ } }
  }
}
CF.onAlarm = bcAlarm;

/* ================= Топ: /play, /language, нәтижелер ================= */

const LOBBY_TTL = 2 * 60 * 1000;                  // 2 минутта ойын басталмаса, тіркеу жабылып хабарлама өшеді
const lobbies = new Map();                        // lid -> { lid, chat, host, players:[{id,name}], mid, timer }  (бір топта бірнеше тіркеу бола алады)
let lobbySeq = 0;
const findLobby = (chat, mid) => { for (const l of lobbies.values()) if (l.chat === chat && l.mid === mid) return l; return null; };
const lobbyOfUser = (id, chat) => { for (const l of lobbies.values()) if ((chat === undefined || l.chat === chat) && l.players.some(p => p.id === id)) return l; return null; };
const COLOR_DOT = ['🔴', '🟢', '🟡', '🔵'];        // ludo.js ішіндегі түс реті (0,1,2,3)
const MEDALS = ['🥇', '🥈', '🥉', '4️⃣'];
const groupLang = new Map();                      // chatId -> 'kk' | 'ru' | 'uz'

const GT = {
  kk: {
    welcome: me => `🎲 <b>Сәлем, достар!</b>\n\nМен — @${me}, топта бірге Лудо ойнауға арналған ботпын!\n\nОйынды бастау үшін:\n\n🎮 /play — жаңа ойын ашу\n\nДостарыңды жинап, ойынға қосыл да, жеңіске жет! 🏆\n\nКөңілді ойын тілеймін! 🍀\n\nТіл: /language\nРейтинг: /reyting`,
    title: '🎲 <b>Тіркеу жүріп жатыр</b>',
    hint: (m, max) => `<i>${max} ойыншы жиналса ойын өзі басталады. Бұрын бастау үшін ${m} «Бастау» батырмасын басады.</i>`,
    join: '🎲 Қосылу', start: '▶️ Бастау', joined: 'Қосылдыңыз ✅', already: 'Сіз тіркелгенсіз ✅', inOther: 'Сіз қазір басқа ойында тұрсыз',
    full: 'Орын қалмады', notHost: 'Ойынды тек тіркеуді ашқан адам бастай алады', need2: 'Кемінде 2 ойыншы керек', gone: 'Бұл тіркеу аяқталған',
    inGame: m => `ℹ️ ${m}, сіз қазір ойында тұрсыз.`,
    expired: '⌛ Тіркеу уақыты аяқталды. Қайта бастау: /play',
    noStart: '⚠️ Ойын басталмады: ойыншы жеткіліксіз. Қайта бастау: /play',
    started: '🎮 <b>Ойын басталды!</b>', enterHint: '👇 Ойынға кіріңіз!', enter: '🎲 Ойынға кіру',
    result: '🏆 <b>Ойын аяқталды! Нәтижелер:</b>',
    onlyGroup: 'Бұл команда топта жұмыс істейді. Ботты топқа қосып, /play жазыңыз.',
    langPrompt: '🌐 Топ тілін таңдаңыз:', langSet: '✅ Топ тілі қойылды: Қазақша', onlyAdmins: '🚫 Тілді тек топ админдері өзгерте алады.',
    ratingTitle: '🏆 <b>Топ рейтингі — ТОП 10</b>', ratingEmpty: 'Рейтинг әзірге бос. Ойнап, ұпай жина: /play', pts: 'ұпай',
    cmdPlay: 'Ойын бастау', cmdLang: 'Тілді өзгерту', cmdRating: 'Топ рейтингі'
  },
  ru: {
    welcome: me => `🎲 <b>Привет, друзья!</b>\n\nЯ — @${me}, бот для игры в Лудо в группе!\n\nЧтобы начать игру:\n\n🎮 /play — открыть новую игру\n\nСоберите друзей, присоединяйтесь к игре и добейтесь победы! 🏆\n\nПриятной игры! 🍀\n\nЯзык: /language\nРейтинг: /reyting`,
    title: '🎲 <b>Идёт регистрация</b>',
    hint: (m, max) => `<i>Когда соберутся ${max} игрока, игра начнётся сама. Чтобы начать раньше, ${m} нажимает «Начать».</i>`,
    join: '🎲 Присоединиться', start: '▶️ Начать', joined: 'Вы присоединились ✅', already: 'Вы уже зарегистрированы ✅', inOther: 'Вы сейчас в другой игре',
    full: 'Мест нет', notHost: 'Начать игру может только тот, кто открыл регистрацию', need2: 'Нужно минимум 2 игрока', gone: 'Эта регистрация завершена',
    inGame: m => `ℹ️ ${m}, вы уже в игре.`,
    expired: '⌛ Время регистрации истекло. Начать заново: /play',
    noStart: '⚠️ Игра не началась: недостаточно игроков. Начать заново: /play',
    started: '🎮 <b>Игра началась!</b>', enterHint: '👇 Заходите в игру!', enter: '🎲 Войти в игру',
    result: '🏆 <b>Игра окончена! Результаты:</b>',
    onlyGroup: 'Эта команда работает в группе. Добавьте бота в группу и напишите /play.',
    langPrompt: '🌐 Выберите язык группы:', langSet: '✅ Язык группы установлен: Русский', onlyAdmins: '🚫 Язык могут менять только админы группы.',
    ratingTitle: '🏆 <b>Рейтинг группы — ТОП 10</b>', ratingEmpty: 'Рейтинг пока пуст. Играй и набирай очки: /play', pts: 'очк.',
    cmdPlay: 'Начать игру', cmdLang: 'Сменить язык', cmdRating: 'Рейтинг группы'
  },
  uz: {
    welcome: me => `🎲 <b>Salom, do‘stlar!</b>\n\nMen — @${me}, guruhda birga Ludo o‘ynash uchun botman!\n\nO‘yinni boshlash uchun:\n\n🎮 /play — yangi o‘yin ochish\n\nDo‘stlaringni yig‘ib, o‘yinga qo‘shil va g‘alaba qozon! 🏆\n\nOmad tilayman! 🍀\n\nTil: /language\nReyting: /reyting`,
    title: '🎲 <b>Ro‘yxatdan o‘tish davom etmoqda</b>',
    hint: (m, max) => `<i>${max} o‘yinchi yig‘ilsa, o‘yin o‘zi boshlanadi. Oldinroq boshlash uchun ${m} «Boshlash» tugmasini bosadi.</i>`,
    join: '🎲 Qo‘shilish', start: '▶️ Boshlash', joined: 'Qo‘shildingiz ✅', already: 'Siz ro‘yxatdasiz ✅', inOther: 'Siz hozir boshqa o‘yindasiz',
    full: 'Joy qolmadi', notHost: 'O‘yinni faqat ro‘yxatni ochgan kishi boshlay oladi', need2: 'Kamida 2 o‘yinchi kerak', gone: 'Bu ro‘yxat yakunlangan',
    inGame: m => `ℹ️ ${m}, siz hozir o‘yindasiz.`,
    expired: '⌛ Ro‘yxat vaqti tugadi. Qayta boshlash: /play',
    noStart: '⚠️ O‘yin boshlanmadi: o‘yinchi yetarli emas. Qayta boshlash: /play',
    started: '🎮 <b>O‘yin boshlandi!</b>', enterHint: '👇 O‘yinga kiring!', enter: '🎲 O‘yinga kirish',
    result: '🏆 <b>O‘yin tugadi! Natijalar:</b>',
    onlyGroup: 'Bu buyruq guruhda ishlaydi. Botni guruhga qo‘shib, /play deb yozing.',
    langPrompt: '🌐 Guruh tilini tanlang:', langSet: '✅ Guruh tili o‘rnatildi: O‘zbekcha', onlyAdmins: '🚫 Tilni faqat guruh adminlari o‘zgartira oladi.',
    ratingTitle: '🏆 <b>Guruh reytingi — TOP 10</b>', ratingEmpty: 'Reyting hozircha bo‘sh. O‘ynab, ball to‘pla: /play', pts: 'ball',
    cmdPlay: 'O‘yin boshlash', cmdLang: 'Tilni o‘zgartirish', cmdRating: 'Guruh reytingi'
  }
};
/* ---- Режим мәтіндері: Стандарт / Рандом / Команда ---- */
const GT_MODE = {
  kk: {
    modePick: '🎮 <b>Ойын режимін таңдаңыз:</b>', mStd: '👤 Стандарт', mRnd: '🎲 Рандом', mTeam: '👥 Команда',
    modeName: { std: '👤 Стандарт', random: '🎲 Рандом', team: '👥 Команда' }, modeLine: n => `Режим: ${n}`,
    teamA: 'A команда', teamB: 'B команда', joinA: 'A командасына қосылу', joinB: 'B командасына қосылу',
    notPicker: 'Режимді тек /play жазған адам таңдай алады', teamFull: 'Бұл команда толы',
    teamHint: '<i>4 ойыншы (2 + 2) жиналса, ойын өзі басталады.</i>',
    rndNote: '🎲 Рандом: тастар тақтада кездейсоқ орналасқан.', teamNote: '👥 Серіктестер қарама-қарсы отырады: 🔴🟡 — A, 🟢🔵 — B.',
    teamWon: l => `🏆 <b>${l} командасы жеңді!</b>`,
    cmdExit: 'Тіркеуден шығу', exitOk: n => `↩️ ${n} тіркеуден шықты.`, exitNone: 'Сіз тіркеуде жоқсыз.', exitClosed: '🚫 Тіркеу жабылды: ешкім қалмады.'
  },
  ru: {
    modePick: '🎮 <b>Выберите режим игры:</b>', mStd: '👤 Стандарт', mRnd: '🎲 Рандом', mTeam: '👥 Команда',
    modeName: { std: '👤 Стандарт', random: '🎲 Рандом', team: '👥 Команда' }, modeLine: n => `Режим: ${n}`,
    teamA: 'Команда A', teamB: 'Команда B', joinA: 'Вступить в команду A', joinB: 'Вступить в команду B',
    notPicker: 'Режим выбирает только тот, кто написал /play', teamFull: 'Эта команда заполнена',
    teamHint: '<i>Когда соберутся 4 игрока (2 + 2), игра начнётся сама.</i>',
    rndNote: '🎲 Рандом: фишки расставлены на поле случайно.', teamNote: '👥 Партнёры сидят напротив: 🔴🟡 — A, 🟢🔵 — B.',
    teamWon: l => `🏆 <b>Команда ${l} победила!</b>`,
    cmdExit: 'Выйти из регистрации', exitOk: n => `↩️ ${n} вышел(а) из регистрации.`, exitNone: 'Вы не в регистрации.', exitClosed: '🚫 Регистрация закрыта: никого не осталось.'
  },
  uz: {
    modePick: '🎮 <b>O‘yin rejimini tanlang:</b>', mStd: '👤 Standart', mRnd: '🎲 Random', mTeam: '👥 Komanda',
    modeName: { std: '👤 Standart', random: '🎲 Random', team: '👥 Komanda' }, modeLine: n => `Rejim: ${n}`,
    teamA: 'A komanda', teamB: 'B komanda', joinA: 'A komandaga qo‘shilish', joinB: 'B komandaga qo‘shilish',
    notPicker: 'Rejimni faqat /play yozgan odam tanlaydi', teamFull: 'Bu komanda to‘lgan',
    teamHint: '<i>4 o‘yinchi (2 + 2) yig‘ilsa, o‘yin o‘zi boshlanadi.</i>',
    rndNote: '🎲 Random: toshlar taxtada tasodifiy joylashgan.', teamNote: '👥 Sheriklar qarama-qarshi o‘tiradi: 🔴🟡 — A, 🟢🔵 — B.',
    teamWon: l => `🏆 <b>${l} komandasi g‘alaba qozondi!</b>`,
    cmdExit: 'Ro‘yxatdan chiqish', exitOk: n => `↩️ ${n} ro‘yxatdan chiqdi.`, exitNone: 'Siz ro‘yxatda emassiz.', exitClosed: '🚫 Ro‘yxat yopildi: hech kim qolmadi.'
  }
};
Object.keys(GT_MODE).forEach(l => Object.assign(GT[l], GT_MODE[l]));
const T = chat => GT[groupLang.get(String(chat))] || GT.kk;
const cmdSynced = new Set();                       // командалар мәзірі жаңартылған топтар (процесс бойынша бір рет)
const syncGroupCmds = chat => {
  if (cmdSynced.has(String(chat))) return;
  cmdSynced.add(String(chat));
  tgApi('setMyCommands', { commands: groupCmds(groupLang.get(String(chat)) || 'kk'), scope: { type: 'chat', chat_id: chat } }).catch(() => {});
};
const groupCmds = c => [{ command: 'play', description: GT[c].cmdPlay }, { command: 'exit', description: GT[c].cmdExit }, { command: 'reyting', description: GT[c].cmdRating }, { command: 'language', description: GT[c].cmdLang }];

const mention = p => `<a href="tg://user?id=${p.id}">${esc(p.name)}</a>`;
const nameOf = f => ([f.first_name, f.last_name].filter(Boolean).join(' ') || f.username || 'Player').slice(0, 40);
const gameLink = () => BOT_USERNAME
  ? `https://t.me/${BOT_USERNAME}${MINI_APP_SHORT ? '/' + MINI_APP_SHORT : ''}?startapp=play`
  : MINI_APP_URL;

/* ---- Бот топқа қосылғанда ---- */
const ADDED_TEXT = 'Ludo Kingti qosqanıńız ushın raxmet! 🎲\nMatch ushın /play, reytingti koriw ushin /reyting\n\ntil: /language';
async function onBotAdded(mc) {
  const chat = mc && mc.chat;
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return;
  const was = mc.old_chat_member && mc.old_chat_member.status, now = mc.new_chat_member && mc.new_chat_member.status;
  const gr = touchGroup(chat, ['member', 'administrator'].includes(now));
  if (gr && now === 'administrator') ensureGroupLink(gr).catch(() => {});   // бот админ болған сәтте жабық топтың сілтемесін алып сақтаймыз
  if (!['member', 'administrator'].includes(now) || !['left', 'kicked', undefined].includes(was)) return;
  if (gr && gr.blocked) return;
  syncGroupCmds(chat.id);
  await tgApi('sendMessage', { chat_id: chat.id, text: ADDED_TEXT });
}

/* ---- /language: топ тілін тек топ админдері өзгертеді ---- */
async function isGroupAdmin(chat, uid) {
  const r = await tgApi('getChatMember', { chat_id: chat, user_id: uid }).catch(() => null);
  return Boolean(r && r.ok && r.result && ['creator', 'administrator'].includes(r.result.status));
}

async function openGroupLang(msg) {
  const chat = msg.chat.id, t = T(chat);
  const anon = msg.sender_chat && String(msg.sender_chat.id) === String(chat);   // жасырын админ
  if (!(anon || await isGroupAdmin(chat, msg.from.id))) {
    await tgApi('sendMessage', { chat_id: chat, text: t.onlyAdmins });
    return;
  }
  await tgApi('sendMessage', { chat_id: chat, text: t.langPrompt, reply_markup: { inline_keyboard: LANGS.map(([c, n]) => [{ text: n, callback_data: 'gl:' + c }]) } });
}

async function groupLangCb(cb) {
  const chat = cb.message && cb.message.chat && cb.message.chat.id;
  const code = String(cb.data || '').slice(3);
  const answer = (text, alert) => tgApi('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: Boolean(alert) }).catch(() => {});
  if (!chat || !GT[code]) return answer();
  if (!(await isGroupAdmin(chat, cb.from.id))) return answer(T(chat).onlyAdmins, true);
  await answer();
  groupLang.set(String(chat), code);
  dbPut('g:' + chat, { lang: code });
  tgApi('deleteMessage', { chat_id: chat, message_id: cb.message.message_id }).catch(() => {});
  tgApi('sendMessage', { chat_id: chat, text: GT[code].langSet }).catch(() => {});
  tgApi('setMyCommands', { commands: groupCmds(code), scope: { type: 'chat', chat_id: chat } }).catch(() => {});
}

/* ---- Тіркеу ---- */
function lobbyText(l) {
  const t = T(l.chat), mode = l.mode || 'std';
  const host = l.players.find(p => p.id === l.host) || l.players[0];
  let body;
  if (mode === 'team') {
    const row = tm => l.players.filter(p => l.teams[p.id] === tm).map(p => `👤 ${mention(p)}`).join('\n');
    body = `<b>${t.teamA}:</b>\n${row(0)}\n\n<b>${t.teamB}:</b>\n${row(1)}\n\n👥 ${l.players.length}/4\n${t.teamHint}`;
  } else {
    body = l.players.map((p, i) => `${i + 1}. ${mention(p)}`).join('\n') + `\n\n👥 ${l.players.length}/${MAX_PLAYERS}\n` + t.hint(mention(host), MAX_PLAYERS);
  }
  return t.title + '\n' + t.modeLine(t.modeName[mode]) + '\n\n' + body;
}
const lobbyKb = l => (l.mode === 'team'
  ? { inline_keyboard: [[{ text: T(l.chat).joinA, callback_data: 'pt:a' }], [{ text: T(l.chat).joinB, callback_data: 'pt:b' }]] }
  : { inline_keyboard: [[{ text: T(l.chat).join, callback_data: 'p:j' }, { text: T(l.chat).start, callback_data: 'p:s' }]] });

async function postLobby(l) {
  const r = await tgApi('sendMessage', { chat_id: l.chat, text: lobbyText(l), parse_mode: 'HTML', reply_markup: lobbyKb(l) });
  if (r && r.ok && r.result) { l.mid = r.result.message_id; tmpAdd(l.chat, l.mid); }
  else console.error('lobby send:', r && r.description);
  return r;
}

// /play — топта тіркеу ашады (тіркеу бар болса, оны чаттың төменіне қайта шығарады)
async function openLobby(chat, from) {
  const id = String(from.id), t = T(chat);
  const bu = touchBotUser(from);
  if (bu && bu.blocked && !isAdmin(id)) return;
  if (activeGame(users.get(id))) {
    await tgApi('sendMessage', { chat_id: chat, text: t.inGame(mention({ id, name: nameOf(from) })), parse_mode: 'HTML' });
    return;
  }
  const mine = lobbyOfUser(id);                      // ойыншы өз тіркеуінде тұр ма
  if (mine && mine.chat !== chat) {
    await tgApi('sendMessage', { chat_id: chat, text: t.inGame(mention({ id, name: nameOf(from) })), parse_mode: 'HTML' });
    return;
  }
  if (mine) {                                        // өз тіркеуі бар: оны чаттың төменіне қайта шығарамыз (таймер қайта қосылмайды)
    tgApi('deleteMessage', { chat_id: chat, message_id: mine.mid }).catch(() => {});
    await postLobby(mine);
    return;
  }
  return openModePick(chat, from);                   // әр адам өз тіркеуін аша алады: алдымен режим таңдалады
}

const modePicks = new Map();          // 'chatId:userId' -> { key, chat, host, mid, timer }
const pkKey = (chat, uid) => chat + ':' + uid;
async function openModePick(chat, from) {
  const t = T(chat);
  const key = pkKey(chat, from.id);
  const old = modePicks.get(key);
  if (old) { clearTimeout(old.timer); tgApi('deleteMessage', { chat_id: chat, message_id: old.mid }).catch(() => {}); }
  const pk = { key, chat, host: String(from.id), mid: 0, timer: null };
  modePicks.set(key, pk);
  const r = await tgApi('sendMessage', {
    chat_id: chat, parse_mode: 'HTML', text: t.modePick,
    reply_markup: { inline_keyboard: [[{ text: t.mStd, callback_data: 'pm:s' }], [{ text: t.mRnd, callback_data: 'pm:r' }], [{ text: t.mTeam, callback_data: 'pm:t' }]] }
  });
  if (r && r.ok && r.result) { pk.mid = r.result.message_id; tmpAdd(chat, pk.mid); }
  pk.timer = setTimeout(() => {
    if (modePicks.get(key) !== pk) return;
    modePicks.delete(key);
    tgApi('deleteMessage', { chat_id: chat, message_id: pk.mid }).catch(() => {});
  }, LOBBY_TTL);
}

// /exit: тіркеуде тұрған ойыншы шығып кете алады; ешкім қалмаса, тіркеу бірден жабылады
async function exitLobby(msg) {
  const chat = msg.chat.id, t = T(chat), id = String(msg.from.id);
  const who = mention({ id, name: nameOf(msg.from) });
  const say = text => tgApi('sendMessage', { chat_id: chat, parse_mode: 'HTML', text }).catch(() => {});
  const l = lobbyOfUser(id, chat);
  if (!l) {
    const pk = modePicks.get(pkKey(chat, id));            // режим таңдауды ашқан адам шықса, таңдау жабылады
    if (pk) {
      clearTimeout(pk.timer); modePicks.delete(pk.key);
      tgApi('deleteMessage', { chat_id: chat, message_id: pk.mid }).catch(() => {});
      return say(t.exitOk(who));
    }
    return say(t.exitNone);
  }
  if (!l.players.some(p => p.id === id)) return say(t.exitNone);
  l.players = l.players.filter(p => p.id !== id);
  if (l.teams) delete l.teams[id];
  if (!l.players.length) {
    lobbies.delete(l.lid); clearTimeout(l.timer);
    tgApi('deleteMessage', { chat_id: chat, message_id: l.mid }).catch(() => {});
    return say(t.exitClosed);
  }
  if (l.host === id) l.host = l.players[0].id;
  say(t.exitOk(who));
  tgApi('editMessageText', { chat_id: chat, message_id: l.mid, text: lobbyText(l), parse_mode: 'HTML', reply_markup: lobbyKb(l) }).catch(() => {});
}

async function modeCb(cb) {
  const chat = cb.message && cb.message.chat && cb.message.chat.id, t = T(chat);
  const answer = (text, alert) => tgApi('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: Boolean(alert) }).catch(() => {});
  const pk = chat && [...modePicks.values()].find(x => x.chat === chat && x.mid === cb.message.message_id);
  if (!pk) { if (chat && cb.message) tgApi('deleteMessage', { chat_id: chat, message_id: cb.message.message_id }).catch(() => {}); return answer(t.gone, true); }
  const id = String(cb.from.id);
  if (id !== pk.host) return answer(t.notPicker, true);
  const bu = touchBotUser(cb.from);
  if (bu && bu.blocked && !isAdmin(id)) return answer();
  const mode = { s: 'std', r: 'random', t: 'team' }[String(cb.data).slice(3)];
  if (!mode) return answer();
  if (activeGame(users.get(id)) || inOtherLobby(id, null)) return answer(t.inOther, true);
  await answer();
  modePicks.delete(pk.key); clearTimeout(pk.timer);
  tgApi('deleteMessage', { chat_id: chat, message_id: pk.mid }).catch(() => {});
  const l = { lid: String(++lobbySeq), chat, host: id, players: [{ id, name: nameOf(cb.from) }], mode, teams: { [id]: 0 }, mid: 0, timer: null };
  l.timer = setTimeout(() => expireLobby(l), LOBBY_TTL);
  lobbies.set(l.lid, l);
  await postLobby(l);
}

function expireLobby(l) {
  if (lobbies.get(l.lid) !== l) return;
  lobbies.delete(l.lid);
  // тіркеу хабарламасы өшіріледі (өшпесе, орнына «уақыт аяқталды» деп жазылады)
  tgApi('deleteMessage', { chat_id: l.chat, message_id: l.mid })
    .then(r => { if (!r || !r.ok) return tgApi('editMessageText', { chat_id: l.chat, message_id: l.mid, text: T(l.chat).expired }); })
    .catch(() => {});
}

// Ойыншы басқа топтың тіркеуінде тұр ма
function inOtherLobby(id, cur) {
  for (const l of lobbies.values()) if (l !== cur && l.players.some(p => p.id === id)) return true;
  return false;
}

async function launchLobby(l) {
  const chat = l.chat, t = T(chat);
  if (lobbies.get(l.lid) !== l) return;
  const list = [], busy = [];
  for (const p of l.players) {
    let u = users.get(p.id);
    if (!u) { u = { id: p.id, game: null, ws: null, name: p.name, avatar: null, username: '' }; users.set(p.id, u); }
    else if (!u.name) u.name = p.name;
    if (activeGame(u)) { busy.push(p.id); continue; }       // басқа ойындағы адам қосылмайды
    list.push(u);
  }
  if (list.length < 2) {                                    // жеткілікті ойыншы жоқ: тіркеу жабылмайды, бос емес адамдар шығарылады
    l.players = l.players.filter(p => !busy.includes(p.id));
    if (l.teams) busy.forEach(id => { delete l.teams[id]; });
    if (!l.players.length) { lobbies.delete(l.lid); clearTimeout(l.timer); tgApi('deleteMessage', { chat_id: chat, message_id: l.mid }).catch(() => {}); }
    else tgApi('editMessageText', { chat_id: chat, message_id: l.mid, text: lobbyText(l), parse_mode: 'HTML', reply_markup: lobbyKb(l) }).catch(() => {});
    await tgApi('sendMessage', { chat_id: chat, text: t.noStart }).catch(() => {});
    return;
  }
  lobbies.delete(l.lid);                                   // қайталап басылмауы үшін бірден өшіреміз
  clearTimeout(l.timer);
  tgApi('deleteMessage', { chat_id: chat, message_id: l.mid }).catch(() => {});   // алдыңғы хабарлама өшеді
  const mode = l.mode || 'std';
  let g = null;
  try { g = startGame(list, false, mode === 'team' ? { mode, teams: l.teams } : { mode }); }
  catch (e) { console.error('startGame:', e && e.message); }
  if (!g) {                                                // ойын басталмаса, тіркеуді қайта қоямыз (адамдар жоғалмайды)
    lobbies.set(l.lid, l);
    l.timer = setTimeout(() => expireLobby(l), LOBBY_TTL);
    await postLobby(l);
    await tgApi('sendMessage', { chat_id: chat, text: t.noStart }).catch(() => {});
    return;
  }
  g.groupChat = chat;                                     // ойын біткенде нәтиже осы топқа жарияланады
  const row = s => `${COLOR_DOT[s.color] || '⚪'} ${mention({ id: s.uid, name: s.name })}`;
  let lines;
  if (mode === 'team') lines = [`<b>${t.teamA}:</b>`, ...g.seats.filter(s => s.team === 0).map(row), '', `<b>${t.teamB}:</b>`, ...g.seats.filter(s => s.team === 1).map(row), '', t.teamNote];
  else lines = g.seats.map(row).concat(mode === 'random' ? ['', t.rndNote] : []);
  const sr = await tgApi('sendMessage', {
    chat_id: chat, parse_mode: 'HTML',
    text: t.started + '\n' + t.modeLine(t.modeName[mode]) + '\n\n' + lines.join('\n') + '\n\n' + t.enterHint,
    reply_markup: { inline_keyboard: [[{ text: t.enter, url: gameLink() }]] }
  });
  if (sr && sr.ok && sr.result) { g.startMid = sr.result.message_id; tmpAdd(chat, g.startMid); }   // ойын біткенде осы хабарлама өшеді
}

// «Ойын басталды / Ойынға кіру» хабарламасын өшіреді (бір рет)
function dropStartMsg(g) {
  if (!g.groupChat || !g.startMid || g.startDropped) return;
  g.startDropped = true;
  tgApi('deleteMessage', { chat_id: g.groupChat, message_id: g.startMid }).catch(() => {});
}

async function lobbyCb(cb) {
  const chat = cb.message && cb.message.chat && cb.message.chat.id, t = T(chat);
  const answer = (text, alert) => tgApi('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: Boolean(alert) }).catch(() => {});
  const l = chat && findLobby(chat, cb.message.message_id);
  if (!l) { if (chat && cb.message) tgApi('deleteMessage', { chat_id: chat, message_id: cb.message.message_id }).catch(() => {}); return answer(t.gone, true); }   // ескірген хабарлама өзі өшеді
  const from = cb.from, id = String(from.id);
  const bu = touchBotUser(from);
  if (bu && bu.blocked && !isAdmin(id)) return answer();

  if (cb.data === 'p:j') {
    if (l.players.some(p => p.id === id)) return answer(t.already);
    if (activeGame(users.get(id)) || inOtherLobby(id, l)) return answer(t.inOther, true);   // ойын біткенше немесе өзі шыққанша басқа ойынға қосыла алмайды
    if (l.players.length >= MAX_PLAYERS) return answer(t.full, true);
    l.players.push({ id, name: nameOf(from) });
    await answer(t.joined);
    if (l.players.length >= MAX_PLAYERS) return launchLobby(l);   // 4 адам болса бірден басталады
    return tgApi('editMessageText', { chat_id: chat, message_id: l.mid, text: lobbyText(l), parse_mode: 'HTML', reply_markup: lobbyKb(l) }).catch(() => {});
  }
  if (cb.data === 'p:s') {
    if (id !== l.host) return answer(t.notHost, true);
    if (l.players.length < 2) return answer(t.need2, true);
    await answer();
    return launchLobby(l);
  }
  if (cb.data === 'pt:a' || cb.data === 'pt:b') {
    if (l.mode !== 'team') return answer();
    const tm = cb.data === 'pt:a' ? 0 : 1, prev = l.teams[id];
    if (prev === tm) return answer(t.already);
    if (prev === undefined && (activeGame(users.get(id)) || inOtherLobby(id, l))) return answer(t.inOther, true);
    if (Object.values(l.teams).filter(x => x === tm).length >= 2) return answer(t.teamFull, true);
    if (prev === undefined) l.players.push({ id, name: nameOf(from) });
    l.teams[id] = tm;
    await answer(t.joined);
    if (l.players.length >= 4) return launchLobby(l);
    return tgApi('editMessageText', { chat_id: chat, message_id: l.mid, text: lobbyText(l), parse_mode: 'HTML', reply_markup: lobbyKb(l) }).catch(() => {});
  }
  return answer();
}

/* ---- Топ рейтингі: 1-орын +20, 2-орын +10, 3-орын +5, шығып кеткен/4-орын 0 ---- */
const PLACE_PTS = [20, 10, 5, 0];
const ratings = new Map();                        // chatId -> { userId: { n: аты, p: ұпай } }  (ұпай қай топта жиналғанын сақтайды)
const rosters = new Map();                        // chatId -> { userId: аты }  (топта көрінген адамдар)

function rosterAdd(chat, user) {
  if (!user || user.is_bot) return;
  const key = String(chat), id = String(user.id);
  const r = rosters.get(key) || {};
  if (r[id] !== undefined) return;
  r[id] = nameOf(user);
  rosters.set(key, r);
  dbPut('ro:' + key, r);
}

// Ойыншының барлық топтардағы жалпы ұпайы: қай топқа кірсе де, сол ұпайымен көрінеді
function totalPoints() {
  const m = new Map();
  for (const r of ratings.values()) {
    for (const [id, e] of Object.entries(r)) {
      const x = m.get(id) || { p: 0, n: e.n };
      x.p += e.p || 0; x.n = e.n || x.n;
      m.set(id, x);
    }
  }
  return m;
}

function awardPoints(g) {
  const key = String(g.groupChat);
  const r = ratings.get(key) || {};
  for (const s of g.seats) {
    if (s.place == null) continue;                // ойыннан шығып кетсе ұпай берілмейді
    const pts = g.mode === 'team' ? (s.place === 1 ? 15 : 0) : (PLACE_PTS[s.place - 1] || 0);   // команда: жеңген команданың әр мүшесіне +15
    const e = r[s.uid] || { n: s.name, p: 0 };
    e.n = s.name; e.p += pts;
    r[s.uid] = e;
  }
  ratings.set(key, r);
  dbPut('r:' + key, r);
}

const ratingMsgs = new Map();                      // chatId -> соңғы рейтинг хабарламасының id-і

// Ойыншы қазір топта тұр ма (шығып кетсе/шығарылса — жоқ). Анықтай алмасақ, жасырмаймыз.
async function isChatMember(chat, uid) {
  const r = await tgApi('getChatMember', { chat_id: chat, user_id: uid }).catch(() => null);
  if (!r || !r.ok || !r.result) return true;
  const st = r.result.status;
  if (st === 'left' || st === 'kicked') return false;
  if (st === 'restricted' && r.result.is_member === false) return false;
  return true;
}

async function showRating(chat) {
  const t = T(chat), key = String(chat);
  const prev = ratingMsgs.get(key);                 // алдыңғы рейтинг өшеді, жаңасы жіберіледі
  if (prev) { ratingMsgs.delete(key); tgApi('deleteMessage', { chat_id: chat, message_id: prev }).catch(() => {}); }
  const tot = totalPoints();
  const ids = new Set([...Object.keys(rosters.get(key) || {}), ...Object.keys(ratings.get(key) || {})]);   // осы топтағы адамдар
  const cand = [...ids].map(id => [id, tot.get(id)]).filter(([, e]) => e && e.p > 0).sort((a, b) => b[1].p - a[1].p).slice(0, 40);
  const inChat = await Promise.all(cand.map(([id]) => isChatMember(chat, id)));   // топтан шыққандар көрінбейді; қайта кірсе, ұпайы қайта шығады
  const top = cand.filter((_, i) => inChat[i]).slice(0, 10);
  let res;
  if (!top.length) {
    res = await tgApi('sendMessage', { chat_id: chat, text: t.ratingEmpty });
  } else {
    const lines = top.map(([id, e], i) => `${MEDALS[i] && i < 3 ? MEDALS[i] : (i + 1) + '.'} ${mention({ id, name: e.n })} — <b>${e.p}</b> ${t.pts}`);
    res = await tgApi('sendMessage', { chat_id: chat, parse_mode: 'HTML', text: t.ratingTitle + '\n\n' + lines.join('\n') });
  }
  if (res && res.ok && res.result) ratingMsgs.set(key, res.result.message_id);
  return res;
}

/* ---- Ойын біткенде топқа нәтиже: 🥇🥈🥉4️⃣, шығып кеткендерге ❌ (ұпайсыз) ---- */
function postGroupResults(g) {
  if (!g.groupChat || g.posted) return;
  g.posted = true;
  stats.groupGames = (stats.groupGames || 0) + 1; saveStats();
  const grp = groups.get(String(g.groupChat));
  if (grp) { grp.games = (grp.games || 0) + 1; saveGroup(grp); }
  try { awardPoints(g); } catch (e) { console.error('rating:', e && e.message); }
  const who = s => mention({ id: s.uid, name: s.name });
  const placed = g.seats.filter(s => s.place != null).sort((a, b) => a.place - b.place);
  const out = g.seats.filter(s => s.place == null);
  const pts = s => PLACE_PTS[s.place - 1] || 0;
  const lines = placed.map(s => `${MEDALS[s.place - 1] || '🏅'} ${who(s)} <b>+${pts(s)}</b>`).concat(out.map(s => `❌ ${who(s)} <b>+0</b>`));
  dropStartMsg(g);
  let text = T(g.groupChat).result + '\n\n' + lines.join('\n');
  if (g.mode === 'team' && g.winTeam != null) {
    const tt = T(g.groupChat), row = s => `${COLOR_DOT[s.color] || '⚪'} ${who(s)}`;
    text = tt.result + '\n\n' + tt.teamWon(g.winTeam === 0 ? 'A' : 'B') + '\n'
      + g.seats.filter(s => s.team === g.winTeam).map(s => row(s) + ' <b>+15</b>').join('\n') + '\n\n'
      + g.seats.filter(s => s.team !== g.winTeam).map(s => '▫️ ' + row(s) + ' <b>+0</b>').join('\n');
  }
  const plain = text.replace(/<[^>]+>/g, '');
  tgApi('sendMessage', { chat_id: g.groupChat, parse_mode: 'HTML', text })
    .then(r => {
      if (r && r.ok) return;
      console.error('Нәтиже жіберілмеді:', r && r.description);
      return tgApi('sendMessage', { chat_id: g.groupChat, text: plain });   // HTML қате болса, қарапайым мәтінмен жібереміз
    })
    .catch(e => console.error('Нәтиже қатесі:', e && e.message));
}

/* ================= Апталық рейтинг: тек кездейсоқ ойын, ТОП 30, 1/2/3-орынға VIP =================
   Апта дүйсенбі 00:00-де (UTC+5) нөлден басталады. Өткен аптаның ТОП 3-і: 7 / 4 / 3 күн VIP. */
const RK_TZ = 5 * 3600000, RK_DAY = 86400000, RK_WEEK = 7 * RK_DAY;
const RK_PRIZE = [7, 4, 3];                          // 1/2/3-орын: VIP күні
const RK_TOP = 30;                                   // рейтингте көрсетілетін ойыншы саны
const RK_MIN_MOVES = 8;                              // жүріс осыдан аз болса ұпай берілмейді (ойын бастап, бірден шығып кету арқылы ұпай алмау үшін)
const RK_DAILY_MAX = 25;                             // бір күнде ұпай беретін ойын саны (шектеу)
const RK_PTS = { 2: [10, 0], 3: [15, 6, 0], 4: [20, 10, 5, 0] };   // ойыншы санына қарай орын ұпайы
let rkState = { week: null };
let rkCache = {};
const rkWeekIdx = (t = Date.now()) => Math.floor((t + RK_TZ - 4 * RK_DAY) / RK_WEEK);
const rkWeekEnd = (idx = rkWeekIdx()) => (idx + 1) * RK_WEEK + 4 * RK_DAY - RK_TZ;

function rkTop(kind, week, limit) {
  const out = [];
  for (const p of profiles.values()) {
    const pts = kind === 'all' ? (p.rkAll || 0) : (p.rkWeek === week ? (p.rkPts || 0) : 0);
    if (pts > 0 && !p.blocked) out.push({ id: p.id, name: p.name, avatar: p.avatar || null, vip: isVip(p), pts, at: kind === 'all' ? (p.rkAllAt || 0) : (p.rkAt || 0) });
  }
  out.sort((a, b) => b.pts - a.pts || a.at - b.at);   // тең болса, ұпайға бұрын жеткен жоғары
  return limit ? out.slice(0, limit) : out;
}

const RK_MSG = {
  kk: (pl, d) => `🏆 Апталық рейтингте ${pl}-орын алдыңыз!\n\n👑 Сізге ${d} күнге VIP берілді. Құттықтаймыз!`,
  uz: (pl, d) => `🏆 Haftalik reytingda ${pl}-o‘rinni oldingiz!\n\n👑 Sizga ${d} kunlik VIP berildi. Tabriklaymiz!`,
  ru: (pl, d) => `🏆 Вы заняли ${pl}-е место в недельном рейтинге!\n\n👑 Вам выдан VIP на ${d} дн. Поздравляем!`
};
function rkGiveVip(p, place, days) {
  p.vipUntil = Math.max(Date.now(), p.vipUntil || 0) + days * RK_DAY;   // рефералдарды тиімейміз
  saveProfile(p);
  sendMe(p.id);
  const f = RK_MSG[langOf(p)] || RK_MSG.kk;
  tgApi('sendMessage', { chat_id: p.id, text: f(place, days) }).catch(() => {});
}

// Апта ауысты ма? Ауысса: өткен аптаның ТОП 3-іне VIP береміз (бір рет)
function rkRoll() {
  const cur = rkWeekIdx();
  if (rkState.week === cur) return;
  const prev = rkState.week;
  const top = prev == null ? [] : rkTop('wk', prev, 3);
  rkState.week = cur;
  rkState.last = top.map((e, i) => ({ id: e.id, name: e.name, pts: e.pts, days: RK_PRIZE[i] }));
  dbPut('cfg:rk', rkState);                          // алдымен сақтаймыз: екі рет берілмесін
  rkCache = {};
  top.forEach((e, i) => { const p = profiles.get(e.id); if (p) rkGiveVip(p, i + 1, RK_PRIZE[i]); });
}

// Ойын біткенде орын бойынша ұпай (тек кездейсоқ ойын: g.ranked)
function awardRating(g) {
  rkRoll();
  const table = RK_PTS[g.seats.length];
  if (!table || (g.moveSeq || 0) < RK_MIN_MOVES) return;
  const now = Date.now(), week = rkWeekIdx(now), day = Math.floor((now + RK_TZ) / RK_DAY);
  g.seats.forEach(s => {
    s.pts = 0;
    const p = profiles.get(s.uid);
    if (!p || s.place == null) return;               // ойыннан шығып кетсе ұпай жоқ
    let pts = table[s.place - 1] || 0;
    if (!pts) return;
    if (p.rkDay !== day) { p.rkDay = day; p.rkDayN = 0; }
    if (p.rkDayN >= RK_DAILY_MAX) return;
    p.rkDayN++;
    if (p.rkWeek !== week) { p.rkWeek = week; p.rkPts = 0; }
    p.rkPts += pts; p.rkAt = now;
    p.rkAll = (p.rkAll || 0) + pts; p.rkAllAt = now;
    s.pts = pts;
    saveProfile(p);
  });
  rkCache = {};
}

function sendRank(u, tab) {
  rkRoll();
  const week = rkWeekIdx();
  let c = rkCache[tab];
  if (!c || Date.now() - c.at > 15000) c = rkCache[tab] = { at: Date.now(), all: rkTop(tab, week, 0) };
  const idx = c.all.findIndex(e => e.id === u.id);
  const p = profiles.get(u.id);
  const myPts = !p ? 0 : tab === 'all' ? (p.rkAll || 0) : (p.rkWeek === week ? (p.rkPts || 0) : 0);
  send(u, { t: 'rank', tab, prize: RK_PRIZE, left: Math.max(0, rkWeekEnd(week) - Date.now()), total: c.all.length,
    list: c.all.slice(0, RK_TOP).map(e => ({ id: e.id, name: e.name, avatar: e.avatar, vip: e.vip, pts: e.pts })),
    me: { pos: idx >= 0 ? idx + 1 : 0, pts: myPts } });
}

// /debug?key=... : өшіп-қосылу журналы. Кілт: DEBUG_KEY айнымалысы (болмаса осы жердегі кілт)
const DEBUG_KEY = process.env.DEBUG_KEY || 'ludo-73f19e860b7b6107';
function upTop() {
  const pre = {}; let top = [];
  for (const [k, n] of upKeyN) { const p = k.split(':')[0]; pre[p] = (pre[p] || 0) + n; if (p !== 'p') top.push([k, n]); }
  top.sort((a, b) => b[1] - a[1]); top = top.slice(0, 8);
  const pk = Array.from(upKeyN).filter(([k]) => k.startsWith('p:')).sort((a, b) => b[1] - a[1])[0];
  return Object.keys(pre).map(p => `${p}: ${pre[p]}`).join(' · ') + (top.length ? '<br>Көп жазылған кілттер: ' + top.map(([k, n]) => `${k}=${n}`).join(', ') : '') + (pk ? `<br>Ең көп жазылған профиль: ${pk[0]}=${pk[1]}` : '');
}
function debugPage() {
  const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const tm = ms => ms ? new Date(ms + 5 * 3600000).toISOString().replace('T', ' ').slice(0, 19) : '—';   // Қазақстан: UTC+5
  const dur = ms => { const m = Math.round(ms / 60000); return m < 1 ? '<1 мин' : m < 120 ? m + ' мин' : (m / 60).toFixed(1) + ' сағ'; };
  const rows = bootLog.slice().reverse().map(e => {
    const ic = e.t === 'start' ? '🟢 Қосылды' : e.t === 'stop' ? '🔴 Өшті' : '💥 Құлады';
    const ex = e.t === 'start' ? (e.down ? `үзіліс: ${dur(e.down)}` + (e.on !== undefined ? ` · соңғы жүктеме: онлайн ${e.on}, ойын ${e.g}, жұмыс ${dur((e.up || 0) * 1000)}` : '') + (e.rss ? ` · жад: ${e.rss} MB` : '') : '') : `жұмыс: ${dur((e.up || 0) * 1000)} · жад: ${e.rss || 0} MB`;
    return `<tr><td>${tm(e.at)}</td><td>${ic}</td><td>${esc(e.why)}${ex ? '<br><small>' + esc(ex) + '</small>' : ''}</td></tr>`;
  }).join('');
  const errs = errRing.slice().reverse().map(e => `<tr><td>${tm(e.at)}</td><td>${esc(e.m)}</td></tr>`).join('');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ludo debug</title>
<style>body{font:14px system-ui;background:#111;color:#eee;margin:12px}table{border-collapse:collapse;width:100%;margin-bottom:18px}td{border-bottom:1px solid #333;padding:6px 4px;vertical-align:top}small{color:#aaa}h3{color:#f5c542;margin:14px 0 6px}</style>
<h3>Қазір</h3>
<div>Қосылған: ${tm(bootAt)} (жұмыс ${dur(Date.now() - bootAt)})<br>Жад: ${rssMb()} MB · профиль: ${profiles.size} · онлайн: ${users.size} · ойын: ${games.size} · сақтау: ${UP ? 'Upstash' : 'Durable Object'}<br>Уақыт: Қазақстан (UTC+5)</div>
<h3>Upstash жазу (қосылғаннан бері)</h3>
<div>Барлығы: <b>${upCmdN}</b> команда · күтіп тұрғаны: ${upPend.size}<br>${upTop()}</div>
<h3>Өшіп-қосылу журналы</h3><table>${rows || '<tr><td>әзірше жазба жоқ</td></tr>'}</table>
<h3>Соңғы қателер (бот қайта қосылса тазаланады)</h3><table>${errs || '<tr><td>қате жоқ</td></tr>'}</table>`;
}

const server = http.createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (req.method === 'POST' && path === '/telegram-webhook') {
    if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) { res.writeHead(403); return res.end('forbidden'); }
    let body = '';
    for await (const c of req) body += c;
    try { await handleUpdate(JSON.parse(body)); } catch (e) { console.error('webhook:', e && e.message); }
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  if (path === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (path === '/debug') {
    const key = new URL(req.url, 'http://x').searchParams.get('key') || '';
    if (!DEBUG_KEY || key !== DEBUG_KEY) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('debug v3: кілт дұрыс емес (wrong key)'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(debugPage());
  }
  res.writeHead(404);
  res.end('not found');
});

loadProfiles().then(restoreGames).finally(() => server.listen(3000, () => { setupTelegram(); }));

module.exports = { handle, users, games, rooms, profiles };
