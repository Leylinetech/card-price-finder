// Card Price Finder relay: reads card prices from 401 Games and Face to Face Games
// (both Shopify stores) and returns them to the app. Browsers can't read those
// stores directly from another site, so this small Cloudflare Worker does it.
//
// GET /price?store=401|f2f&name=Arcbound%20Ravager&game=mtg|pkm
//   -> { store, name, listings: [{ title, url, foil, variants: [{ cond, price, available }] }] }
// GET /health -> { ok: true }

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
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, OPTIONS', Vary: 'Origin' }
      : { Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json({ error: 'GET only' }, cors, 405);
    if (url.pathname === '/health') return json({ ok: true, stores: Object.keys(STORES) }, cors);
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
