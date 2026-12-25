// Cloudflare Worker entry. Responsibilities:
//   - GET  /api/snapshot                       latest tee-time snapshot from KV
//   - GET  /api/health                         snapshot freshness (503 = stale)
//   - POST /api/dispatch                       trigger an immediate monitor run
//   - POST /api/auth/signup                    create account (gated by allow list)
//   - POST /api/auth/login                     exchange email+password -> session
//   - POST /api/auth/logout                    clear session cookie
//   - GET  /api/me                             return signed-in user or 401
//   - GET  /api/configs                        list all configs (auth required)
//   - POST /api/configs                        create config (auth, owner=session)
//   - PUT  /api/configs/:id                    update (auth + ownership check)
//   - DEL  /api/configs/:id                    delete (auth + ownership check)
//   - POST /api/configs/:id/subscribe          add session email to subscribers
//   - POST /api/configs/:id/unsubscribe        remove session email
//   - GET/PUT/DEL /api/me/sms                  SMS text-alert opt-in settings
//   - POST /api/me/sms/verify                  confirm the OTP code -> active
//   - GET  /api/internal/configs               runner-only (Bearer RUNNER_SECRET)
//   - POST /api/internal/sms-optout            runner-only STOP/invalid sync
//   - *    /api/internal/foreup/*              runner-only ForeUp egress proxy
//   - everything else                          static assets in ui/
//   - scheduled cron                           dispatch the GH monitor workflow,
//                                              plus a daily workflow re-enable

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (pathname === "/api/snapshot") return handleSnapshot(env);
    if (pathname === "/api/health") return handleHealth(env);
    if (pathname === "/api/dispatch" && method === "POST") {
      const ok = await dispatchMonitor(env);
      return new Response(null, { status: ok ? 204 : 502 });
    }
    if (pathname === "/api/auth/signup" && method === "POST") return handleSignup(request, env);
    if (pathname === "/api/auth/login"  && method === "POST") return handleLogin(request, env);
    if (pathname === "/api/auth/logout" && method === "POST") return handleLogout();
    if (pathname === "/api/me"          && method === "GET")  return handleMe(request, env);
    if (pathname === "/api/me/order"    && method === "GET")  return handleGetUserOrder(request, env);
    if (pathname === "/api/me/order"    && method === "PUT")  return handlePutUserOrder(request, env);
    if (pathname === "/api/me/away"     && method === "GET")  return handleGetAway(request, env);
    if (pathname === "/api/me/away"     && method === "PUT")  return handlePutAway(request, env);
    if (pathname === "/api/me/sms"      && method === "GET")    return handleGetSms(request, env);
    if (pathname === "/api/me/sms"      && method === "PUT")    return handlePutSms(request, env);
    if (pathname === "/api/me/sms"      && method === "DELETE") return handleDeleteSms(request, env);
    if (pathname === "/api/me/sms/verify" && method === "POST") return handleVerifySms(request, env);

    if (pathname === "/api/internal/configs" && method === "GET") return handleInternalConfigs(request, env);
    if (pathname === "/api/internal/sms-optout" && method === "POST") return handleInternalSmsOptout(request, env);
    if (pathname === "/api/internal/pending" && method === "GET") return handleInternalPending(request, env);
    const pendingMatch = pathname.match(/^\/api\/internal\/pending\/([a-z0-9-]{1,128})$/);
    if (pendingMatch && method === "DELETE") return handleInternalPendingDelete(request, env, pendingMatch[1]);

    if (pathname === "/api/bug-report" && method === "POST") return handleBugReport(request, env);
    if (pathname === "/api/internal/bugs" && method === "GET") return handleInternalBugs(request, env);
    const bugMatch = pathname.match(/^\/api\/internal\/bugs\/([a-z0-9-]{1,128})$/);
    if (bugMatch && method === "DELETE") return handleInternalBugDelete(request, env, bugMatch[1]);

    if (pathname === "/api/internal/welcomes" && method === "GET") return handleInternalWelcomes(request, env);
    const welcomeMatch = pathname.match(/^\/api\/internal\/welcomes\/([a-z0-9-]{1,128})$/);
    if (welcomeMatch && method === "DELETE") return handleInternalWelcomeDelete(request, env, welcomeMatch[1]);

    if (pathname.startsWith("/api/internal/foreup/")) {
      return handleInternalForeup(request, env, pathname.slice("/api/internal/foreup".length));
    }

    if (pathname === "/api/admin/emails" && method === "GET") return handleAdminListEmails(request, env);
    if (pathname === "/api/admin/emails" && method === "PUT") return handleAdminPutEmails(request, env);
    if (pathname === "/api/admin/users"  && method === "GET") return handleAdminListUsers(request, env);
    const userResetMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userResetMatch && method === "DELETE") return handleAdminResetUser(request, env, decodeURIComponent(userResetMatch[1]));

    if (pathname === "/api/configs" && method === "GET")  return handleListConfigs(request, env);
    if (pathname === "/api/configs" && method === "POST") return handleCreateConfig(request, env);

    if (pathname === "/api/unsubscribe" && method === "GET")  return handleUnsubscribeGet(request, env);
    if (pathname === "/api/unsubscribe" && method === "POST") return handleUnsubscribePost(request, env);

    if (pathname === "/api/book"     && method === "GET")  return handleBookGet(request, env);
    if (pathname === "/api/book"     && method === "POST") return handleBookPost(request, env);
    if (pathname === "/api/book/now" && method === "POST") return handleBookNow(request, env);

    const configMatch = pathname.match(/^\/api\/configs\/([a-z0-9-]{1,128})(?:\/(subscribe|unsubscribe))?$/);
    if (configMatch) {
      const [, id, action] = configMatch;
      if (!action && method === "PUT")    return handleUpdateConfig(request, env, id);
      if (!action && method === "DELETE") return handleDeleteConfig(request, env, id);
      if (action === "subscribe"   && method === "POST") return handleSubscribe(request, env, id, true);
      if (action === "unsubscribe" && method === "POST") return handleSubscribe(request, env, id, false);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    if (event.cron === KEEPALIVE_CRON) {
      ctx.waitUntil(keepWorkflowsEnabled(env));
      return;
    }
    ctx.waitUntil(dispatchMonitor(env));
  },
};

// ---------- existing: snapshot + dispatch ---------------------------------

