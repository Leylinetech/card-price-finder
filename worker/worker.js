// Card Price Finder relay: reads card prices from 401 Games and Face to Face Games
// (both Shopify stores) and returns them to the app. Browsers can't read those
// stores directly from another site, so this small Cloudflare Worker does it.
//
// GET /price?store=401|f2f&name=Arcbound%20Ravager&game=mtg|pkm
//   -> { store, name, listings: [{ title, url, foil, variants: [{ cond, price, available }] }] }
// GET /health -> { ok: true, db: true|false }
// POST /sync (Authorization: Bearer <SYNC_KEY>) { decks: [...] } -> { decks: [...] }
//   Saves your decks in a Cloudflare D1 database so phone and computer stay in sync.
//   Needs a D1 database bound as DB and a secret named SYNC_KEY (see README.md).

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
    if (url.pathname === '/health') return json({ ok: true, stores: Object.keys(STORES), db: !!(env.DB && env.SYNC_KEY) }, cors);
    if (url.pathname !== '/price') return json({ error: 'Not found' }, cors, 404);

    const key = url.searchParams.get('store');
    const store = STORES[key];
    const name = (url.searchParams.get('name') || '').trim().slice(0, 150);
    const game = url.searchParams.get('game') === 'pkm' ? 'pkm' : 'mtg';
    if (!store || !name) return json({ error: 'store and name are required' }, cors, 400);

    const cacheKey = new Request(`https://relay.cache/price?store=${key}&game=${game}&name=${encodeURIComponent(name.toLowerCase())}`);
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) return json(await hit.json(), { ...cors, 'X-Cache': 'HIT' });

    let result;
    try {
      result = { store: key, name, ...(await lookup(store.host, name, game, fetchStore)) };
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
    headers: { Accept: 'application/json', 'User-Agent': 'CardPriceFinder/1.0 (personal price lookup)' },
    cf: { cacheTtl: 900 },
  });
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

function cleanDeck(d) {
  const boards = ['main', 'side', 'maybe'];
  return {
    id: String(d.id),
    name: String(d.name || 'Untitled').slice(0, 80),
    game: d.game === 'pkm' ? 'pkm' : 'mtg',
    status: d.status === 'owned' ? 'owned' : 'planning',
    cards: (Array.isArray(d.cards) ? d.cards : []).slice(0, 500).filter(c => c && c.name).map(c => ({
      name: String(c.name).slice(0, 150),
      qty: Math.max(1, Math.min(999, parseInt(c.qty) || 1)),
      foil: !!c.foil,
      board: boards.includes(c.board) ? c.board : 'main',
    })),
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

const fold = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[’‘`]/g, "'").replace(/\s+/g, ' ').trim();
const norm = s => fold(s).toLowerCase();

// Pokémon names are case-sensitive at the end ("Charizard ex" and "Charizard EX" are different cards).
function isMatch(title, name, game) {
  const f = game === 'pkm' ? fold : norm;
  const t = f(title), n = f(name.split(' // ')[0]);
  if (!t.startsWith(n)) return false;
  const rest = t.slice(n.length);
  return rest === '' || /^( \(| \[| - | \/\/|,)/.test(rest);
}

function isSingle(type, game) {
  const t = (type || '').toLowerCase();
  if (!t.includes('single')) return false;
  if (game === 'pkm' && t.includes('magic')) return false;
  if (game === 'mtg' && t.includes('pok')) return false;
  return true;
}

async function search(host, query, front, game, get) {
  const q = new URLSearchParams({
    q: query,
    'resources[type]': 'product',
    'resources[limit]': '10',
    'resources[options][unavailable_products]': 'last',
  });
  const r = await get(`${host}/search/suggest.json?${q}`);
  if (!r.ok) throw new Error(`Store search returned ${r.status}`);
  const d = await r.json();
  return (d.resources?.results?.products || []).filter(p => isMatch(p.title, front, game) && isSingle(p.type, game));
}

async function lookup(host, name, game, get) {
  const front = name.split(' // ')[0].replace(/"/g, '');
  // An exact-phrase search finds the card far more reliably; fall back to a loose search.
  let products = await search(host, `"${front}"`, front, game, get);
  if (!products.length) products = await search(host, front, front, game, get);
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
