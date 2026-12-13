// ManaLedger relay: reads Magic card prices from 401 Games and Face to Face Games
// (both Shopify stores) and returns them to the app. Browsers can't read those
// stores directly from another site, so this small Cloudflare Worker does it.
//
// GET /price?store=401|f2f&name=Arcbound%20Ravager
//   -> { store, name, listings: [{ title, url, foil, variants: [{ cond, price, available }] }] }
// GET /health -> { ok: true, db: true|false }
// POST /sync (Authorization: Bearer <SYNC_KEY>) { decks: [...] } -> { decks: [...] }
//   Saves your decks in a Cloudflare D1 database so phone and computer stay in sync.
//   Needs a D1 database bound as DB and a secret named SYNC_KEY (see README.md).
// GET /meta?format=modern -> { archetypes: [{ name, share, winRate, lists: [...] }], ... }
//   Recent tournament archetypes and decklists from TopDeck.gg. Needs a secret named TOPDECK_KEY.

// Bump when the app needs new relay features; the app warns when the deployed relay is older.
const RELAY_VERSION = 5;

const STORES = {
  '401': { host: 'https://store.401games.ca', name: '401 Games' },
  f2f: { host: 'https://facetofacegames.com', name: 'Face to Face Games' },
};

// Sites allowed to call this relay. Add your own domain here if you host the app elsewhere.
const ALLOWED_ORIGINS = ['https://leylinetech.github.io'];
const allowed = o => ALLOWED_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

const CACHE_SECONDS = 3600; // prices are cached for an hour

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const cors = allowed(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
      : { Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (url.pathname === '/sync') {
      if (req.method !== 'POST') return json({ error: 'POST only' }, cors, 405);
      return sync(req, env, cors);
    }
    if (req.method !== 'GET') return json({ error: 'GET only' }, cors, 405);
    if (url.pathname === '/health') return json({ ok: true, version: RELAY_VERSION, stores: Object.keys(STORES), db: !!(env.DB && env.SYNC_KEY), meta: !!env.TOPDECK_KEY }, cors);
    if (url.pathname === '/meta') return meta(url, env, ctx, cors);
    if (url.pathname !== '/price') return json({ error: 'Not found' }, cors, 404);

    const key = url.searchParams.get('store');
    const store = STORES[key];
    const name = (url.searchParams.get('name') || '').trim().slice(0, 150);
    if (!store || !name) return json({ error: 'store and name are required' }, cors, 400);

    const cacheKey = new Request(`https://relay.cache/price?store=${key}&name=${encodeURIComponent(name.toLowerCase())}`);
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) return json(await hit.json(), { ...cors, 'X-Cache': 'HIT' });

    let result;
    try {
      result = { store: key, name, ...(await lookup(store.host, name, fetchStore)) };
    } catch (e) {
      return json({ store: key, name, error: String(e.message || e), listings: [] }, cors, 502);
    }
    ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(result), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` },
    })));
    return json(result, cors);
  },
};

function json(data, headers = {}, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function fetchStore(url) {
  return fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'ManaLedger/1.0 (personal price lookup)' },
    cf: { cacheTtl: 900 },
  });
}

// ---- meta decks (TopDeck.gg) ----

const META_FORMATS = { standard: 'Standard', pioneer: 'Pioneer', modern: 'Modern', legacy: 'Legacy', vintage: 'Vintage', pauper: 'Pauper' };

async function meta(url, env, ctx, cors) {
  if (!env.TOPDECK_KEY) return json({ error: 'Meta decks are not set up on this relay (no TOPDECK_KEY)' }, cors, 501);
  const fmt = META_FORMATS[(url.searchParams.get('format') || '').toLowerCase()];
  if (!fmt) return json({ error: 'Unknown format' }, cors, 400);
  const days = Math.min(90, Math.max(7, parseInt(url.searchParams.get('days')) || 60));
  const cacheKey = new Request(`https://relay.cache/meta?format=${fmt}&days=${days}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return json(await hit.json(), { ...cors, 'X-Cache': 'HIT' });

  // TopDeck allows 5 of these searches a minute, so results are cached for 6 hours per format.
  const r = await fetch('https://topdeck.gg/api/v2/tournaments', {
    method: 'POST',
    headers: { Authorization: env.TOPDECK_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ game: 'Magic: The Gathering', format: fmt, last: days, participantMin: 4, columns: ['name', 'decklist', 'wins', 'losses', 'draws'] }),
  });
  if (r.status === 401 || r.status === 403) return json({ error: 'TopDeck.gg rejected the API key' }, cors, 502);
  if (r.status === 429) return json({ error: 'TopDeck.gg is busy, try again in a minute' }, cors, 503);
  if (!r.ok) return json({ error: `TopDeck.gg returned ${r.status}` }, cors, 502);
  const events = await r.json().catch(() => []);
  const result = aggregateMeta(fmt, days, Array.isArray(events) ? events : []);
  ctx.waitUntil(cache_put(cacheKey, result, 6 * 3600));
  return json(result, cors);
}

