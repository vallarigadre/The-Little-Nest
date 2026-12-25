// Official Amazon product images for the "Shop the list" cards, through the Amazon Creators API.
// Same code as The Bookish Girl. Until this site has its own Amazon API keys (the three secrets below),
// it asks The Bookish Girl's endpoint, which uses the same Amazon Associates account.
// GET /api/covers?asins=ASIN1,ASIN2  ->  {"ASIN1":"https://m.media-amazon.com/...jpg", ...}
// Secrets (Cloudflare Pages > Settings > Variables and secrets): AMAZON_CREDENTIAL_ID,
// AMAZON_CREDENTIAL_SECRET, AMAZON_CREDENTIAL_VERSION (for example v3.1).
// Amazon's rules: images are shown straight from Amazon's servers and refreshed at least every 24 hours,
// so each image URL is kept in the D1 database for 23 hours and then fetched again.
const TAG = "thelittlenestblog-20";
const MARKET = "www.amazon.com";
const FRESH_MS = 23 * 3600 * 1000;
const MISS_MS = 6 * 3600 * 1000;
// Misses saved before the itemsResult fix (13 Dec 2026) were not real misses, so they are fetched again.
const FIX_AT = Date.parse("2026-12-13T11:45:00Z");
const ASIN = /^[A-Z0-9]{10}$/;

function tokenEndpoint(version) {
  const v = String(version || "3.1").replace(/^v/i, "");
  if (v.startsWith("3.2")) return "https://api.amazon.co.uk/auth/o2/token";
  if (v.startsWith("3.3")) return "https://api.amazon.co.jp/auth/o2/token";
  return "https://api.amazon.com/auth/o2/token";
}

async function ensure(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS covers (asin TEXT PRIMARY KEY, url TEXT, fetched INTEGER NOT NULL)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, expires INTEGER NOT NULL)`).run();
}

async function getToken(env, db) {
  const now = Date.now();
  const row = await db.prepare(`SELECT v, expires FROM kv WHERE k = 'amazon_token'`).first();
  if (row && row.expires > now + 60000) return row.v;
  const r = await fetch(tokenEndpoint(env.AMAZON_CREDENTIAL_VERSION), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: String(env.AMAZON_CREDENTIAL_ID).trim(),
      client_secret: String(env.AMAZON_CREDENTIAL_SECRET).trim(),
      scope: "creatorsapi::default",
    }),
  });
  if (!r.ok) throw new Error(`token ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const ttl = Math.max(300, (j.expires_in || 3600) - 120) * 1000;
  await db.prepare(`INSERT OR REPLACE INTO kv (k, v, expires) VALUES ('amazon_token', ?, ?)`).bind(j.access_token, now + ttl).run();
  return j.access_token;
}

