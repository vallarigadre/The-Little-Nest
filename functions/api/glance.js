// Numbers for V's desktop sticky note (Little Nest Glance). Private: needs the glance key in the x-key header.
// Only the key's SHA-256 hash is stored here; the key itself lives in the sticky on V's laptop and in her weekly report task.
// GET  -> live page views, read-throughs and Amazon clicks from the site tracker, plus the latest Google Analytics snapshot.
// POST -> saves a new Google Analytics snapshot (sent by the Monday report task).
import { ensureTables } from "./_db.js";

const KEY_HASH = "ef0d6f057d172d99e87721466b944b2e77b56e7e45ac0330a8b192baf888a37a";

async function sha(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function allowed(request) {
  const key = request.headers.get("x-key") || "";
  if (!key) return false;
  const got = await sha(key);
  let diff = got.length ^ KEY_HASH.length;
  for (let i = 0; i < Math.min(got.length, KEY_HASH.length); i++) diff |= got.charCodeAt(i) ^ KEY_HASH.charCodeAt(i);
  return diff === 0;
}
const deny = async () => {
  await new Promise((r) => setTimeout(r, 600));
  return Response.json({ error: "wrong key" }, { status: 401 });
};
const noStore = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };

async function ensureGlance(db) {
  await ensureTables(db);
  await db.prepare(`CREATE TABLE IF NOT EXISTS glance (id INTEGER PRIMARY KEY, updated TEXT NOT NULL, data TEXT NOT NULL)`).run();
}

const iso = (d) => d.toISOString().slice(0, 10);
function addDays(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }

export async function onRequestGet({ request, env }) {
  if (!(await allowed(request))) return deny();
  try {
    await ensureGlance(env.DB);
    // Weeks run Monday to Sunday, matching the dashboard. Days are UTC dates.
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const dow = (today.getUTCDay() + 6) % 7; // 0 = Monday
    const weekStart = addDays(today, -dow);
    const lastWeekStart = addDays(weekStart, -7);
    const lastWeekSamePoint = addDays(today, -7);
    const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    const lastMonthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
    const lastMonthEnd = addDays(monthStart, -1);
    const lastMonthSamePoint = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1,
      Math.min(today.getUTCDate(), lastMonthEnd.getUTCDate())));

    const { results } = await env.DB.prepare(
      `SELECT day, t, COUNT(*) AS n FROM events WHERE day >= ? GROUP BY day, t`).bind(iso(lastMonthStart < lastWeekStart ? lastMonthStart : lastWeekStart)).all();
    const sum = (from, to) => {
      const o = { views: 0, reads: 0, clicks: 0 };
      for (const r of results) {
        if (r.day < iso(from) || r.day > iso(to)) continue;
        if (r.t === "view") o.views += r.n; else if (r.t === "read") o.reads += r.n; else if (r.t === "click") o.clicks += r.n;
      }
      return o;
    };
    const row = await env.DB.prepare(`SELECT updated, data FROM glance WHERE id = 1`).first();
    return Response.json({
      asOf: now.toISOString(),
      today: sum(today, today),
      week: { start: iso(weekStart), ...sum(weekStart, today) },
      lastWeek: { start: iso(lastWeekStart), ...sum(lastWeekStart, addDays(weekStart, -1)) },
      lastWeekSoFar: sum(lastWeekStart, lastWeekSamePoint),
      month: { start: iso(monthStart), ...sum(monthStart, today) },
      lastMonthSoFar: sum(lastMonthStart, lastMonthSamePoint),
      ga: row ? { updated: row.updated, ...JSON.parse(row.data) } : null,
    }, { headers: noStore });
  } catch (e) {
    console.error(e);
    return Response.json({ error: "could not read stats" }, { status: 500, headers: noStore });
  }
}

export async function onRequestPost({ request, env }) {
  if (!(await allowed(request))) return deny();
  let b;
  try { b = JSON.parse(await request.text()); } catch { return Response.json({ error: "bad json" }, { status: 400 }); }
  if (!b || typeof b !== "object") return Response.json({ error: "bad json" }, { status: 400 });
  const num = (v) => (Number.isFinite(+v) ? Math.round(+v) : null);
  const str = (v) => (typeof v === "string" ? v.slice(0, 60) : "");
  const data = {
    weekLabel: str(b.weekLabel), weekVisitors: num(b.weekVisitors), weekVisits: num(b.weekVisits),
    weekPageViews: num(b.weekPageViews), weekAmazonClicks: num(b.weekAmazonClicks),
    prevWeekVisits: num(b.prevWeekVisits), prevWeekPageViews: num(b.prevWeekPageViews),
    monthLabel: str(b.monthLabel), monthVisitors: num(b.monthVisitors), monthVisits: num(b.monthVisits),
    monthPageViews: num(b.monthPageViews), topSource: str(b.topSource),
  };
  try {
    await ensureGlance(env.DB);
    await env.DB.prepare(`INSERT INTO glance (id, updated, data) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, data = excluded.data`)
      .bind(new Date().toISOString(), JSON.stringify(data)).run();
    return Response.json({ ok: true, saved: data }, { headers: noStore });
  } catch (e) {
    console.error(e);
    return Response.json({ error: "could not save" }, { status: 500, headers: noStore });
  }
}