function cache_put(key, data, seconds) {
  return caches.default.put(key, new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${seconds}` },
  }));
}

// A standings row's deck: structured deckObj when present, otherwise the decklist text.
function parseTopdeckDeck(row) {
  const out = [];
  const obj = row.deckObj;
  if (obj && typeof obj === 'object') {
    for (const [section, board] of [['Mainboard', 'main'], ['Sideboard', 'side']]) {
      const sec = obj[section];
      if (!sec || typeof sec !== 'object') continue;
      for (const [name, v] of Object.entries(sec)) {
        const qty = typeof v === 'number' ? v : Number(v && (v.count ?? v.quantity ?? v.qty));
        if (name && qty > 0) out.push({ name: String(name).slice(0, 150), qty: Math.min(99, Math.floor(qty)), board });
      }
    }
    if (out.length) return out;
  }
  const text = typeof row.decklist === 'string' ? row.decklist : '';
  if (!text || /^https?:\/\//i.test(text.trim())) return [];
  let board = 'main';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const head = line.replace(/^~+|~+$/g, '').replace(/[:\s]*\(?\d*\)?\s*$/, '').trim().toLowerCase();
    if (/^~~/.test(line) || /^(main(board|deck)?|deck|sideboard|side board|commanders?|companion)$/.test(head)) {
      board = /side/.test(head) ? 'side' : /commander|companion/.test(head) ? 'skip' : 'main';
      continue;
    }
    if (board === 'skip') continue;
    const m = line.match(/^(\d+)\s*x?\s+(.+)$/i);
    if (!m) continue;
    const name = m[2].replace(/\s+\([A-Za-z0-9]{2,6}\)(\s+\S+)?\s*$/, '').trim();
    if (name) out.push({ name: name.slice(0, 150), qty: Math.min(99, +m[1]), board });
  }
  return out;
}

function aggregateMeta(format, days, events) {
  const byArch = new Map();
  let players = 0, decks = 0;
  for (const ev of events) {
    for (const row of ev.standings || []) {
      players++;
      const name = String(row.archetype || '').trim();
      if (!name || /^(unknown|other|n\/a)$/i.test(name)) continue;
      const cards = parseTopdeckDeck(row);
      const mainCount = cards.filter(c => c.board === 'main').reduce((s, c) => s + c.qty, 0);
      if (mainCount < 40) continue;
      decks++;
      const a = byArch.get(name) || { name, count: 0, wins: 0, losses: 0, draws: 0, lists: [] };
      a.count++;
      a.wins += +row.wins || 0; a.losses += +row.losses || 0; a.draws += +row.draws || 0;
      a.lists.push({
        player: String(row.name || '').slice(0, 60),
        event: String(ev.tournamentName || '').slice(0, 100),
        tid: ev.TID || '',
        date: +ev.startDate || 0,
        wins: +row.wins || 0, losses: +row.losses || 0, draws: +row.draws || 0,
        cards,
      });
      byArch.set(name, a);
    }
  }
  const archetypes = [...byArch.values()].map(a => {
    // best records first, newest first among equals
    a.lists.sort((x, y) => ((y.wins - y.losses) - (x.wins - x.losses)) || (y.date - x.date));
    const games = a.wins + a.losses + a.draws;
    return { name: a.name, count: a.count, share: decks ? a.count / decks : 0, winRate: games ? a.wins / games : null, lists: a.lists.slice(0, 3) };
  }).sort((x, y) => y.count - x.count).slice(0, 30);
  return { format, days, events: events.length, players, decks, archetypes, source: 'TopDeck.gg', at: Date.now() };
}

// ---- deck sync (D1) ----

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS decks (
    id TEXT PRIMARY KEY,
    data TEXT,
    updated INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
  )`).run();
  schemaReady = true;
}