async function getItems(token, batch, info) {
  const r = await fetch("https://creatorsapi.amazon/catalog/v1/getItems", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "x-marketplace": MARKET },
    body: JSON.stringify({
      itemIds: batch,
      itemIdType: "ASIN",
      marketplace: MARKET,
      partnerTag: TAG,
      resources: ["images.primary.large"],
    }),
  });
  if (!r.ok) throw new Error(`getItems ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const text = await r.text();
  if (info && info.raw !== undefined) info.raw = text.slice(0, 2500);
  const j = JSON.parse(text);
  const found = {};
  const res = j.itemsResult || j.itemResults || {};
  for (const it of res.items || []) {
    const u = it && it.images && it.images.primary && it.images.primary.large && it.images.primary.large.url;
    if (it.asin && u && /^https:\/\/[a-z0-9.-]*(media-amazon|ssl-images-amazon|images-amazon)\.com\//.test(u)) found[it.asin] = u;
  }
  return found;
}

// Short SiteStripe links (link.amazon, amzn.to, a.co) hide the ASIN: follow their redirect once and
// remember the answer, so every new post's "Shop the list" gets its photos without anyone typing ASINs.
const SHORT = /^https:\/\/(link\.amazon|amzn\.to|a\.co)\/[A-Za-z0-9\/_-]{3,40}$/;
async function resolveShort(db, link, trace) {
  if (db) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS shortlinks (link TEXT PRIMARY KEY, asin TEXT, fetched INTEGER NOT NULL)`).run();
    const row = await db.prepare(`SELECT asin, fetched FROM shortlinks WHERE link = ?`).bind(link).first();
    if (row && row.asin) return row.asin;
  }
  let url = link, asin = "";
  for (let hop = 0; hop < 4 && !asin; hop++) {
    const r = await fetch(url, { method: "GET", redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (compatible; TheLittleNest/1.0)" } });
    const loc = r.headers.get("location") || "";
    if (trace) trace.push(r.status + " " + url.slice(0, 60) + " -> " + loc.slice(0, 160));
    const m = (loc || url).match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/);
    if (m) asin = m[1];
    if (!loc) break;
    url = new URL(loc, url).toString();
  }
  if (db && asin) await db.prepare(`INSERT OR REPLACE INTO shortlinks (link, asin, fetched) VALUES (?, ?, ?)`).bind(link, asin, Date.now()).run();
  return asin;
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const debug = url.searchParams.get("debug") === "1";
  // links=: short links whose ASIN the page doesn't know; the answer's "links" maps each link to its ASIN.
  const links = [...new Set((url.searchParams.get("links") || "").split(",").map((s) => s.trim()).filter((l) => SHORT.test(l)))].slice(0, 20);
  const linkAsin = {}, trace = url.searchParams.get("debug") === "1" ? [] : null;
  for (const l of links) {
    try { const a = await resolveShort(env.DB, l, trace); if (a) linkAsin[l] = a; } catch (e) { if (trace) trace.push("error " + String(e).slice(0, 200)); console.error("short link", l, e); }
  }
  const asins0 = [...new Set((url.searchParams.get("asins") || "").split(",").map((s) => s.trim().toUpperCase()).filter((a) => ASIN.test(a)))];
  const asins = [...new Set([...asins0, ...Object.values(linkAsin)])].slice(0, 40);
  const out = {};
  const info = { configured: !!(env.AMAZON_CREDENTIAL_ID && env.AMAZON_CREDENTIAL_SECRET), cached: 0, fetched: 0, errors: [] };
  // debug=1&fresh=1 skips the cache and shows Amazon's raw answer, for troubleshooting.
  const fresh = debug && url.searchParams.get("fresh") === "1";
  if (fresh) info.raw = "";
  try {
    if (asins.length && env.DB) {
      const db = env.DB;
      await ensure(db);
      const now = Date.now();
      const need = [];
      for (const a of asins) {
        const row = await db.prepare(`SELECT url, fetched FROM covers WHERE asin = ?`).bind(a).first();
        const ok = !fresh && row && (row.url ? now - row.fetched < FRESH_MS : row.fetched > FIX_AT && now - row.fetched < MISS_MS);
        if (ok) {
          if (row.url) out[a] = row.url;
          info.cached++;
        } else need.push(a);
      }
      if (need.length && info.configured) {
        const token = await getToken(env, db);
        for (let i = 0; i < need.length; i += 10) {
          const batch = need.slice(i, i + 10);
          if (i) await new Promise((r) => setTimeout(r, 1100));
          const found = await getItems(token, batch, info);
          for (const a of batch) {
            if (found[a]) out[a] = found[a];
            await db.prepare(`INSERT OR REPLACE INTO covers (asin, url, fetched) VALUES (?, ?, ?)`).bind(a, found[a] || "", Date.now()).run();
          }
          info.fetched += batch.length;
        }
      }
    }
    if (!info.configured) {
      const miss = asins.filter((a) => !out[a]);
      if (miss.length) {
        const r = await fetch("https://blog.thebookishgirl.in/api/covers?asins=" + miss.join(","), { cf: { cacheTtl: 3600 } });
        if (r.ok) {
          const j = await r.json();
          for (const a of miss) if (typeof j[a] === "string" && /^https:\/\/[a-z0-9.-]*(media-amazon|ssl-images-amazon|images-amazon)\.com\//.test(j[a])) out[a] = j[a];
          info.via = "bookishgirl";
        }
      }
    }
  } catch (e) {
    info.errors.push(String(e && e.message ? e.message : e).slice(0, 400));
    console.error("covers failed", e);
  }
  if (links.length) { for (const [l, a] of Object.entries(linkAsin)) if (out[a]) out["link:" + l] = out[a]; }
  const body = debug ? { covers: out, links: linkAsin, trace, info } : out;
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": debug ? "no-store" : "public, max-age=3600" },
  });
}