async function handleSnapshot(env) {
  if (!env.SNAPSHOT_KV) {
    return json({ generated_at: null, sets: {}, error: "SNAPSHOT_KV binding not configured" }, 503);
  }
  const value = await env.SNAPSHOT_KV.get("snapshot");
  if (!value) return json({ generated_at: null, sets: {} });
  return new Response(value, {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// A published snapshot older than this means the pipeline stopped: expired
// GH_DISPATCH_TOKEN, a missed Worker cron, failing runs, or a provider that
// broke. The cron fires every 5 min and a run takes ~90s, so 20 min is four
// missed ticks — long enough that a single slow run never trips it.
const SNAPSHOT_STALE_AFTER_SEC = 20 * 60;

// Liveness for the whole chain, not just this Worker: it reports whether
// fresh tee-time data actually exists. 503 when stale so a plain uptime
// pinger flags it too. Public and secret-free — it exposes one timestamp
// the /api/snapshot payload already carries.
async function handleHealth(env) {
  if (!env.SNAPSHOT_KV) {
    return json({ ok: false, stale: true, error: "SNAPSHOT_KV binding not configured" }, 503);
  }
  const raw = await env.SNAPSHOT_KV.get("snapshot");
  let generatedAt = null;
  if (raw) {
    try { generatedAt = JSON.parse(raw)?.generated_at ?? null; } catch { /* corrupt blob */ }
  }
  const parsed = generatedAt ? Date.parse(generatedAt) : NaN;
  // Unparseable or absent counts as stale — "we don't know" is not healthy.
  const ageSec = Number.isNaN(parsed)
    ? null
    : Math.max(0, Math.round((Date.now() - parsed) / 1000));
  const stale = ageSec === null || ageSec > SNAPSHOT_STALE_AFTER_SEC;
  return json({
    ok: !stale,
    stale,
    generated_at: generatedAt,
    age_seconds: ageSec,
    stale_after_seconds: SNAPSHOT_STALE_AFTER_SEC,
  }, stale ? 503 : 200);
}

// GitHub disables scheduled workflows in a public repo after 60 days with no
// commits, and a disabled workflow also rejects workflow_dispatch (422). That
// silently stops every check. GH_DISPATCH_TOKEN already has Actions: write,
// which is all the enable endpoint needs, so the cron re-enables and retries.
const GH_REPO_API = "https://api.github.com/repos/joshcharest/sdgolf-monitor";
const SCHEDULED_WORKFLOWS = ["monitor.yml", "heartbeat.yml"];

function ghHeaders(env) {
  return {
    "Authorization": `Bearer ${env.GH_DISPATCH_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "sdgolf-monitor-cron",
  };
}

async function postDispatch(env) {
  return fetch(`${GH_REPO_API}/actions/workflows/monitor.yml/dispatches`, {
    method: "POST",
    headers: ghHeaders(env),
    body: JSON.stringify({ ref: "main" }),
  });
}

async function enableWorkflows(env, workflows = SCHEDULED_WORKFLOWS) {
  for (const wf of workflows) {
    const resp = await fetch(`${GH_REPO_API}/actions/workflows/${wf}/enable`, {
      method: "PUT",
      headers: ghHeaders(env),
    });
    if (resp.status === 204) {
      console.log(`re-enabled ${wf}`);
    } else {
      console.error(`enable ${wf} failed:`, resp.status, await resp.text());
    }
  }
}

// Must match the daily entry in wrangler.jsonc's triggers.crons.
const KEEPALIVE_CRON = "17 9 * * *";

// The 422 path in dispatchMonitor only notices when monitor.yml is disabled.
// If GitHub disables heartbeat.yml alone, dispatches keep succeeding and the
// alarm stays off unnoticed, so enable both daily whatever their state. A
// workflow someone disabled by hand is left alone.
async function keepWorkflowsEnabled(env) {
  if (!env.GH_DISPATCH_TOKEN) {
    console.error("GH_DISPATCH_TOKEN not configured — skipping keepalive");
    return;
  }
  const workflows = [];
  for (const wf of SCHEDULED_WORKFLOWS) {
    const resp = await fetch(`${GH_REPO_API}/actions/workflows/${wf}`, {
      headers: ghHeaders(env),
    });
    if (!resp.ok) {
      console.error(`state of ${wf} unknown:`, resp.status, await resp.text());
    } else if ((await resp.json()).state === "disabled_manually") {
      console.log(`${wf} was disabled by hand; leaving it off`);
      continue;
    }
    workflows.push(wf);
  }
  await enableWorkflows(env, workflows);
}

async function dispatchMonitor(env) {
  if (!env.GH_DISPATCH_TOKEN) {
    console.error("GH_DISPATCH_TOKEN not configured — skipping dispatch");
    return false;
  }
  let resp = await postDispatch(env);
  if (resp.status === 422) {
    const body = await resp.text();
    if (!/disabled/i.test(body)) {
      console.error("dispatch failed:", resp.status, body);
      return false;
    }
    console.error("monitor workflow is disabled; re-enabling:", body);
    await enableWorkflows(env);
    resp = await postDispatch(env);
  }
  if (resp.status !== 204) {
    console.error("dispatch failed:", resp.status, await resp.text());
    return false;
  }
  console.log("dispatched monitor workflow");
  return true;
}

// ---------- auth ----------------------------------------------------------

const COOKIE_NAME = "sdgolf_session";
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;  // 30 days
// 600k iter is OWASP 2023, but Cloudflare Workers Free has a hard 10ms CPU
// budget per request and ~600k blows past it. 100k fits with margin and the
// pepper does most of the heavy lifting against offline cracking anyway.
const PBKDF2_ITERATIONS = 100_000;
const PASSWORD_HASH_VERSION = 2;  // v1 = no pepper; v2 = pepper-prefixed input

async function handleSignup(request, env) {
  if (!authSecretsReady(env)) return json({ error: "auth not configured" }, 503);
  const body = await safeJson(request);
  const email = normaliseEmail(body?.email);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || !password) return json({ error: "email and password required" }, 400);
  if (password.length < 8) return json({ error: "password must be at least 8 characters" }, 400);
  if (!await emailIsAllowed(email, env)) {
    return json({ error: "this email is not on the allow list — ask the admin to add it" }, 403);
  }
  if (await env.SNAPSHOT_KV.get(`user:${email}`)) {
    return json({ error: "account already exists" }, 409);
  }
  const stored = await hashPassword(password, env);
  await env.SNAPSHOT_KV.put(`user:${email}`, JSON.stringify({
    ...stored,
    created_at: new Date().toISOString(),
  }));
  return sessionResponse(email, env, 201);
}

async function emailIsAllowed(email, env) {
  const list = await readAllowedEmails(env);
  return list.includes(email);
}

// KV is the source of truth once the admin has saved a list. The
// ALLOWED_EMAILS secret is used only as the initial bootstrap value
// for the very first signup before any admin write has happened.
async function readAllowedEmails(env) {
  if (env.SNAPSHOT_KV) {
    const kvJson = await env.SNAPSHOT_KV.get("allowed_emails");
    if (kvJson) {
      try {
        const list = JSON.parse(kvJson);
        if (Array.isArray(list)) {
          return list.map(e => String(e).trim().toLowerCase()).filter(Boolean);
        }
      } catch { /* fall through */ }
    }
  }
  return (env.ALLOWED_EMAILS || "")
    .split(",")
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

function adminEmails(env) {
  // Comma-separated email list for admin privileges. Must be set as a Worker
  // secret (ADMIN_EMAILS) — unset means no admin access at all.
  const raw = env.ADMIN_EMAILS || "";
  return raw.split(",").map(e => e.trim().toLowerCase()).filter(Boolean);
}

function isAdminSession(session, env) {
  return Boolean(session) && adminEmails(env).includes(session.email);
}

async function requireAdmin(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "not signed in" }, 401);
  if (!isAdminSession(session, env)) return json({ error: "forbidden" }, 403);
  return session;
}

async function handleAdminListEmails(request, env) {
  const session = await requireAdmin(request, env);
  if (session instanceof Response) return session;
  return json({ emails: await readAllowedEmails(env) });
}

async function handleAdminPutEmails(request, env) {
  const session = await requireAdmin(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);
  if (!body || !Array.isArray(body.emails)) {
    return json({ error: "expected { emails: [string, ...] }" }, 400);
  }
  const cleaned = body.emails
    .map(e => String(e).trim().toLowerCase())
    .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  const admins = new Set(adminEmails(env));
  // Always keep admins on the list so a save can't lock the admin out.
  const final = [...new Set([...admins, ...cleaned])].sort();

  // Anyone dropped from the previous list (and not an admin) gets their
  // user record deleted, which kills their session on the next API call
  // and prevents them from re-logging-in.
  const previous = new Set(await readAllowedEmails(env));
  const removed = [...previous].filter(e => !final.includes(e) && !admins.has(e));
  for (const email of removed) {
    await env.SNAPSHOT_KV.delete(`user:${email}`);
    await disableSmsForEmail(env, email, "admin");
  }

  // Queue a welcome email for anyone newly added (and not an admin — admins
  // bootstrap themselves into the list, no welcome needed). The runner sends
  // these on its next tick using the same Gmail SMTP path as alert emails.
  const added = final.filter(e => !previous.has(e) && !admins.has(e));
  for (const email of added) {
    const id = `${Date.now().toString(36)}-${randomIdSuffix()}`;
    const record = { id, email, ts: new Date().toISOString() };
    await env.SNAPSHOT_KV.put(`welcome:${id}`, JSON.stringify(record));
    await indexAdd(env, "welcome_index", "welcome:", id);
  }

  await env.SNAPSHOT_KV.put("allowed_emails", JSON.stringify(final));
  return json({ emails: final, removed, welcomed: added });
}

async function handleAdminListUsers(request, env) {
  const session = await requireAdmin(request, env);
  if (session instanceof Response) return session;
  const emails = [];
  let cursor;
  do {
    const page = await env.SNAPSHOT_KV.list({ prefix: "user:", cursor });
    for (const k of page.keys) emails.push(k.name.slice("user:".length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  emails.sort();
  return json({ emails });
}

async function handleAdminResetUser(request, env, email) {
  const session = await requireAdmin(request, env);
  if (session instanceof Response) return session;
  const normalised = normaliseEmail(email);
  if (!normalised) return json({ error: "email required" }, 400);
  await env.SNAPSHOT_KV.delete(`user:${normalised}`);
  await disableSmsForEmail(env, normalised, "admin");
  return new Response(null, { status: 204 });
}

async function handleLogin(request, env) {
  if (!authSecretsReady(env)) return json({ error: "auth not configured" }, 503);
  const body = await safeJson(request);
  const email = normaliseEmail(body?.email);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || !password) return json({ error: "email and password required" }, 400);
  const userJson = await env.SNAPSHOT_KV.get(`user:${email}`);
  if (!userJson) return json({ error: "invalid credentials" }, 401);
  const user = JSON.parse(userJson);
  if (!await verifyPassword(password, user, env)) {
    return json({ error: "invalid credentials" }, 401);
  }
  // No auto-upgrade: running pbkdf2 a second time in the same request
  // exceeds the Workers Free 10ms CPU budget and returns 500. v1 records
  // (no pepper) remain valid for verification; new signups are v2.
  return sessionResponse(email, env, 200);
}

function handleLogout() {
  return new Response(null, {
    status: 204,
    headers: { "Set-Cookie": cookieHeader(COOKIE_NAME, "", 0) },
  });
}

async function handleMe(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "not signed in" }, 401);
  return json({ email: session.email, is_admin: isAdminSession(session, env) });
}

// Per-user ordering of "My subscriptions" cards. Stored as a simple list of
// config ids; the UI sorts owned configs by their position in this list and
// alpha-sorts the rest after. We don't try to keep the list synchronized
// with creates/deletes — missing ids just fall through to the alpha bucket,
// and stale ids in the list are filtered on render.
async function handleGetUserOrder(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const order = await readUserOrder(env, session.email);
  return json({ order });
}

async function handlePutUserOrder(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);
  if (!body || !Array.isArray(body.order)) return json({ error: "expected { order: [id, ...] }" }, 400);
  // Defensive — bound the list size and validate id shape so a hostile or
  // buggy client can't write garbage. Same regex the route matcher uses.
  if (body.order.length > 200) return json({ error: "too many ids" }, 400);
  const idRe = /^[a-z0-9-]{1,128}$/;
  const cleaned = [];
  const seen = new Set();
  for (const id of body.order) {
    if (typeof id !== "string" || !idRe.test(id) || seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
  }
  await env.SNAPSHOT_KV.put(userOrderKey(session.email), JSON.stringify(cleaned));
  return json({ order: cleaned });
}

function userOrderKey(email) {
  return `user_order:${String(email).toLowerCase()}`;
}

async function readUserOrder(env, email) {
  const v = await env.SNAPSHOT_KV.get(userOrderKey(email));
  if (!v) return [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === "string") : [];
  } catch { return []; }
}

// Per-user "away" calendar — dates where this user shouldn't receive email
// alerts for any of their owned or subscribed configs. Filtered at email
// time (the runner still scans), so each recipient's away list is
// independent: if Alice subscribes to Bob's config and Alice is away,
// only Alice's email is suppressed for that date — Bob still gets one.
async function handleGetAway(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const dates = await readUserAway(env, session.email);
  return json({ dates });
}

async function handlePutAway(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);
  if (!body || !Array.isArray(body.dates)) return json({ error: "expected { dates: [\"YYYY-MM-DD\", ...] }" }, 400);
  if (body.dates.length > 1000) return json({ error: "too many dates" }, 400);
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  const seen = new Set();
  const cleaned = [];
  for (const d of body.dates) {
    if (typeof d !== "string" || !isoRe.test(d) || seen.has(d)) continue;
    // Catch nonsense like "2026-13-40" — Date parsing round-trips bad input.
    const parsed = new Date(`${d}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== d) continue;
    seen.add(d);
    cleaned.push(d);
  }
  cleaned.sort();
  await env.SNAPSHOT_KV.put(awayKey(session.email), JSON.stringify(cleaned));
  return json({ dates: cleaned });
}

function awayKey(email) {
  return `away:${String(email).toLowerCase()}`;
}

async function readUserAway(env, email) {
  const v = await env.SNAPSHOT_KV.get(awayKey(email));
  if (!v) return [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === "string") : [];
  } catch { return []; }
}

// Per-user SMS text-alert opt-in. The sms:<email> record is the TCPA consent
// + opt-out audit log, so it is NEVER deleted — opt-outs flip `status` and
// the record persists (disclosed in privacy.html). Only status === "active"
// records are ever exposed to the runner (via recipient_sms in
// handleInternalConfigs), so pending/stopped/disabled users cannot be texted
// even by a runner bug. The phone:<e164> reverse key enforces one-phone-one-
// account and IS deleted on every opt-out path, so the routable number never
// outlives its use.
//
// Statuses: pending  = consented, OTP not yet entered
//           active   = OTP verified — the only status the runner sees
//           stopped  = texted STOP (carrier-blocked, error 21610) or invalid
//           disabled = turned off in the UI, or admin removed the account

const SMS_DISCLOSURE_VERSION = "v1";             // pins the checkbox text shown at consent
const SMS_OPTOUT_REASONS = ["stop_21610", "invalid_21211"];
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_SENDS_PER_DAY = 3;

function smsKey(email) {
  return `sms:${String(email).toLowerCase()}`;
}

function phoneKey(e164) {
  return `phone:${e164}`;
}

async function readUserSms(env, email) {
  const v = await env.SNAPSHOT_KV.get(smsKey(email));
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}

// US-only E.164. Accepts "6195550134", "1 (619) 555-0134", "+1619…" etc.
// Area codes can't start with 0 or 1, which also rejects obvious garbage.
function normalisePhone(input) {
  if (typeof input !== "string") return "";
  const digits = input.replace(/\D/g, "");
  const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (ten.length !== 10 || ten[0] === "0" || ten[0] === "1") return "";
  return `+1${ten}`;
}

function maskPhone(e164) {
  return e164 ? `(•••) •••-${e164.slice(-4)}` : "";
}

function smsHistoryPush(rec, event) {
  rec.history = [...(rec.history || []), { event, ts: new Date().toISOString() }].slice(-50);
}

async function sha256Hex(s) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function smsSecretsReady(env) {
  return Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER);
}