// Compare keys without leaking timing.
function sameKey(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

const DECK_FORMATS = ['standard', 'pioneer', 'modern', 'legacy', 'vintage', 'pauper', 'commander', 'premodern', 'other'];

const CONDS = ['NM', 'LP', 'MP', 'HP', 'DMG'];
const LANGS = ['en', 'ja', 'de', 'fr', 'it', 'es', 'pt', 'ko', 'ru', 'zhs', 'zht', 'ph'];

function cleanDeck(d) {
  const boards = ['main', 'side', 'maybe'];
  return {
    id: String(d.id),
    name: String(d.name || 'Untitled').slice(0, 80),
    game: 'mtg',
    status: d.status === 'owned' ? 'owned' : 'planning',
    format: DECK_FORMATS.includes(d.format) ? d.format : '',
    cards: (Array.isArray(d.cards) ? d.cards : []).slice(0, 10000).filter(c => c && c.name).map(c => {
      const card = {
        name: String(c.name).slice(0, 150),
        qty: Math.max(1, Math.min(999, parseInt(c.qty) || 1)),
        foil: !!c.foil,
        board: boards.includes(c.board) ? c.board : 'main',
      };
      // optional details: printing (set + collector number), condition, language
      if (/^[a-z0-9]{2,8}$/i.test(c.set || '') && /^[\w\-★]{1,12}$/.test(c.cn || '')) { card.set = String(c.set).toLowerCase(); card.cn = String(c.cn); }
      if (CONDS.includes(c.cond) && c.cond !== 'NM') card.cond = c.cond;
      if (LANGS.includes(c.lang) && c.lang !== 'en') card.lang = c.lang;
      return card;
    }),
    created: Number(d.created) || Date.now(),
  };
}

async function sync(req, env, cors) {
  if (!env.DB || !env.SYNC_KEY) return json({ error: 'Deck sync is not set up on this relay' }, cors, 501);
  const auth = req.headers.get('Authorization') || '';
  if (!sameKey(auth, `Bearer ${env.SYNC_KEY}`)) return json({ error: 'Wrong sync key' }, cors, 401);
  const body = await req.json().catch(() => null);
  const incoming = Array.isArray(body?.decks) ? body.decks : null;
  if (!incoming) return json({ error: 'Expected { decks: [...] }' }, cors, 400);
  if (incoming.length > 1000) return json({ error: 'Too many decks' }, cors, 413);

  await ensureSchema(env.DB);
  const known = new Map(((await env.DB.prepare('SELECT id, updated FROM decks').all()).results || []).map(r => [r.id, r.updated]));

  // Newest change wins, per deck. Deleted decks are kept as markers so other devices delete them too.
  const writes = [];
  for (const d of incoming) {
    if (!d || typeof d.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(d.id)) continue;
    const updated = Number(d.updated) || 0;
    if (known.has(d.id) && known.get(d.id) >= updated) continue;
    const deleted = d.deleted ? 1 : 0;
    const data = deleted ? null : JSON.stringify(cleanDeck(d));
    writes.push(env.DB.prepare(
      'INSERT INTO decks (id, data, updated, deleted) VALUES (?1, ?2, ?3, ?4) ' +
      'ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated, deleted = excluded.deleted'
    ).bind(d.id, data, updated, deleted));
  }
  if (writes.length) await env.DB.batch(writes);

  const rows = (await env.DB.prepare('SELECT id, data, updated, deleted FROM decks ORDER BY updated DESC').all()).results || [];
  const decks = rows.map(r => r.deleted
    ? { id: r.id, updated: r.updated, deleted: true }
    : { ...JSON.parse(r.data), id: r.id, updated: r.updated });
  return json({ decks, saved: writes.length, at: Date.now() }, cors);
}

// ---- lookup (pure: also runs in a browser for testing, with host = '' and window.fetch) ----

const fold = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[’‘`]/g, "'").replace(/\s+/g, ' ').trim();
const norm = s => fold(s).toLowerCase();

function isMatch(title, name) {
  const t = norm(title), n = norm(name.split(' // ')[0]);
  if (!t.startsWith(n)) return false;
  const rest = t.slice(n.length);
  return rest === '' || /^( \(| \[| - | \/\/|,)/.test(rest);
}

// Magic singles only: skip sealed product and other games' singles.
function isSingle(type) {
  const t = (type || '').toLowerCase();
  return t.includes('single') && !/pok[eé]mon|yu-?gi|lorcana|one piece|flesh and blood|digimon|star wars/.test(t);
}

async function search(host, query, front, get) {
  const q = new URLSearchParams({
    q: query,
    'resources[type]': 'product',
    'resources[limit]': '10',
    'resources[options][unavailable_products]': 'last',
  });
  const r = await get(`${host}/search/suggest.json?${q}`);
  if (!r.ok) throw new Error(`Store search returned ${r.status}`);
  const d = await r.json();
  return (d.resources?.results?.products || []).filter(p => isMatch(p.title, front) && isSingle(p.type));
}

async function lookup(host, name, get) {
  const front = name.split(' // ')[0].replace(/"/g, '');
  // An exact-phrase search finds the card far more reliably; fall back to a loose search.
  let products = await search(host, `"${front}"`, front, get);
  if (!products.length) products = await search(host, front, front, get);
  products = products.slice(0, 8);
  const listings = await Promise.all(products.map(async p => {
    const path = p.url.split('?')[0];
    try {
      const pr = await get(`${host}${path}.js`);
      if (!pr.ok) throw 0;
      const full = await pr.json();
      return {
        title: full.title,
        url: `${host || ''}${path}`,
        foil: /\bfoil\b/i.test(full.title) && !/non-foil/i.test(full.title),
        variants: (full.variants || []).map(v => ({ cond: v.title, price: v.price / 100, available: !!v.available })),
      };
    } catch {
      // fall back to the search result's own price range
      return {
        title: p.title,
        url: `${host || ''}${path}`,
        foil: /\bfoil\b/i.test(p.title) && !/non-foil/i.test(p.title),
        variants: [{ cond: 'Any', price: +p.price, available: !!p.available }],
      };
    }
  }));
  return { listings };
}
