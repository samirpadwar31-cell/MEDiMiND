/* MEDiMiND alarm server (Cloudflare Worker, free plan).
   Every minute it checks which reminder times are due and sends an EMPTY Web Push
   (no medicine names, no personal data) to the phones/browsers that subscribed.
   The app's service worker shows "Medicine time" when it receives the push. */

const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function cors(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}
const json = (env, obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(env) } });

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function validTz(tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return typeof tz === 'string' && tz.length < 60; } catch { return false; } }
function validEndpoint(u) { try { const x = new URL(u); return x.protocol === 'https:' && u.length < 700; } catch { return false; } }

/* ---------- VAPID (RFC 8292): signed token that proves the push comes from this server ---------- */
async function vapidJwt(env, audience, nowSec) {
  const pub = unb64u(env.VAPID_PUBLIC); /* 65 bytes: 0x04 | x | y */
  const key = await crypto.subtle.importKey('jwk',
    { kty: 'EC', crv: 'P-256', x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)), d: env.VAPID_PRIVATE, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: audience, exp: nowSec + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:admin@example.com' })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body)));
  return head + '.' + body + '.' + b64u(sig);
}
async function sendPush(env, endpoint, nowSec) {
  const jwt = await vapidJwt(env, new URL(endpoint).origin, nowSec);
  const res = await fetch(endpoint, { method: 'POST', headers: { TTL: '600', Urgency: 'high', Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}` } });
  return res.status;
}

/* ---------- API ---------- */
async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  if (request.method === 'GET') return json(env, { ok: true, service: 'MEDiMiND alarm server' });
  if (request.method !== 'POST') return json(env, { error: 'method' }, 405);
  let b; try { b = await request.json(); } catch { return json(env, { error: 'bad json' }, 400); }

  if (url.pathname === '/subscribe') {
    const ep = b && b.subscription && b.subscription.endpoint;
    if (!validEndpoint(ep)) return json(env, { error: 'bad endpoint' }, 400);
    if (!validTz(b.tz)) return json(env, { error: 'bad timezone' }, 400);
    const times = [...new Set((Array.isArray(b.times) ? b.times : []).filter((t) => TIME_RE.test(t)))].slice(0, 48);
    const h = await sha256hex(ep);
    const old = {};
    ((await env.DB.prepare('SELECT hhmm, last FROM slots WHERE h = ?').bind(h).all()).results || []).forEach((r) => { old[r.hhmm] = r.last; });
    const st = [
      env.DB.prepare('INSERT OR REPLACE INTO subs (h, endpoint, tz, updated) VALUES (?, ?, ?, ?)').bind(h, ep, b.tz, Math.floor(Date.now() / 1000)),
      env.DB.prepare('DELETE FROM slots WHERE h = ?').bind(h),
      ...times.map((t) => env.DB.prepare('INSERT INTO slots (h, tz, hhmm, last) VALUES (?, ?, ?, ?)').bind(h, b.tz, t, old[t] || null)),
    ];
    await env.DB.batch(st);
    return json(env, { ok: true, times: times.length });
  }
  if (url.pathname === '/unsubscribe') {
    if (!validEndpoint(b.endpoint)) return json(env, { error: 'bad endpoint' }, 400);
    const h = await sha256hex(b.endpoint);
    await env.DB.batch([env.DB.prepare('DELETE FROM slots WHERE h = ?').bind(h), env.DB.prepare('DELETE FROM subs WHERE h = ?').bind(h)]);
    return json(env, { ok: true });
  }
  if (url.pathname === '/test') {
    if (!validEndpoint(b.endpoint)) return json(env, { error: 'bad endpoint' }, 400);
    const h = await sha256hex(b.endpoint);
    const row = (await env.DB.prepare('SELECT endpoint FROM subs WHERE h = ?').bind(h).all()).results[0];
    if (!row) return json(env, { error: 'not subscribed' }, 404);
    const status = await sendPush(env, row.endpoint, Math.floor(Date.now() / 1000));
    return json(env, { ok: status >= 200 && status < 300, pushStatus: status });
  }
  return json(env, { error: 'not found' }, 404);
}

/* ---------- Every minute: send pushes for times that are due (also catches a missed minute) ---------- */
function localParts(date, tz) {
  const f = (o) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', ...o }).format(date);
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(date);
  return { hm, day: f({ year: 'numeric', month: '2-digit', day: '2-digit' }) };
}
async function runDue(env, now = new Date()) {
  const nowSec = Math.floor(now.getTime() / 1000);
  const tzs = ((await env.DB.prepare('SELECT DISTINCT tz FROM subs').all()).results || []).map((r) => r.tz);
  let sent = 0;
  for (const tz of tzs) {
    const cur = localParts(now, tz), prev = localParts(new Date(now.getTime() - 60000), tz);
    const due = (await env.DB.prepare(
      'SELECT sl.rowid AS id, s.endpoint AS endpoint, s.h AS h FROM slots sl JOIN subs s ON s.h = sl.h WHERE sl.tz = ? AND sl.hhmm IN (?, ?) AND (sl.last IS NULL OR sl.last != ?)'
    ).bind(tz, cur.hm, prev.hm, cur.day).all()).results || [];
    const byEndpoint = new Map();
    for (const r of due) { if (!byEndpoint.has(r.endpoint)) byEndpoint.set(r.endpoint, { h: r.h, ids: [] }); byEndpoint.get(r.endpoint).ids.push(r.id); }
    for (const [endpoint, v] of byEndpoint) {
      let status = 0;
      try { status = await sendPush(env, endpoint, nowSec); } catch { status = 0; }
      if (status === 404 || status === 410) { /* subscription is gone */
        await env.DB.batch([env.DB.prepare('DELETE FROM slots WHERE h = ?').bind(v.h), env.DB.prepare('DELETE FROM subs WHERE h = ?').bind(v.h)]);
      } else if (status >= 200 && status < 300) {
        sent++;
        await env.DB.batch(v.ids.map((id) => env.DB.prepare('UPDATE slots SET last = ? WHERE rowid = ?').bind(cur.day, id)));
      }
    }
  }
  if (now.getUTCHours() === 0 && now.getUTCMinutes() === 0) { /* daily cleanup of subscriptions not refreshed for 90 days */
    const cutoff = nowSec - 90 * 86400;
    await env.DB.batch([env.DB.prepare('DELETE FROM slots WHERE h IN (SELECT h FROM subs WHERE updated < ?)').bind(cutoff), env.DB.prepare('DELETE FROM subs WHERE updated < ?').bind(cutoff)]);
  }
  return sent;
}

export default {
  fetch: (request, env) => handle(request, env).catch((e) => json(env, { error: 'server error' }, 500)),
  scheduled: (event, env, ctx) => { ctx.waitUntil(runDue(env)); },
};
export { runDue, handle, vapidJwt };