// SDK-free Twilio send (Cloudflare's documented pattern: plain fetch + Basic
// auth + form body). Missing secrets skip-and-warn like dispatchMonitor —
// SMS being unconfigured must never break enrollment writes or auth.
async function sendSmsViaTwilio(env, to, body) {
  if (!smsSecretsReady(env)) {
    console.warn("TWILIO_* secrets not configured — skipping SMS send");
    return { ok: false, skipped: true };
  }
  const sid = env.TWILIO_ACCOUNT_SID;
  let resp;
  try {
    resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${btoa(`${sid}:${env.TWILIO_AUTH_TOKEN}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: to, From: env.TWILIO_FROM_NUMBER, Body: body }),
    });
  } catch (e) {
    console.error("twilio send fetch failed:", String(e));
    return { ok: false };
  }
  let data = {};
  try { data = await resp.json(); } catch { /* non-JSON error body */ }
  if (resp.status >= 400) {
    console.error("twilio send failed:", resp.status, data.code, data.message);
    return { ok: false, code: data.code };
  }
  return { ok: true };
}

function otpMessage(code) {
  // Doubles as the CTIA-required first-message disclosure (brand, frequency,
  // rates, STOP/HELP). Keep in sync with the TFV filing's sample messages.
  return `SDGolf Monitor: your code is ${code}. Alerts for new tee times; freq varies. Msg&data rates may apply. Reply STOP to opt out, HELP for help.`;
}

// Returns {code, verify} for a fresh OTP, or null when today's send budget
// is exhausted. `prevSends` persists across re-PUTs so cycling phone numbers
// doesn't reset the budget.
async function mintOtp(prevSends) {
  const today = new Date().toISOString().slice(0, 10);
  const sends = prevSends && prevSends.date === today ? { ...prevSends } : { date: today, count: 0 };
  if (sends.count >= OTP_MAX_SENDS_PER_DAY) return null;
  sends.count += 1;
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
  const salt = b64encode(crypto.getRandomValues(new Uint8Array(8)));
  return {
    code,
    verify: {
      code_sha256: await sha256Hex(code + salt),
      salt,
      expires: new Date(Date.now() + OTP_TTL_MS).toISOString(),
      attempts: 0,
      sends,
    },
  };
}

// The carrier told us this number texted STOP (error 21610): reflect that as
// status=stopped so the UI explains the START requirement, and free the
// reverse key. Cannot be cleared from our side — only the user texting START.
async function markSmsStopped(env, email, rec) {
  rec.status = "stopped";
  rec.opt_out_reason = "stop_21610";
  rec.opted_out_at = new Date().toISOString();
  rec.updated_at = rec.opted_out_at;
  delete rec.verify;
  smsHistoryPush(rec, "stop");
  if (rec.phone) await env.SNAPSHOT_KV.delete(phoneKey(rec.phone));
  await env.SNAPSHOT_KV.put(smsKey(email), JSON.stringify(rec));
}

async function handleGetSms(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const rec = await readUserSms(env, session.email);
  const configured = smsSecretsReady(env);
  if (!rec) return json({ status: "none", otp_configured: configured });
  return json({
    status: rec.status,
    phone_masked: maskPhone(rec.phone),
    from_number: configured ? env.TWILIO_FROM_NUMBER : null,
    otp_configured: configured,
  });
}

async function handlePutSms(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);

  // Resend path: re-text a fresh code for an in-flight enrollment. Consent
  // and phone were already recorded by the original PUT.
  if (body?.resend === true) {
    const rec = await readUserSms(env, session.email);
    if (!rec || rec.status !== "pending" || !rec.phone) {
      return json({ error: "no verification in progress" }, 409);
    }
    const minted = await mintOtp(rec.verify?.sends);
    if (!minted) return json({ error: "verification-code limit reached for today — try again tomorrow" }, 429);
    rec.verify = minted.verify;
    rec.updated_at = new Date().toISOString();
    await env.SNAPSHOT_KV.put(smsKey(session.email), JSON.stringify(rec));
    const sent = await sendSmsViaTwilio(env, rec.phone, otpMessage(minted.code));
    if (!sent.ok && sent.code === 21610) {
      await markSmsStopped(env, session.email, rec);
      return json({ error: "this number texted STOP — text START to our number, then enroll again" }, 409);
    }
    return json({ status: "pending", phone_masked: maskPhone(rec.phone), otp_sent: Boolean(sent.ok) });
  }

  const phone = normalisePhone(body?.phone);
  if (!phone) return json({ error: "a valid US mobile number is required" }, 400);
  if (body?.consent !== true) return json({ error: "consent is required" }, 400);

  // One phone, one account — 409 if another email already claimed it.
  const claimJson = await env.SNAPSHOT_KV.get(phoneKey(phone));
  if (claimJson) {
    try {
      const claim = JSON.parse(claimJson);
      if (claim.email && claim.email !== session.email) {
        return json({ error: "this number is already enrolled on another account" }, 409);
      }
    } catch { /* unparseable claim — treat as free */ }
  }

  const existing = await readUserSms(env, session.email);

  // Already verified on this same number: nothing to re-prove.
  if (existing && existing.status === "active" && existing.phone === phone) {
    return json({ status: "active", phone_masked: maskPhone(phone) });
  }

  const minted = await mintOtp(existing?.verify?.sends);
  if (!minted) return json({ error: "verification-code limit reached for today — try again tomorrow" }, 429);

  const now = new Date().toISOString();
  const rec = {
    phone,
    status: "pending",
    consent: {
      ts: now,
      ip: request.headers.get("CF-Connecting-IP") || "",
      disclosure_version: SMS_DISCLOSURE_VERSION,
      url: `${new URL(request.url).origin}/`,
      user_agent: (request.headers.get("User-Agent") || "").slice(0, 400),
    },
    verify: minted.verify,
    history: existing?.history || [],
    created_at: existing?.created_at || now,
    updated_at: now,
  };
  smsHistoryPush(rec, existing ? "re_opt_in" : "opt_in");

  // Free the old reverse key on a phone change before claiming the new one.
  if (existing?.phone && existing.phone !== phone) {
    await env.SNAPSHOT_KV.delete(phoneKey(existing.phone));
  }
  await env.SNAPSHOT_KV.put(phoneKey(phone), JSON.stringify({ email: session.email }));
  await env.SNAPSHOT_KV.put(smsKey(session.email), JSON.stringify(rec));

  const sent = await sendSmsViaTwilio(env, phone, otpMessage(minted.code));
  if (!sent.ok && sent.code === 21610) {
    await markSmsStopped(env, session.email, rec);
    return json({ error: "this number previously texted STOP — text START to our number, then enroll again" }, 409);
  }
  if (!sent.ok && sent.code === 21211) {
    return json({ error: "the carrier rejected this number as invalid — double-check it" }, 400);
  }
  return json({ status: "pending", phone_masked: maskPhone(phone), otp_sent: Boolean(sent.ok) }, existing ? 200 : 201);
}

async function handleVerifySms(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  if (!/^\d{6}$/.test(code)) return json({ error: "enter the 6-digit code" }, 400);
  const rec = await readUserSms(env, session.email);
  if (!rec || rec.status !== "pending" || !rec.verify) {
    return json({ error: "no verification in progress" }, 409);
  }
  if (Date.parse(rec.verify.expires) < Date.now()) {
    return json({ error: "code expired — request a new one" }, 410);
  }
  if (rec.verify.attempts >= OTP_MAX_ATTEMPTS) {
    return json({ error: "too many attempts — request a new code" }, 429);
  }
  const hash = await sha256Hex(code + rec.verify.salt);
  if (!constantTimeEqStr(hash, rec.verify.code_sha256)) {
    rec.verify.attempts += 1;
    await env.SNAPSHOT_KV.put(smsKey(session.email), JSON.stringify(rec));
    const left = OTP_MAX_ATTEMPTS - rec.verify.attempts;
    return json({ error: left > 0 ? `wrong code — ${left} attempt(s) left` : "too many attempts — request a new code" }, 400);
  }
  rec.status = "active";
  rec.verified_at = new Date().toISOString();
  rec.updated_at = rec.verified_at;
  delete rec.verify;
  smsHistoryPush(rec, "verified");
  await env.SNAPSHOT_KV.put(smsKey(session.email), JSON.stringify(rec));
  return json({ status: "active", phone_masked: maskPhone(rec.phone) });
}

async function handleDeleteSms(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const rec = await readUserSms(env, session.email);
  if (!rec) return new Response(null, { status: 204 });
  if (rec.phone) await env.SNAPSHOT_KV.delete(phoneKey(rec.phone));
  rec.status = "disabled";
  rec.opt_out_reason = "ui";
  rec.opted_out_at = new Date().toISOString();
  rec.updated_at = rec.opted_out_at;
  delete rec.verify;
  smsHistoryPush(rec, "ui_disable");
  await env.SNAPSHOT_KV.put(smsKey(session.email), JSON.stringify(rec));
  return new Response(null, { status: 204 });
}

// Shared PII cleanup for admin-driven removals (allow-list drop, account
// reset): flip to disabled — the consent/opt-out log is retained per
// privacy.html — and delete the routable reverse key.
async function disableSmsForEmail(env, email, reason) {
  const rec = await readUserSms(env, email);
  if (!rec) return;
  if (rec.phone) await env.SNAPSHOT_KV.delete(phoneKey(rec.phone));
  if (rec.status === "disabled") return;
  rec.status = "disabled";
  rec.opt_out_reason = reason;
  rec.opted_out_at = new Date().toISOString();
  rec.updated_at = rec.opted_out_at;
  delete rec.verify;
  smsHistoryPush(rec, "admin_disable");
  await env.SNAPSHOT_KV.put(smsKey(email), JSON.stringify(rec));
}

// Runner-reported opt-outs: a send failed with 21610 (recipient texted STOP)
// or 21211 (number invalid). Flip KV so the UI reflects reality within one
// tick. Missing record is fine — the runner retries harmlessly.
async function handleInternalSmsOptout(request, env) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  const body = await safeJson(request);
  const email = normaliseEmail(body?.email);
  const reason = SMS_OPTOUT_REASONS.includes(body?.reason) ? body.reason : "";
  if (!email || !reason) return json({ error: "email and reason (stop_21610|invalid_21211) required" }, 400);
  const rec = await readUserSms(env, email);
  if (!rec) return new Response(null, { status: 204 });
  if (rec.phone) await env.SNAPSHOT_KV.delete(phoneKey(rec.phone));
  rec.status = "stopped";
  rec.opt_out_reason = reason;
  rec.opted_out_at = new Date().toISOString();
  rec.updated_at = rec.opted_out_at;
  delete rec.verify;
  smsHistoryPush(rec, reason === "stop_21610" ? "stop" : "invalid");
  await env.SNAPSHOT_KV.put(smsKey(email), JSON.stringify(rec));
  return new Response(null, { status: 204 });
}

function authSecretsReady(env) {
  return Boolean(env.SNAPSHOT_KV && env.SESSION_SECRET && env.ALLOWED_EMAILS && env.PASSWORD_PEPPER);
}

async function getSession(request, env) {
  if (!env.SESSION_SECRET) return null;
  const token = readCookie(request, COOKIE_NAME);
  if (!token) return null;
  const payload = await verifySession(token, env.SESSION_SECRET);
  if (!payload) return null;
  // Re-verify the user record still exists in KV — admins can revoke a user
  // by removing them from the allow list, which deletes user:<email>.
  // Without this check, a stolen-cookie or removed-user would keep working
  // until the cookie's 30-day expiry.
  if (!env.SNAPSHOT_KV) return null;
  const userRec = await env.SNAPSHOT_KV.get(`user:${payload.email}`);
  if (!userRec) return null;
  return payload;
}

async function sessionResponse(email, env, status) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const token = await signSession({ email, exp }, env.SESSION_SECRET);
  const is_admin = adminEmails(env).includes(email);
  return new Response(JSON.stringify({ email, is_admin }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": cookieHeader(COOKIE_NAME, token, SESSION_TTL_SEC),
    },
  });
}

// ---------- configs CRUD ---------------------------------------------------

async function handleListConfigs(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const configs = await loadAllConfigs(env);
  return json(configs);
}

async function handleCreateConfig(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);
  const err = validateConfigPayload(body);
  if (err) return json({ error: err }, 400);
  const id = `${slugify(body.name)}-${randomIdSuffix()}`;
  const now = new Date().toISOString();
  // Owner == session.email at create time; admin status of the session controls
  // whether the autobook field on the body is honored.
  const config = buildConfig({}, body, {
    id,
    owner: session.email,
    subscribers: [],
    created_at: now,
    updated_at: now,
  }, { allowAutobook: isAdminSession(session, env) });
  await env.SNAPSHOT_KV.put(`config:${id}`, JSON.stringify(config));
  await indexAdd(env, "configs_index", "config:", id);
  await stampPendingConfirmation(env, "create", session.email, id);
  return json(config, 201);
}

async function handleUpdateConfig(request, env, id) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const existing = await readConfig(env, id);
  if (!existing) return json({ error: "not found" }, 404);
  if (existing.owner !== session.email) return json({ error: "forbidden" }, 403);
  const body = await safeJson(request);
  const err = validateConfigPayload(body);
  if (err) return json({ error: err }, 400);
  const updated = buildConfig(existing, body, {
    id: existing.id,
    owner: existing.owner,                            // owner is immutable
    subscribers: existing.subscribers || [],          // can't edit subscribers via PUT
    created_at: existing.created_at,
    updated_at: new Date().toISOString(),
  }, { allowAutobook: isAdminSession(session, env) });
  await env.SNAPSHOT_KV.put(`config:${id}`, JSON.stringify(updated));
  return json(updated);
}

async function handleDeleteConfig(request, env, id) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const existing = await readConfig(env, id);
  if (!existing) return json({ error: "not found" }, 404);
  if (existing.owner !== session.email) return json({ error: "forbidden" }, 403);
  await env.SNAPSHOT_KV.delete(`config:${id}`);
  await indexRemove(env, "configs_index", "config:", id);
  return new Response(null, { status: 204 });
}

async function handleSubscribe(request, env, id, subscribing) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const existing = await readConfig(env, id);
  if (!existing) return json({ error: "not found" }, 404);
  const wasSubscribed = (existing.subscribers || []).includes(session.email);
  const subs = new Set(existing.subscribers || []);
  if (subscribing) subs.add(session.email); else subs.delete(session.email);
  // The owner is implicitly always notified; never let them subscribe themselves.
  subs.delete(existing.owner);
  existing.subscribers = [...subs];
  existing.updated_at = new Date().toISOString();
  await env.SNAPSHOT_KV.put(`config:${id}`, JSON.stringify(existing));
  // Only stamp a confirmation for *new* subscriptions (not re-clicks or unsubscribes).
  if (subscribing && !wasSubscribed && session.email !== existing.owner) {
    await stampPendingConfirmation(env, "subscribe", session.email, id);
  }
  return json(existing);
}

// Email unsubscribe split into GET (confirm page, no side effect) and POST
// (actually unsubscribes). Splitting matters because some email clients and
// corporate link scanners (Outlook Safe Links, antivirus prefetchers) issue
// GETs against URLs in messages to scan them for malware — a GET-driven
// unsubscribe would let those scanners silently opt people out. The
// confirmation page submits a POST so a real human has to click.
//
// The List-Unsubscribe-Post header in the email tells Gmail / Apple Mail
// the URL accepts a one-click POST directly, so users hitting the client's
// built-in Unsubscribe button never see the confirm page. (RFC 8058.)
async function handleUnsubscribeGet(request, env) {
  const url = new URL(request.url);
  const token = url.searchParams.get("t") || "";
  if (!env.RUNNER_SECRET) return unsubPage("Unsubscribe is not configured on this deployment.", 503);
  const payload = await verifyUnsubscribeToken(token, env.RUNNER_SECRET);
  if (!payload) return unsubPage("This unsubscribe link is invalid or has expired.", 400);

  const cfg = await readConfig(env, payload.config_id);
  if (!cfg) return unsubPage("This check set no longer exists — nothing to unsubscribe from.", 404);

  if (payload.email === cfg.owner) {
    return unsubPage(
      `You own <strong>${escapeHtml(cfg.name)}</strong>, so you receive its emails automatically. ` +
      `To stop them, sign in and delete the check set.`,
      200,
    );
  }
  return unsubConfirmPage(token, payload.email, cfg.name);
}

async function handleUnsubscribePost(request, env) {
  const url = new URL(request.url);
  // Token can come from the query string (header-driven one-click) or the
  // form body (confirm-page submit). Accept either.
  let token = url.searchParams.get("t") || "";
  if (!token) {
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/x-www-form-urlencoded")) {
      try {
        const form = await request.formData();
        token = String(form.get("t") || "");
      } catch { /* ignore */ }
    }
  }
  if (!env.RUNNER_SECRET) return unsubPage("Unsubscribe is not configured on this deployment.", 503);
  const payload = await verifyUnsubscribeToken(token, env.RUNNER_SECRET);
  if (!payload) return unsubPage("This unsubscribe link is invalid or has expired.", 400);

  const cfg = await readConfig(env, payload.config_id);
  if (!cfg) return unsubPage("This check set no longer exists — nothing to unsubscribe from.", 404);

  if (payload.email === cfg.owner) {
    return unsubPage(
      `You own <strong>${escapeHtml(cfg.name)}</strong>, so you receive its emails automatically. ` +
      `To stop them, sign in and delete the check set.`,
      200,
    );
  }
  const subs = new Set(cfg.subscribers || []);
  if (subs.delete(payload.email)) {
    cfg.subscribers = [...subs];
    cfg.updated_at = new Date().toISOString();
    await env.SNAPSHOT_KV.put(`config:${cfg.id}`, JSON.stringify(cfg));
  }
  return unsubPage(
    `Unsubscribed <strong>${escapeHtml(payload.email)}</strong> from <strong>${escapeHtml(cfg.name)}</strong>. ` +
    `You will no longer receive new-tee-time emails for this check set.`,
    200,
  );
}

function unsubConfirmPage(token, email, setName) {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Unsubscribe — sdgolf</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 520px; margin: 80px auto; padding: 0 20px; color: #222; line-height: 1.5; }
  .card { background: #fff; border: 1px solid #e5e5e5; border-radius: 8px; padding: 28px; }
  a { color: #1565c0; }
  h1 { font-size: 18px; margin: 0 0 12px 0; }
  button { background: #1565c0; color: #fff; border: 0; padding: 10px 20px; border-radius: 6px; font-size: 14px; cursor: pointer; }
  button:hover { background: #0d47a1; }
</style></head>
<body><div class="card">
  <h1>sdgolf</h1>
  <p>Unsubscribe <strong>${escapeHtml(email)}</strong> from <strong>${escapeHtml(setName)}</strong>?</p>
  <form method="POST" action="/api/unsubscribe">
    <input type="hidden" name="t" value="${escapeHtml(token)}">
    <button type="submit">Unsubscribe</button>
  </form>
  <p><a href="/">Back to sdgolf</a></p>
</div></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function verifyUnsubscribeToken(token, secret) {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await hmacSha256(secret, body);
  if (!constantTimeEqStr(sig, expected)) return null;
  let payload;
  try { payload = JSON.parse(b64urlDecodeStr(body)); } catch { return null; }
  if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
  if (typeof payload.email !== "string") return null;
  if (typeof payload.config_id !== "string") return null;
  return payload;
}

function unsubPage(message, status) {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Unsubscribe — sdgolf</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 520px; margin: 80px auto; padding: 0 20px; color: #222; line-height: 1.5; }
  .card { background: #fff; border: 1px solid #e5e5e5; border-radius: 8px; padding: 28px; }
  a { color: #1565c0; }
  h1 { font-size: 18px; margin: 0 0 12px 0; }
</style></head>
<body><div class="card"><h1>sdgolf</h1><p>${message}</p><p><a href="/">Back to sdgolf</a></p></div></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// ---------- one-click "Book now" ------------------------------------------
//
// Two entry points share the same dry-run booking path:
//   - /api/book?t=TOKEN     (from email link; GET shows confirm page, POST
//                           executes; pattern mirrors unsubscribe so email
//                           scanners can't trigger a real charge with a GET)
//   - /api/book/now         (from in-app button; auth'd + JSON, no token)
//
// Currently dry-run: both endpoints write a `book:{slot_key}` KV record
// (acts as dedup so the same slot can't be double-booked) and respond with
// "would have booked". When the real ForeUp POST is wired up, swap the
// stub `simulateBooking` call for the actual request.

// Booking is restricted to whichever account owns the runner's ForeUp login
// (matches the runner's AUTOBOOK_OWNER_EMAIL gating). Without this, a
// subscriber could trigger a charge on the runner's card.
function bookingOwnerEmail(env) {
  // Worker secret; unset disables the owner Book actions entirely.
  return (env.AUTOBOOK_OWNER_EMAIL || "").trim().toLowerCase();
}

function slotKey(s) {
  return `${s.target}|${s.date}|${s.time}|${s.holes}`;
}

async function mintBookToken(slot, configId, secret) {
  // exp = min(now + 7d, slot tee-off). The link is useless after the tee
  // time anyway, and shorter TTL limits replay if a forwarded email leaks.
  const teeoff = teeoffEpoch(slot.date, slot.time);
  const cap = Math.floor(Date.now() / 1000) + 7 * 86400;
  const exp = teeoff ? Math.min(cap, teeoff) : cap;
  const payload = {
    config_id: configId,
    target: slot.target,
    date: slot.date,
    time: slot.time,
    holes: Number(slot.holes),
    players: Number(slot.players ?? slot.available_spots ?? 4),
    exp,
  };
  const body = b64urlEncodeStr(JSON.stringify(payload));
  const sig = await hmacSha256(secret, body);
  return `${body}.${sig}`;
}

async function verifyBookToken(token, secret) {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await hmacSha256(secret, body);
  if (!constantTimeEqStr(sig, expected)) return null;
  let p;
  try { p = JSON.parse(b64urlDecodeStr(body)); } catch { return null; }
  if (typeof p.exp !== "number" || p.exp < Math.floor(Date.now() / 1000)) return null;
  for (const k of ["config_id", "target", "date", "time"]) {
    if (typeof p[k] !== "string" || !p[k]) return null;
  }
  if (!Number.isFinite(p.holes) || !Number.isFinite(p.players)) return null;
  return p;
}

function teeoffEpoch(dateStr, timeStr) {
  // San Diego is Pacific. The runner enforces a 3h lead time on autobook,
  // but the email "Book" button is user-initiated — we only cap at tee-off.
  // For Universal Time conversion we approximate the offset (PDT = -07:00,
  // PST = -08:00). DST transitions are rare enough that being off by an
  // hour twice a year doesn't matter for an upper-bound expiry.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) return null;
  const iso = `${dateStr}T${timeStr}:00-07:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

async function handleBookGet(request, env) {
  const url = new URL(request.url);
  const token = url.searchParams.get("t") || "";
  if (!env.RUNNER_SECRET) return bookPage("Booking is not configured on this deployment.", 503);
  const payload = await verifyBookToken(token, env.RUNNER_SECRET);
  if (!payload) return bookPage("This booking link is invalid or has expired.", 400);
  const cfg = await readConfig(env, payload.config_id);
  if (!cfg) return bookPage("That subscription no longer exists.", 404);
  if ((cfg.owner || "").toLowerCase() !== bookingOwnerEmail(env)) {
    return bookPage("Only the account that owns the runner's ForeUp login can book.", 403);
  }
  // Dedup check — show "already booked" instead of confirm page if there's
  // a record for this slot already (could be from a prior click or autobook).
  const existing = await env.SNAPSHOT_KV.get(`book:${slotKey(payload)}`);
  if (existing) return bookPage(`This slot was already booked (${escapeHtml(existing)}).`, 200);
  return bookConfirmPage(token, payload);
}

async function handleBookPost(request, env) {
  const url = new URL(request.url);
  let token = url.searchParams.get("t") || "";
  if (!token) {
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/x-www-form-urlencoded")) {
      try { token = String((await request.formData()).get("t") || ""); } catch { /* ignore */ }
    }
  }
  if (!env.RUNNER_SECRET) return bookPage("Booking is not configured on this deployment.", 503);
  const payload = await verifyBookToken(token, env.RUNNER_SECRET);
  if (!payload) return bookPage("This booking link is invalid or has expired.", 400);
  const cfg = await readConfig(env, payload.config_id);
  if (!cfg) return bookPage("That subscription no longer exists.", 404);
  if ((cfg.owner || "").toLowerCase() !== bookingOwnerEmail(env)) {
    return bookPage("Only the account that owns the runner's ForeUp login can book.", 403);
  }
  const result = await simulateBooking(env, cfg, payload);
  if (result.alreadyBooked) {
    return bookPage(`This slot was already booked (${escapeHtml(result.at)}).`, 200);
  }
  return bookPage(bookSuccessHtml(payload, /* dryRun */ true), 200);
}

async function handleBookNow(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  if (!isAdminSession(session, env)) return json({ error: "admin only" }, 403);
  const body = await safeJson(request);
  if (!body || typeof body !== "object") return json({ error: "invalid body" }, 400);
  for (const k of ["config_id", "target", "date", "time"]) {
    if (typeof body[k] !== "string" || !body[k]) return json({ error: `${k} required` }, 400);
  }
  const holes = Number(body.holes);
  const players = Number(body.players);
  if (!Number.isFinite(holes) || !Number.isFinite(players)) {
    return json({ error: "holes and players must be numbers" }, 400);
  }
  const cfg = await readConfig(env, body.config_id);
  if (!cfg) return json({ error: "subscription not found" }, 404);
  if (cfg.owner !== session.email) return json({ error: "not the owner" }, 403);
  if ((cfg.owner || "").toLowerCase() !== bookingOwnerEmail(env)) {
    return json({ error: "owner does not match runner account" }, 403);
  }
  const slot = { target: body.target, date: body.date, time: body.time, holes, players };
  const result = await simulateBooking(env, cfg, slot);
  if (result.alreadyBooked) return json({ booked: false, already: true, at: result.at }, 409);
  return json({ booked: true, dry_run: true, slot });
}

async function simulateBooking(env, cfg, slot) {
  // Dry-run: record-and-return. The real ForeUp POST goes here once we have
  // the captured request shape — it should run BEFORE the KV write so we
  // don't claim "booked" for a slot the API rejected.
  const key = `book:${slotKey(slot)}`;
  const existing = await env.SNAPSHOT_KV.get(key);
  if (existing) return { alreadyBooked: true, at: existing };
  const at = new Date().toISOString();
  // 60-day TTL — long enough to cover any reasonable booking window.
  await env.SNAPSHOT_KV.put(key, at, { expirationTtl: 60 * 86400 });
  console.log(`book(dry-run): ${cfg.id} ${slotKey(slot)} at ${at}`);
  return { alreadyBooked: false, at };
}

function bookConfirmPage(token, p) {
  const slotLine = `${escapeHtml(p.date)} ${escapeHtml(p.time)} · ${escapeHtml(p.target)} · ${escapeHtml(String(p.players))} player(s) · ${escapeHtml(String(p.holes))} holes`;
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Book tee time — sdgolf</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 520px; margin: 80px auto; padding: 0 20px; color: #222; line-height: 1.5; }
  .card { background: #fff; border: 1px solid #e5e5e5; border-radius: 8px; padding: 28px; }
  a { color: #1565c0; }
  h1 { font-size: 18px; margin: 0 0 12px 0; }
  .slot { font-family: ui-monospace, monospace; background: #f5f5f5; padding: 10px; border-radius: 4px; margin: 14px 0; }
  button { background: #1565c0; color: #fff; border: 0; padding: 12px 24px; border-radius: 6px; font-size: 14px; cursor: pointer; font-weight: 600; }
  button:hover { background: #0d47a1; }
  .note { color: #888; font-size: 12px; margin-top: 18px; }
</style></head>
<body><div class="card">
  <h1>sdgolf — confirm booking</h1>
  <p>Book this tee time?</p>
  <div class="slot">${slotLine}</div>
  <form method="POST" action="/api/book">
    <input type="hidden" name="t" value="${escapeHtml(token)}">
    <button type="submit">Book now</button>
  </form>
  <p class="note">Dry-run mode: a record is logged but no actual ForeUp booking is placed yet.</p>
  <p><a href="/">Back to sdgolf</a></p>
</div></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function bookSuccessHtml(p, dryRun) {
  const verb = dryRun ? "Would have booked" : "Booked";
  const slotLine = `${escapeHtml(p.date)} ${escapeHtml(p.time)} · ${escapeHtml(p.target)} · ${escapeHtml(String(p.players))} player(s) · ${escapeHtml(String(p.holes))} holes`;
  const note = dryRun
    ? `<p class="note">Dry-run mode: this records the click but no real ForeUp booking was placed. ` +
      `Once the real booking call is wired up, this page will show your reservation confirmation.</p>`
    : "";
  return `<strong>${verb}</strong> the following tee time:<div class="slot" style="font-family:ui-monospace,monospace;background:#f5f5f5;padding:10px;border-radius:4px;margin:14px 0">${slotLine}</div>${note}`;
}

function bookPage(message, status) {
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Book tee time — sdgolf</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 520px; margin: 80px auto; padding: 0 20px; color: #222; line-height: 1.5; }
  .card { background: #fff; border: 1px solid #e5e5e5; border-radius: 8px; padding: 28px; }
  a { color: #1565c0; }
  h1 { font-size: 18px; margin: 0 0 12px 0; }
  .note { color: #888; font-size: 12px; margin-top: 18px; }
</style></head>
<body><div class="card"><h1>sdgolf</h1><p>${message}</p><p><a href="/">Back to sdgolf</a></p></div></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function handleInternalConfigs(request, env) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  const configs = await loadAllConfigs(env);
  // Decorate each config with the away-dates of its recipients (owner +
  // subscribers) so the runner can filter outgoing emails per-recipient
  // without an extra round-trip per address. Each recipient's away list
  // is small enough that bundling here is cheaper than a second endpoint.
  const recipients = new Set();
  for (const cfg of configs) {
    if (cfg.owner) recipients.add(cfg.owner.toLowerCase());
    for (const s of cfg.subscribers || []) {
      if (typeof s === "string" && s) recipients.add(s.toLowerCase());
    }
  }
  const awayByEmail = {};
  // Verified SMS enrollments ride along the same pass: only status="active"
  // records are exposed, so the runner cannot text an unverified or
  // opted-out number even by bug.
  const smsByEmail = {};
  await Promise.all([...recipients].map(async (email) => {
    const [dates, sms] = await Promise.all([readUserAway(env, email), readUserSms(env, email)]);
    if (dates.length) awayByEmail[email] = dates;
    if (sms && sms.status === "active" && sms.phone) {
      smsByEmail[email] = { phone: sms.phone };
    }
  }));
  for (const cfg of configs) {
    const map = {};
    const smsMap = {};
    const consider = (addr) => {
      const norm = (addr || "").toLowerCase();
      if (!norm) return;
      if (awayByEmail[norm]) map[norm] = awayByEmail[norm];
      if (smsByEmail[norm]) smsMap[norm] = smsByEmail[norm];
    };
    consider(cfg.owner);
    for (const s of cfg.subscribers || []) consider(s);
    if (Object.keys(map).length) cfg.recipient_away = map;
    if (Object.keys(smsMap).length) cfg.recipient_sms = smsMap;
  }
  return json(configs);
}

// ForeUp's WAF intermittently 403s requests from GitHub's shared Actions
// runner IPs (IP-reputation filtering on cloud egress ranges). Cloudflare's
// egress has far better reputation, so the runner tunnels every ForeUp call
// through here instead of hitting foreupsoftware.com directly. This is a thin
// transparent proxy: it forwards method/path/query/body + the handful of
// headers ForeUp cares about, and relays the response status, content-type,
// and Set-Cookie back. PHPSESSID is host-only, so the runner's requests.Session
// scopes it to this Worker's host and replays it across the login handshake
// with no cookie rewriting needed. Scoped to one upstream host and gated by
// RUNNER_SECRET, so it is not an open proxy.
const FOREUP_ORIGIN = "https://foreupsoftware.com";
const FOREUP_FORWARD_HEADERS = [
  "user-agent", "accept", "content-type",
  "x-requested-with", "api-key", "x-authorization", "cookie",
];

async function handleInternalForeup(request, env, upstreamPath) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  const url = new URL(request.url);
  const target = `${FOREUP_ORIGIN}${upstreamPath}${url.search}`;

  // Whitelist forwarded headers: deliberately drop Authorization (that's our
  // runner secret, not ForeUp's) and anything CF-injected (cf-*, x-forwarded-*).
  const fwd = new Headers();
  for (const h of FOREUP_FORWARD_HEADERS) {
    const v = request.headers.get(h);
    if (v) fwd.set(h, v);
  }
  const method = request.method;
  const body = (method === "GET" || method === "HEAD") ? undefined : await request.arrayBuffer();

  let upstream;
  try {
    upstream = await fetch(target, { method, headers: fwd, body, redirect: "manual" });
  } catch (e) {
    return json({ error: "foreup upstream fetch failed", detail: String(e) }, 502);
  }

  // Build a fresh response: copy content-type + Set-Cookie only. We read the
  // (already-decoded) body as bytes and omit Content-Encoding/Length so the
  // client never sees an encoding mismatch.
  const out = new Headers();
  const ct = upstream.headers.get("content-type");
  if (ct) out.set("content-type", ct);
  for (const c of upstream.headers.getSetCookie()) out.append("set-cookie", c);
  const buf = await upstream.arrayBuffer();
  return new Response(buf, { status: upstream.status, headers: out });
}

async function handleInternalPending(request, env) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  const ids = await loadIndex(env, "pending_index", "pending:");
  const values = await Promise.all(ids.map(id => env.SNAPSHOT_KV.get(`pending:${id}`)));
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const v = values[i];
    if (!v) continue;
    try { out.push({ key: `pending:${ids[i]}`, ...JSON.parse(v) }); } catch { /* skip */ }
  }
  return json(out);
}

async function handleInternalPendingDelete(request, env, id) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  await env.SNAPSHOT_KV.delete(`pending:${id}`);
  await indexRemove(env, "pending_index", "pending:", id);
  return new Response(null, { status: 204 });
}

function checkRunnerSecret(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return Boolean(env.RUNNER_SECRET) && constantTimeEqStr(provided, env.RUNNER_SECRET);
}

async function handleBugReport(request, env) {
  const session = await requireSession(request, env);
  if (session instanceof Response) return session;
  const body = await safeJson(request);
  const description = typeof body?.description === "string" ? body.description.trim() : "";
  if (!description) return json({ error: "description required" }, 400);
  // Cap field sizes so a malicious payload can't blow up KV. KV values can
  // be up to 25 MiB but we don't need anything close to that.
  const trim = (s, n) => typeof s === "string" ? s.slice(0, n) : "";
  const id = `${Date.now().toString(36)}-${randomIdSuffix()}`;
  const record = {
    id,
    email: session.email,
    description: trim(description, 8000),
    view: trim(body?.view, 200),
    user_agent: trim(body?.user_agent, 400),
    url: trim(body?.url, 500),
    logs: Array.isArray(body?.logs) ? body.logs.slice(-100) : [],
    ts: new Date().toISOString(),
  };
  await env.SNAPSHOT_KV.put(`bug:${id}`, JSON.stringify(record));
  await indexAdd(env, "bug_index", "bug:", id);
  return json({ id }, 201);
}

async function handleInternalBugs(request, env) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  const ids = await loadIndex(env, "bug_index", "bug:");
  const values = await Promise.all(ids.map(id => env.SNAPSHOT_KV.get(`bug:${id}`)));
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const v = values[i];
    if (!v) continue;
    try { out.push({ key: `bug:${ids[i]}`, ...JSON.parse(v) }); } catch { /* skip */ }
  }
  return json(out);
}

async function handleInternalBugDelete(request, env, id) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  await env.SNAPSHOT_KV.delete(`bug:${id}`);
  await indexRemove(env, "bug_index", "bug:", id);
  return new Response(null, { status: 204 });
}

async function handleInternalWelcomes(request, env) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  const ids = await loadIndex(env, "welcome_index", "welcome:");
  const values = await Promise.all(ids.map(id => env.SNAPSHOT_KV.get(`welcome:${id}`)));
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const v = values[i];
    if (!v) continue;
    try { out.push({ key: `welcome:${ids[i]}`, ...JSON.parse(v) }); } catch { /* skip */ }
  }
  return json(out);
}

async function handleInternalWelcomeDelete(request, env, id) {
  if (!checkRunnerSecret(request, env)) return json({ error: "forbidden" }, 403);
  await env.SNAPSHOT_KV.delete(`welcome:${id}`);
  await indexRemove(env, "welcome_index", "welcome:", id);
  return new Response(null, { status: 204 });
}

async function stampPendingConfirmation(env, action, email, configId) {
  const id = `${Date.now().toString(36)}-${randomIdSuffix()}`;
  const record = { id, action, email, config_id: configId, ts: new Date().toISOString() };
  await env.SNAPSHOT_KV.put(`pending:${id}`, JSON.stringify(record));
  await indexAdd(env, "pending_index", "pending:", id);
}

async function requireSession(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "not signed in" }, 401);
  return session;
}

async function readConfig(env, id) {
  if (!/^[a-z0-9-]{1,128}$/.test(id)) return null;
  const v = await env.SNAPSHOT_KV.get(`config:${id}`);
  return v ? JSON.parse(v) : null;
}

async function loadAllConfigs(env) {
  const ids = await loadIndex(env, "configs_index", "config:");
  const values = await Promise.all(ids.map(id => env.SNAPSHOT_KV.get(`config:${id}`)));
  const out = [];
  for (const v of values) if (v) out.push(JSON.parse(v));
  return out;
}

// Maintain a JSON index per prefix so reads don't need KV list operations.
// Lists count against a small daily free-tier quota (1k/day); reads have a
// huge one (100k). Lazy bootstrap: first read of a missing index does a
// one-time list to populate it, so this is safe to roll out without a
// migration script.
async function loadIndex(env, indexKey, listPrefix) {
  const cached = await env.SNAPSHOT_KV.get(indexKey);
  if (cached) {
    try {
      const arr = JSON.parse(cached);
      if (Array.isArray(arr)) return arr;
    } catch { /* fall through to rebuild */ }
  }
  const ids = [];
  let cursor;
  do {
    const page = await env.SNAPSHOT_KV.list({ prefix: listPrefix, cursor });
    for (const k of page.keys) ids.push(k.name.slice(listPrefix.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await env.SNAPSHOT_KV.put(indexKey, JSON.stringify(ids));
  return ids;
}

async function indexAdd(env, indexKey, listPrefix, id) {
  const ids = await loadIndex(env, indexKey, listPrefix);
  if (ids.includes(id)) return;
  ids.push(id);
  await env.SNAPSHOT_KV.put(indexKey, JSON.stringify(ids));
}

async function indexRemove(env, indexKey, listPrefix, id) {
  const ids = await loadIndex(env, indexKey, listPrefix);
  const next = ids.filter(x => x !== id);
  if (next.length === ids.length) return;
  await env.SNAPSHOT_KV.put(indexKey, JSON.stringify(next));
}

function buildConfig(existing, body, overrides, { allowAutobook = false } = {}) {
  // Autobook commits real money on the runner's shared ForeUp account, so the
  // field is admin-only at write time. Non-admin writes silently drop it (they
  // can't see the control either). An existing value is preserved across an
  // admin's edits but cannot be introduced by a non-admin.
  const autobook = allowAutobook
    ? normalizeAutobook(body.autobook, existing.autobook)
    : (existing.autobook || undefined);
  const out = {
    name: typeof body.name === "string" ? body.name : existing.name,
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : (existing.enabled ?? true),
    targets: Array.isArray(body.targets) ? body.targets : (existing.targets || []),
    dates: body.dates && typeof body.dates === "object" ? body.dates : (existing.dates || {}),
    filter: body.filter && typeof body.filter === "object" ? body.filter : (existing.filter || {}),
    ...overrides,
  };
  if (autobook) out.autobook = autobook;
  return out;
}

function normalizeAutobook(incoming, existing) {
  // Single source of truth for the autobook schema. Currently just `enabled`;
  // future fields (max_players, cart, etc.) land here.
  const src = (incoming && typeof incoming === "object") ? incoming : existing;
  if (!src) return undefined;
  return { enabled: Boolean(src.enabled) };
}

function validateConfigPayload(body) {
  if (!body || typeof body !== "object") return "invalid body";
  if (!body.name || typeof body.name !== "string") return "name required";
  if (!Array.isArray(body.targets) || body.targets.length === 0) return "at least one target required";
  if (!body.dates || typeof body.dates !== "object") return "dates required";
  if (!body.filter || typeof body.filter !== "object") return "filter required";
  return null;
}

function slugify(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "set";
}

function randomIdSuffix() {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ---------- crypto helpers -------------------------------------------------

async function hashPassword(password, env) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password + env.PASSWORD_PEPPER, salt, PBKDF2_ITERATIONS);
  return {
    version: PASSWORD_HASH_VERSION,
    hash: b64encode(bits),
    salt: b64encode(salt),
    iterations: PBKDF2_ITERATIONS,
  };
}

async function verifyPassword(password, stored, env) {
  if (!stored?.hash || !stored?.salt || !stored?.iterations) return false;
  const salt = b64decode(stored.salt);
  // v2 records were hashed as (password + pepper). v1 (no version field) used
  // password alone. Keep both verification paths so existing users keep
  // working until they next log in and get auto-upgraded.
  const input = stored.version === 2 ? password + env.PASSWORD_PEPPER : password;
  const bits = await pbkdf2(input, salt, stored.iterations);
  return constantTimeEqBytes(bits, b64decode(stored.hash));
}


async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function signSession(payload, secret) {
  const body = b64urlEncodeStr(JSON.stringify(payload));
  const sig = await hmacSha256(secret, body);
  return `${body}.${sig}`;
}

async function verifySession(token, secret) {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await hmacSha256(secret, body);
  if (!constantTimeEqStr(sig, expected)) return null;
  let payload;
  try { payload = JSON.parse(b64urlDecodeStr(body)); } catch { return null; }
  if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
  if (typeof payload.email !== "string") return null;
  return payload;
}

async function hmacSha256(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64urlEncodeBytes(new Uint8Array(sig));
}

function constantTimeEqBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function constantTimeEqStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- cookie + json helpers -----------------------------------------

function readCookie(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function cookieHeader(name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"];
  if (maxAgeSec === 0) parts.push("Max-Age=0");
  else if (maxAgeSec) parts.push(`Max-Age=${maxAgeSec}`);
  return parts.join("; ");
}

async function safeJson(request) {
  try { return await request.json(); } catch { return null; }
}

function normaliseEmail(s) {
  if (typeof s !== "string") return "";
  const trimmed = s.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : "";
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// ---------- base64 helpers ------------------------------------------------

function b64encode(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64decode(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlEncodeBytes(bytes) {
  return b64encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlEncodeStr(s) {
  return b64urlEncodeBytes(new TextEncoder().encode(s));
}

function b64urlDecodeStr(s) {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(s.length + (4 - (s.length % 4)) % 4, "=");
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
