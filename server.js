/* Coach Fulfillment System — zero-dependency Node server (Node 22+). */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { db, hashPw, checkPw, getMeta, setMeta, log, resolveClient, normName, findClientByKeapId, createPasswordReset, consumePasswordReset, snapshotClientMonth, ensureCurrentMonthSnapshot, clientOwnerForMonth, teamNames, teamRow, teamLedBy, setTeamLead, mirrorTeamsMeta, leadIssues, DB_PATH, parseCycleLabel, getLastVisitForContract, getIncompleteVisitsByContract, findExistingVisit, validateCycleSequence, getNextCycleNumber, findOrCreateVisit } = require('./db.js');
const { sendMail } = require('./mail.js');

const PORT = process.env.PORT || 3000;
const SECRET = getMeta('secret');
const PUB = path.join(__dirname, 'public');
const MIME = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.json':'application/json', '.png':'image/png', '.svg':'image/svg+xml', '.ico':'image/x-icon' };

/* ---------- Google SSO (OAuth 2.0 / OIDC "Sign in with Google") ----------
   Adds an alternate login path alongside the existing email/password login —
   it never replaces it. Deliberately does NOT auto-create accounts: SSO only
   ever signs in a user who already exists (created by an admin the normal
   way), the same access-control model as today. Set these three env vars on
   Render to turn it on; until GOOGLE_CLIENT_ID is set, the button is hidden
   and these routes 404 harmlessly.
     GOOGLE_CLIENT_ID       — from the OAuth client in Google Cloud Console
     GOOGLE_CLIENT_SECRET   — from the same OAuth client
     GOOGLE_ALLOWED_DOMAIN  — e.g. chriscollinsinc.com; Google accounts outside
                              this Workspace domain are rejected even if a user
                              row somehow matched by email. */
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_ALLOWED_DOMAIN = (process.env.GOOGLE_ALLOWED_DOMAIN || '').toLowerCase();
function googleRedirectUri(req){
  const publicDomain = process.env.PUBLIC_DOMAIN || '';
  let domain = publicDomain || (req.headers['x-forwarded-host'] || req.headers.host);
  // Google OAuth only accepts base domains (ccicoach.com), not subdomains (www.ccicoach.com)
  // Strip www. prefix if present so Google's domain validation passes
  if(domain.startsWith('www.')) domain = domain.slice(4);
  return `https://${domain}/auth/google/callback`;
}
async function handleGoogleStart(req, res){
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = googleRedirectUri(req);
  console.log("[OAuth Start]", { "PUBLIC_DOMAIN": process.env.PUBLIC_DOMAIN, "x-forwarded-host": req.headers["x-forwarded-host"], "host": req.headers.host, "redirect_uri": redirectUri });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  if(GOOGLE_ALLOWED_DOMAIN) params.set('hd', GOOGLE_ALLOWED_DOMAIN); // Workspace hint only — we verify server-side too
  res.writeHead(302, {
    Location: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
    'Set-Cookie': `ssostate=${encodeURIComponent(sign(state))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,
  });
  res.end();
}
async function handleGoogleCallback(req, res, url){
  const fail = (reason) => { res.writeHead(302, { Location: `?ssoerror=${encodeURIComponent(reason)}` }); res.end(); };
  try{
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookieMatch = /(?:^|;\s*)ssostate=([^;]+)/.exec(req.headers.cookie || '');
    const cookieState = unsign(cookieMatch && decodeURIComponent(cookieMatch[1]));
    if(!code || !state || !cookieState || cookieState !== state) return fail('bad_state');

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: googleRedirectUri(req), grant_type: 'authorization_code',
      }),
    });
    const tokenJson = await tokenRes.json();
    if(!tokenRes.ok || !tokenJson.access_token) return fail('token_exchange_failed');

    const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + tokenJson.access_token },
    });
    const info = await infoRes.json();
    if(!infoRes.ok || !info.email) return fail('userinfo_failed');
    if(!info.email_verified) return fail('email_not_verified');
    const domain = String(info.email).split('@')[1] || '';
    if(GOOGLE_ALLOWED_DOMAIN && domain.toLowerCase() !== GOOGLE_ALLOWED_DOMAIN) return fail('wrong_domain');

    const u = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(String(info.email).toLowerCase().trim());
    if(!u) return fail('no_account'); // real account required — SSO signs in, it never provisions

    log(u.email, 'login.google_sso', '');
    res.writeHead(302, {
      Location: '/',
      'Set-Cookie': [
        sessionCookie(String(u.id)),
        'ssostate=; Path=/; Max-Age=0',
      ],
    });
    res.end();
  }catch(e){
    console.error('Google SSO callback error:', e);
    fail('server_error');
  }
}

/* ---------- Keap REST helper (server-side, for webhook enrichment + hook verify) ---------- */
const KEAP_TOKEN = process.env.KEAP_TOKEN || '';
const KEAP_BASE = process.env.KEAP_BASE || 'https://api.infusionsoft.com/crm/rest';
async function keapGet(p){
  if(!KEAP_TOKEN) return { ok:false, status:0, json:null };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout after 10s')), 10000);
  try{
    const r = await fetch(KEAP_BASE + p, { headers: { Authorization: 'Bearer ' + KEAP_TOKEN, Accept: 'application/json' }, signal: ctrl.signal });
    const t = await r.text(); let j = null; try{ j = JSON.parse(t); }catch(e){}
    return { ok: r.ok, status: r.status, json: j };
  }catch(e){ return { ok:false, status:0, json:null, error:String(e && e.message || e) }; }
  finally{ clearTimeout(timer); }
}
async function keapPost(p, body){
  if(!KEAP_TOKEN) return { ok:false, status:0, json:null };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout after 10s')), 10000);
  try{
    const r = await fetch(KEAP_BASE + p, { method:'POST', headers: { Authorization: 'Bearer ' + KEAP_TOKEN, 'Content-Type':'application/json', Accept: 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
    const t = await r.text(); let j = null; try{ j = JSON.parse(t); }catch(e){}
    return { ok: r.ok, status: r.status, json: j };
  }catch(e){ return { ok:false, status:0, json:null, error:String(e && e.message || e) }; }
  finally{ clearTimeout(timer); }
}

/* ---------- auth ---------- */
const sign = v => v + '.' + crypto.createHmac('sha256', SECRET).update(v).digest('hex').slice(0, 32);
const unsign = t => { if(!t) return null; const i = t.lastIndexOf('.'); if(i < 0) return null;
  const v = t.slice(0, i); return sign(v) === t ? v : null; };
/* Sessions carry an issued-at timestamp and expire after SESSION_IDLE_HOURS of
   inactivity (default 24h) — activity slides the window via a refreshed cookie in
   the dispatcher below. Pre-timestamp cookies (no '|') just force one re-login. */
const SESSION_IDLE_MS = (parseFloat(process.env.SESSION_IDLE_HOURS) || 24) * 60 * 60 * 1000;
const sessionCookie = id => `cfs=${encodeURIComponent(sign(id + '|' + Date.now()))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
function currentUser(req){
  const m = /(?:^|;\s*)cfs=([^;]+)/.exec(req.headers.cookie || '');
  const v = unsign(m && decodeURIComponent(m[1]));
  if(!v) return null;
  const [id, issuedAt] = v.split('|');
  if(!issuedAt) return null; // legacy cookie format — re-login once
  const age = Date.now() - (+issuedAt || 0);
  if(age > SESSION_IDLE_MS) return null;
  const u = db.prepare('SELECT id,email,name,role,team,coach_id,active FROM users WHERE id=?').get(+id);
  if(!u || !u.active) return null;
  // A coach who has left can't use the app, whatever the user row says — this also signs
  // out anyone deactivated before offboarding switched logins off (2026-10-16).
  if(u.coach_id && u.role !== 'admin'){
    const lc = db.prepare('SELECT active FROM coaches WHERE id=?').get(u.coach_id);
    if(lc && !lc.active) return null;
  }
  // The coach record is the single source of truth for a coach-linked account's team:
  // that's the field a lead edits when moving someone between teams, and everything
  // downstream (nav, team overview, to-schedule list, canEditTeam) reads user.team.
  // Deriving it here means the two can never disagree, even if a row drifted earlier
  // or some other path writes coaches.team without updating the login.
  if(u.coach_id){
    const c = db.prepare('SELECT team FROM coaches WHERE id=?').get(u.coach_id);
    if(c && c.team) u.team = c.team;
  }
  u._cookieAge = age;
  return u;
}

/* ---------- tiny router ---------- */
const routes = [];
const route = (method, pattern, roles, fn) => routes.push({ method, pattern, roles, fn });
function send(res, code, body, headers = {}){
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(data);
}
const err = (res, code, msg) => send(res, code, { error: msg });

/* ---------- shared checks ---------- */
function canEditTeam(user, team){
  if(user.role === 'admin') return true;
  // lead/sales/coach are all scoped to their own single team the same way — this
  // only matters on routes whose own role allowlist admits sales/coach in the first
  // place (currently just the week-block route below), so broadening it here can't
  // widen access to contracts, visit placement, etc. which stay admin/lead-only via
  // their route-level allowlists regardless of what this function returns.
  if(user.role === 'lead' || user.role === 'sales' || user.role === 'coach') return !team || user.team === team;
  return false;
}
function snapMonday(iso){
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  return d.toISOString().slice(0, 10);
}
function cellFree(coachId, week, ignoreVisit){
  const b = db.prepare('SELECT 1 FROM blocks WHERE coach_id=? AND week=?').get(coachId, week);
  if(b) return false;
  const v = db.prepare('SELECT id FROM visits WHERE cal_coach=? AND cal_week=? AND completed=0').get(coachId, week);
  return !v || v.id === ignoreVisit;
}
const getVisit = id => db.prepare('SELECT * FROM visits WHERE id=?').get(+id);
const getCoach = id => db.prepare('SELECT * FROM coaches WHERE id=?').get(id);

/* ----- contracts & visits (shared so Keap-assigned contracts generate the same way) ----- */
const INTERVAL = { 'Monthly':1, 'Semi-Monthly':2, 'Quarterly':3, 'Bi-Annual':6, 'LID (Purchase)':0, '6 Visits Monthly':1 };
const CYCLE_LEN = { 'Monthly':12, 'Semi-Monthly':6, 'Quarterly':4, 'Bi-Annual':2, 'LID (Purchase)':1, '6 Visits Monthly':6, 'Coaching Only':0 };
const PROGRAM_NAMES = Object.keys(CYCLE_LEN);
/* Mirrors the client-side guessProgram() in app.js — used only to SUGGEST a program
 * label from a Keap subscription's billing_cycle/billing_frequency, never to write
 * it automatically. A resync/relink surfaces this as "Keap suggests X" for a human
 * to accept or ignore; it is deliberately never applied by the webhook path or the
 * bulk "Sync with Keap" sweep, since a wrong guess there would silently mutate every
 * Keap-linked contract's program with no review, not just the one row a person is
 * actually looking at. */
function guessProgramFromCycle(cycle, freq){
  const c = (cycle || '').toUpperCase(); const f = +freq || 1;
  if(c === 'MONTH'){
    if(f >= 6) return 'Bi-Annual';
    if(f === 3) return 'Quarterly';
    if(f === 2) return 'Semi-Monthly';
    return 'Monthly';
  }
  if(c === 'YEAR') return 'Bi-Annual';
  return 'Quarterly';
}
/* first + 90 days, for the "new clients: first visit isn't due until 90 days after
 * the first actual charge" rule. Plain calendar-day math (no month-length quirks
 * to worry about, unlike the visit-spacing-by-month math below). */
function addDays(iso, days){
  const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}
/* --- multi-store ("stores covered") helpers ---
 * A contract's stores are stored as a JSON array of names. normStores() cleans any
 * input (array, or newline-separated textarea text) into a trimmed, de-duplicated,
 * order-preserving list; parseStores() safely reads the stored JSON back to an array. */
function normStores(input){
  let arr = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/\r?\n/) : []);
  arr = arr.map(s => String(s).trim()).filter(Boolean);
  const seen = new Set(), out = [];
  for(const s of arr){ const k = s.toLowerCase(); if(!seen.has(k)){ seen.add(k); out.push(s); } }
  return out;
}
function parseStores(raw){
  try{ const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a.filter(s => typeof s === 'string') : []; }
  catch(_){ return []; }
}
function createContractAndVisits({ clientName, program, n, first, firstPayDate, team, source, keapSubscriptionId, price, keapCompanyId, company_id, stores, actorEmail, status = 'active', startDate }){
  const clientId = resolveClient(clientName, { billing_start: first, keap_id: keapCompanyId || '', fromKeap: source === 'keap' });
  if(company_id) db.prepare('UPDATE clients SET company_id=? WHERE id=?').run(company_id, clientId);
  const storeList = normStores(stores);
  const cr = db.prepare(`INSERT INTO contracts(client_id,program,visits,start_date,price,status,source,keap_subscription_id,first_pay_date,stores,created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(clientId, program, n, startDate || first, price ?? null, status, source || 'app', keapSubscriptionId || null, firstPayDate || null, storeList.length ? JSON.stringify(storeList) : null, new Date().toISOString());
  const contractId = Number(cr.lastInsertRowid);
  const iv = INTERVAL[program] ?? 3;
  const ids = [];
  for(let k = 0; k < n; k++){
    const d = new Date(first + 'T12:00:00'); d.setMonth(d.getMonth() + k * iv);
    const r = db.prepare(`INSERT INTO visits(client,program,cycle,due,team,source,sold,client_id,contract_id)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(clientName.trim(), program, `${k+1} of ${n}`, d.toISOString().slice(0,10), team, source || 'app', new Date().toISOString().slice(0,10), clientId, contractId);
    ids.push(Number(r.lastInsertRowid));
  }
  log(actorEmail || 'system', 'contract.create', { client: clientName, program, n, first, team, source, status });
  return { clientId, contractId, ids };
}

/* ================= API ================= */
route('GET', /^\/api\/sso-config$/, null, (req, res) => {
  send(res, 200, { googleEnabled: !!GOOGLE_CLIENT_ID });
});
/* ---------- login rate limiting ----------
   In-memory only (resets on redeploy — acceptable, this is a speed bump against
   automated guessing, not a persistent ban list). Keyed by normalized email so
   one attacker can't lock out a real user by spraying wrong passwords under
   their address from many IPs — that's still possible here, but only delays
   that one account's own login, not a mechanism to block anyone else. */
const LOGIN_ATTEMPTS = new Map(); // email -> { count, firstAt, lockedUntil }
const LOGIN_MAX_ATTEMPTS = 5, LOGIN_WINDOW_MS = 15*60*1000, LOGIN_LOCKOUT_MS = 15*60*1000;
function loginRateLimited(email){
  const rec = LOGIN_ATTEMPTS.get(email);
  if(!rec) return false;
  if(rec.lockedUntil && rec.lockedUntil > Date.now()) return true;
  if(rec.lockedUntil && rec.lockedUntil <= Date.now()) { LOGIN_ATTEMPTS.delete(email); return false; }
  return false;
}
function recordLoginFailure(email){
  const now = Date.now();
  let rec = LOGIN_ATTEMPTS.get(email);
  if(!rec || (now - rec.firstAt) > LOGIN_WINDOW_MS) rec = { count: 0, firstAt: now, lockedUntil: 0 };
  rec.count++;
  if(rec.count >= LOGIN_MAX_ATTEMPTS) rec.lockedUntil = now + LOGIN_LOCKOUT_MS;
  LOGIN_ATTEMPTS.set(email, rec);
}
function clearLoginFailures(email){ LOGIN_ATTEMPTS.delete(email); }

route('POST', /^\/api\/login$/, null, (req, res, m, body) => {
  const email = String(body.email || '').toLowerCase().trim();
  if(loginRateLimited(email)) return err(res, 429, 'Too many failed attempts — try again in a few minutes.');
  const u = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(email);
  if(!u || !checkPw(String(body.password || ''), u.pw)){ recordLoginFailure(email); return err(res, 401, 'Invalid email or password'); }
  if(u.coach_id && u.role !== 'admin'){
    const lc = db.prepare('SELECT active FROM coaches WHERE id=?').get(u.coach_id);
    if(lc && !lc.active) return err(res, 403, 'This login belongs to a coach who is no longer active. Ask an admin if that is a mistake.');
  }
  clearLoginFailures(email);
  log(u.email, 'login', '');
  send(res, 200, { ok: true, user: { id: u.id, email: u.email, name: u.name, role: u.role, team: u.team, coach_id: u.coach_id } },
    { 'Set-Cookie': sessionCookie(String(u.id)) });
});
route('POST', /^\/api\/logout$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  send(res, 200, { ok: true }, { 'Set-Cookie': 'cfs=; Path=/; Max-Age=0' });
});
route('POST', /^\/api\/forgot-password$/, null, (req, res, m, body) => {
  const u = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(String(body.email || '').toLowerCase().trim());
  if(u){
    const token = createPasswordReset(u.id);
    const origin = `https://${req.headers.host}`;
    const link = `${origin}/?reset=${token}`;
    sendMail({
      to: u.email,
      subject: 'Reset your Coach Fulfillment System password',
      text: `Hi ${u.name},\n\nSomeone (hopefully you) requested a password reset for the Coach Fulfillment System.\n\nReset your password here (link expires in 30 minutes):\n${link}\n\nIf you didn't request this, you can ignore this email.`,
    }).catch(e => console.error('sendMail failed:', e.message));
  }
  send(res, 200, { ok: true });
});
route('POST', /^\/api\/reset-password$/, null, (req, res, m, body) => {
  const pw = String(body.password || '');
  if(pw.length < 8) return err(res, 400, 'Use at least 8 characters');
  const result = consumePasswordReset(String(body.token || ''), pw);
  if(!result.ok) return err(res, 400, result.error);
  log(result.user.email, 'password.reset_via_email', '');
  send(res, 200, { ok: true });
});
route('GET', /^\/api\/state$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const out = {
    user,
    teams: teamNames(),
    guides: guidesFor(user.role),
    notesTrackedFrom: notesTrackedFrom(),
    // Team records: who leads each one. `teams` above stays a plain name list for the
    // many places that only need names; this is for the admin Teams panel and anything
    // that needs the lead.
    teamInfo: db.prepare('SELECT t.name, t.lead_coach_id, c.name AS lead_name, t.active FROM teams t LEFT JOIN coaches c ON c.id=t.lead_coach_id WHERE t.active=1 ORDER BY t.name').all(),
    leadIssues: user.role === 'admin' ? leadIssues() : undefined,
    coaches: db.prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM clients WHERE assigned_coach_id=c.id AND deleted_at IS NULL) AS assigned_stores,
      (SELECT COUNT(*) FROM visits WHERE cal_coach=c.id AND completed=0) AS upcoming_count
      FROM coaches c ORDER BY c.active DESC, c.team, c.name`).all(),
    blocks: db.prepare('SELECT * FROM blocks').all(),
    visits: db.prepare(`SELECT v.*, cl.assigned_coach_id AS client_assigned_coach_id, ct.stores AS contract_stores
      FROM visits v LEFT JOIN clients cl ON cl.id = v.client_id LEFT JOIN contracts ct ON ct.id = v.contract_id`).all(),
    clientHealth: computeHealthMap(),
  };
  if(user.role === 'admin' || user.role === 'lead'){
    out.pendingClientCount = db.prepare("SELECT COUNT(*) c FROM pending_clients WHERE status='pending'").get().c;
    out.windupCount = db.prepare("SELECT COUNT(*) c FROM contracts c JOIN clients cl ON cl.id=c.client_id WHERE c.status='upcoming' AND c.archived_at IS NULL AND cl.deleted_at IS NULL").get().c;
  }
  if(user.role === 'admin'){
    out.users = db.prepare('SELECT id,email,name,role,team,coach_id,active FROM users ORDER BY role,name').all();
  }
  send(res, 200, out);
});

/* ----- contracts & visits ----- */
/* New clients: the first visit isn't due until 90 days after the date they were
 * actually first charged. That date has to be entered manually here (Keap doesn't
 * reliably expose a real charge date through this account's API — see keap-diag),
 * so the form collects "First pay date" and this route does the +90 day math itself
 * rather than trusting a client-computed due date. `first` (a due date passed
 * directly, no +90 days applied) still works for callers that already know the
 * exact first visit due date and aren't going through the new-client flow. */
route('POST', /^\/api\/contracts$/, ['admin','lead'], (req, res, m, body, user) => {
  const { client, program, n, first, firstPayDate, team, coachId, stores } = body;
  const isCoachingOnly = program === 'Coaching Only';
  if(!client) return err(res, 400, 'client name required');
  let dueDate = first || null;
  if(!isCoachingOnly && firstPayDate){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(firstPayDate)) return err(res, 400, 'First pay date must be YYYY-MM-DD');
    dueDate = addDays(firstPayDate, 90);
  }
  if(!isCoachingOnly && (!dueDate || !(n > 0))) return err(res, 400, 'client, first pay date and visit count required');
  if(!canEditTeam(user, team)) return err(res, 403, 'You can only add to your own team');
  if(coachId && !getCoach(coachId)) return err(res, 400, 'unknown coach');
  const { clientId, ids } = createContractAndVisits({ clientName: client, program, n: isCoachingOnly ? 0 : n, first: isCoachingOnly ? null : dueDate, firstPayDate: isCoachingOnly ? null : (firstPayDate || null), team: team || user.team, source: 'app', stores, actorEmail: user.email });
  if(coachId) db.prepare('UPDATE clients SET assigned_coach_id=? WHERE id=? AND assigned_coach_id IS NULL').run(coachId, clientId);
  send(res, 200, { ok: true, ids, firstVisitDue: dueDate });
});
route('POST', /^\/api\/visits$/, ['admin','lead'], (req, res, m, body, user) => {
  if(!body.client) return err(res, 400, 'client required');
  if(!canEditTeam(user, body.team)) return err(res, 403, 'Not your team');
  const r = db.prepare('INSERT INTO visits(client,program,cycle,due,team,source,sold) VALUES(?,?,?,?,?,?,?)')
    .run(body.client.trim(), body.program||'', body.cycle||'', body.due||null, body.team||user.team, 'app', new Date().toISOString().slice(0,10));
  log(user.email, 'visit.create', body);
  send(res, 200, { ok: true, id: Number(r.lastInsertRowid) });
});
route('PATCH', /^\/api\/visits\/(\d+)$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  
  // Permission check
  if(user.role === 'coach'){
    // Any coach associated with this visit may write its notes — on the calendar for it,
    // or the client's assigned coach. See canNoteVisit.
    if(!canNoteVisit(user, v)) return err(res, 403, 'You can only write notes on a visit you ran or are the assigned coach for');
    // Coaches can ONLY save notes, not edit other visit fields
    const allowedFields = ['notes_wins', 'notes_issues', 'notes_focus', 'notes_commitments'];
    for(const k of Object.keys(body)){
      if(!allowedFields.includes(k)) return err(res, 403, 'Coaches can only save notes');
    }
  } else {
    // Admin/lead team check
    if(!canEditTeam(user, v.team)) return err(res, 403, 'Not your team');
  }
  
  const f = {};
  const editableFields = user.role === 'coach' 
    ? ['notes_wins', 'notes_issues', 'notes_focus', 'notes_commitments']
    : ['client','program','cycle','due','team','cal_coach','notes_wins', 'notes_issues', 'notes_focus', 'notes_commitments'];
  
  for(const k of editableFields) if(body[k] !== undefined) f[k] = body[k];
  
  // Only admin/lead can edit these fields
  if(user.role !== 'coach'){
    // Store tag (multi-store contracts): '' clears it; otherwise must be one of the
    // parent contract's stores when that contract defines a list (keeps labels clean).
    if(body.store !== undefined){
      const s = String(body.store || '').trim();
      if(s){
        const c = v.contract_id ? db.prepare('SELECT stores FROM contracts WHERE id=?').get(v.contract_id) : null;
        const allowed = parseStores(c && c.stores);
        if(allowed.length && !allowed.some(x => x.toLowerCase() === s.toLowerCase()))
          return err(res, 400, `"${s}" isn't one of this contract's stores (${allowed.join(', ')})`);
        f.store = allowed.find(x => x.toLowerCase() === s.toLowerCase()) || s;
      } else {
        f.store = null;
      }
    }
    // Validate coach exists (if setting cal_coach) — allows both active and inactive coaches
    if(body.cal_coach !== undefined && body.cal_coach){
      const coach = getCoach(body.cal_coach);
      if(!coach) return err(res, 400, 'Coach not found');
      if(!canEditTeam(user, coach.team)) return err(res, 403, 'Coach is not on your team');
    }
  }
  // Moving an open visit to another team can't leave it sitting on the old team's
  // board: if it's scheduled under a coach who isn't on the new team, unschedule it
  // so it surfaces in the NEW team's to-schedule list instead of visually vanishing.
  let unscheduled = false;
  if(f.team && f.team !== v.team && !v.completed && v.cal_coach){
    const c = getCoach(v.cal_coach);
    if(!c || c.team !== f.team){ f.cal_coach = null; f.cal_week = null; unscheduled = true; }
  }
  if(Object.keys(f).length){
    db.prepare(`UPDATE visits SET ${Object.keys(f).map(k=>k+'=?').join(',')} WHERE id=?`)
      .run(...Object.values(f), v.id);
    log(user.email, 'visit.edit', { id: v.id, ...f, unscheduled });
  }
  // A completed visit's commitments already became action items when it was completed.
  // Editing that text afterwards keeps them in step: lines removed are dropped, new lines
  // are added. (Open visits make their items on Complete, so nothing to do for them.)
  if(f.notes_commitments !== undefined && v.completed && v.client_id) syncVisitCommitments(v, f.notes_commitments, user.email);
  send(res, 200, { ok: true, unscheduled });
});
route('DELETE', /^\/api\/visits\/(\d+)$/, ['admin','lead'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  if(!canEditTeam(user, v.team)) return err(res, 403, 'Not your team');
  db.prepare('DELETE FROM visits WHERE id=?').run(v.id);
  log(user.email, 'visit.delete', { id: v.id, client: v.client, cycle: v.cycle });
  send(res, 200, { ok: true });
});
/* ---------- cycle order (Mike, 2026-09-15) ----------
 * Visits in a cycle lap are placed in order: "3 of 12" can't go on the calendar while
 * "2 of 12" is still unscheduled, and its week can't leapfrog a neighbour (before a
 * lower number's week, or after a higher number's). Enforced here for every caller;
 * admins may pass force:true with a reason for the rare legitimate exception. */
function cycleLapOf(v){
  const m = /^(\d+)\s+of\s+(\d+)$/.exec(v.cycle || ''); if(!m || !v.contract_id) return null;
  const rows = db.prepare('SELECT id, cycle, due, completed, cal_week, scheduled_week FROM visits WHERE contract_id=? AND program=? ORDER BY due, id').all(v.contract_id, v.program);
  const laps = []; let lap = [], prevK = Infinity;
  for(const r of rows){
    const pm = /^(\d+)\s+of\s+(\d+)$/.exec(r.cycle || ''); if(!pm) continue;
    const k = +pm[1]; if(k <= prevK && lap.length){ laps.push(lap); lap = []; }
    lap.push({ ...r, k }); prevK = k;
  }
  if(lap.length) laps.push(lap);
  return laps.find(L => L.some(x => x.id === v.id)) || null;
}
const weekOfVisit = x => x.completed ? (x.scheduled_week || x.cal_week) : x.cal_week;
function placementProblem(v, week){
  const lap = cycleLapOf(v); if(!lap) return null;
  const me = lap.find(x => x.id === v.id); if(!me) return null;
  const others = lap.filter(x => x.id !== v.id);
  const earlierUnscheduled = others.filter(x => x.k < me.k && !x.completed && !x.cal_week);
  if(earlierUnscheduled.length) return { code: 'earlier_unscheduled', message: `${earlierUnscheduled.map(x => x.cycle).join(' and ')} ${earlierUnscheduled.length===1?'hasn\'t':'haven\'t'} been placed yet — place ${earlierUnscheduled.length===1?'it':'them'} first.`, visits: earlierUnscheduled.map(x => x.id) };
  if(week){
    const earlierLater = others.filter(x => x.k < me.k && weekOfVisit(x) && weekOfVisit(x) > week);
    if(earlierLater.length) return { code: 'before_earlier', message: `${earlierLater[0].cycle} is scheduled for the week of ${earlierLater[0].cal_week || earlierLater[0].scheduled_week}; ${me.cycle} can't go before it.`, visits: earlierLater.map(x => x.id) };
    const laterEarlier = others.filter(x => x.k > me.k && weekOfVisit(x) && weekOfVisit(x) < week);
    if(laterEarlier.length) return { code: 'after_later', message: `${laterEarlier[0].cycle} is already scheduled for the week of ${laterEarlier[0].cal_week || laterEarlier[0].scheduled_week}; ${me.cycle} can't go after it.`, visits: laterEarlier.map(x => x.id) };
  }
  return null;
}
/* Every currently-placed, not-completed visit that breaks the rule — for the admin
 * review list and the nightly summary. Read-only. */
function outOfOrderPlacements(){
  const placed = db.prepare(`SELECT v.*, cl.name AS client_name FROM visits v JOIN clients cl ON cl.id=v.client_id
    WHERE v.completed=0 AND v.cal_week IS NOT NULL AND v.contract_id IS NOT NULL AND cl.deleted_at IS NULL AND cl.archived_at IS NULL`).all();
  const out = [];
  for(const v of placed){
    const p = placementProblem(v, v.cal_week);
    if(p) out.push({ id: v.id, client: v.client_name, client_id: v.client_id, contract_id: v.contract_id, cycle: v.cycle, program: v.program, cal_week: v.cal_week, cal_coach: v.cal_coach, team: v.team, code: p.code, message: p.message, related: p.visits });
  }
  return out;
}
route('GET', /^\/api\/admin\/out-of-order$/, ['admin','lead'], (req, res) => send(res, 200, outOfOrderPlacements()));

route('POST', /^\/api\/visits\/(\d+)\/place$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  const c = getCoach(body.coach); if(!c) return err(res, 400, 'unknown coach');
  
  // Permission check
  if(user.role === 'coach'){
    // Coaches can only place on their own calendar
    if(body.coach !== user.coach_id) return err(res, 403, 'Can only place on your own calendar');
    // Coaches can only place visits for their assigned clients
    if(!canManageVisit(user, v)) return err(res, 403, 'You are not assigned to this client');
  } else {
    // Admin/lead team check
    if(!canEditTeam(user, v.team) || !canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  }
  
  if(!/^\d{4}-\d{2}-\d{2}$/.test(body.week || '')) return err(res, 400, 'bad week');
  body.week = snapMonday(body.week);
  if(!cellFree(body.coach, body.week, v.id)) return err(res, 409, 'That week is no longer open');
  // Cycle order — the HARD rule is only "a lower-numbered visit is still unscheduled"
  // (Mike, 2026-09-15: any week is fine; a visit is never tied to its due month, and
  // weeks may leapfrog for all sorts of real reasons — those are advisory only and show
  // in Admin → Data → Cycle order). Admin may override the hard rule with force + reason.
  const problem = placementProblem(v, body.week);
  if(problem && problem.code === 'earlier_unscheduled'){
    const override = user.role === 'admin' && body.force === true;
    if(!override) return send(res, 409, { error: `Out of order — ${problem.message}`, code: 'out_of_order', problem, canOverride: user.role === 'admin' });
    log(user.email, 'visit.place_out_of_order_override', { id: v.id, client: v.client, cycle: v.cycle, week: body.week, problem: problem.code, reason: String(body.reason || '').slice(0, 200) });
  }
  db.prepare('UPDATE visits SET cal_coach=?, cal_week=? WHERE id=?').run(body.coach, body.week, v.id);
  log(user.email, 'visit.place', { id: v.id, client: v.client, coach: body.coach, week: body.week });
  send(res, 200, { ok: true });
});
route('POST', /^\/api\/visits\/(\d+)\/unschedule$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  
  // Permission check
  if(user.role === 'coach'){
    // Coaches can only unschedule visits for their assigned clients
    if(!canManageVisit(user, v)) return err(res, 403, 'You are not assigned to this client');
  } else {
    // Admin/lead team check
    if(!canEditTeam(user, v.team)) return err(res, 403, 'Not your team');
  }
  
  db.prepare('UPDATE visits SET cal_coach=NULL, cal_week=NULL WHERE id=?').run(v.id);
  log(user.email, 'visit.unschedule', { id: v.id, client: v.client });
  send(res, 200, { ok: true });
});
/* A coach may complete a visit only if they're the one who scheduled it
   (cal_coach) or the one permanently assigned to the client (clients.assigned_coach_id)
   — never any visit generally, even on their own team. Admin/lead keep the
   broader team-level permission they already had. Re-derived from the DB here,
   never trusted from the request body. */
function canCompleteVisit(user, v){
  if(user.role === 'admin') return true;
  if(user.role === 'lead') return canEditTeam(user, v.team);
  if(user.role === 'coach'){
    if(v.cal_coach && v.cal_coach === user.coach_id) return true;
    if(v.client_id){
      const cl = db.prepare('SELECT assigned_coach_id FROM clients WHERE id=?').get(v.client_id);
      if(cl && cl.assigned_coach_id && cl.assigned_coach_id === user.coach_id) return true;
    }
    return false;
  }
  return false;
}

/* A coach can place/unschedule/manage a visit only if they're assigned to that client */
/* Notes follow the work, not the org chart. A coach may write on any visit they are
 * ASSOCIATED with — either they're the coach on the calendar for it, or they own the
 * client — which is the same test as canCompleteVisit. This matters on handoffs: a launch
 * coach who comes back for a one-off visit months later is v.cal_coach but no longer the
 * client's assigned coach, and before this they could complete that visit (notes ride
 * along on the complete call) yet got a 403 the moment they reopened it to fix a typo,
 * even though the UI offered them the button.
 * Scheduling is deliberately stricter — see canManageVisit, which still governs placing
 * and unscheduling, so a covering coach can't reshuffle someone else's client. */
function canNoteVisit(user, v){ return canCompleteVisit(user, v); }
function canManageVisit(user, v){
  if(user.role === 'admin') return true;
  if(user.role === 'lead') return canEditTeam(user, v.team);
  if(user.role === 'coach'){
    if(v.client_id){
      const cl = db.prepare('SELECT assigned_coach_id FROM clients WHERE id=?').get(v.client_id);
      if(cl && cl.assigned_coach_id && cl.assigned_coach_id === user.coach_id) return true;
    }
    return false;
  }
  return false;
}
route('POST', /^\/api\/visits\/(\d+)\/complete$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  if(!canCompleteVisit(user, v)) return err(res, 403, 'You can only complete a visit you scheduled or are the assigned coach for');
  // Snapshot who actually did the work, for the coach's permanent history — the coach
  // themself if a coach completed it, otherwise whichever coach it was scheduled under
  // (an admin/lead completing on a coach's behalf still credits that coach).
  const creditCoachId = user.role === 'coach' ? user.coach_id : (v.cal_coach || null);
  const completionDate = v.cal_week || new Date().toISOString().slice(0,10);
  // Handle manual team and coach name for historical visits (e.g., fired coaches)
  const manualTeam = body && body.team ? String(body.team).trim() : null;
  const manualCoachName = body && body.manual_coach_name ? String(body.manual_coach_name).trim() : null;
  const completedDate = body && body.completed_date ? String(body.completed_date).trim() : new Date().toISOString().slice(0,10);
  db.prepare('UPDATE visits SET completed=1, scheduled_week=?, completed_by_coach_id=?, completed_by_email=?, team=?, manual_coach_name=?, completed_date=? WHERE id=?')
    .run(completionDate, creditCoachId, user.email, manualTeam || v.team, manualCoachName, completedDate, v.id);
  // Optional store tag for multi-store contracts — record WHICH store was visited.
  // Validated against the parent contract's store list when it defines one.
  if(body && body.store !== undefined){
    const s = String(body.store || '').trim();
    if(s){
      const c = v.contract_id ? db.prepare('SELECT stores FROM contracts WHERE id=?').get(v.contract_id) : null;
      const allowed = parseStores(c && c.stores);
      if(allowed.length && !allowed.some(x => x.toLowerCase() === s.toLowerCase()))
        return err(res, 400, `"${s}" isn't one of this contract's stores (${allowed.join(', ')})`);
      db.prepare('UPDATE visits SET store=? WHERE id=?').run(allowed.find(x => x.toLowerCase() === s.toLowerCase()) || s, v.id);
    } else {
      db.prepare('UPDATE visits SET store=NULL WHERE id=?').run(v.id);
    }
  }
  log(user.email, 'visit.complete', { id: v.id, client: v.client, cycle: v.cycle, store: (body && body.store) || null });
  // The Visit Record (Theme A): capture WHAT happened, not just that it happened.
  // Structured fields (wins / issues / focus) + optional freeform, all composed into
  // body for search + backward compat; plus the commitment loop — new action items this
  // visit created, and prior open ones the coach checked off as done.
  if(v.client_id && body){
    const nowTs = new Date().toISOString();
    // Visit notes live ON the visit row (that's what Visit Notes, 'You owe a note' and the
    // carousel read). One Complete call saves them — no separate Save step needed. The
    // legacy 'LID' client_notes copy is no longer written (type retired 2026-09-14).
    const wins=String(body.wins||'').trim(), issues=String(body.issues||'').trim(), focus=String(body.focus||'').trim();
    const commitsText = Array.isArray(body.commitments) ? body.commitments.map(s=>String(s||'').trim()).filter(Boolean).join('\n') : String(body.notes_commitments||'').trim();
    if(wins || issues || focus || commitsText || body.wins !== undefined){
      db.prepare('UPDATE visits SET notes_wins=?, notes_issues=?, notes_focus=?, notes_commitments=? WHERE id=?')
        .run(wins||null, issues||null, focus||null, commitsText||null, v.id);
    }
    const resolved = Array.isArray(body.resolvedCommitmentIds) ? body.resolvedCommitmentIds.map(Number).filter(Boolean) : [];
    if(resolved.length){
      const rs = db.prepare("UPDATE action_items SET status='done', resolved_visit_id=?, resolved_at=? WHERE id=? AND client_id=? AND status='open'");
      for(const aid of resolved) rs.run(v.id, nowTs, aid, v.client_id);
    }
    const commits = Array.isArray(body.commitments) ? body.commitments.map(s=>String(s||'').trim()).filter(Boolean) : [];
    if(commits.length){
      const ins = db.prepare("INSERT INTO action_items(client_id,contract_id,text,status,created_visit_id,created_by,created) VALUES(?,?,?,'open',?,?,?)");
      for(const t of commits) ins.run(v.client_id, v.contract_id||null, t, v.id, user.email, nowTs);
    }
  }
  send(res, 200, { ok: true });
});
/* Visit prep: the client's open commitments + last couple of visit notes. Powers the
 * complete dialog's "check off what you promised last time," and is the seed for the
 * Theme B prep dossier. Read-only. */
route('GET', /^\/api\/visits\/(\d+)\/prep$/, ['admin','lead','sales','coach'], (req, res, m) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  const openCommitments = v.client_id ? db.prepare(
    `SELECT a.id, a.text, a.created, a.created_visit_id, cv.due AS from_due, cv.cal_week AS from_week
     FROM action_items a LEFT JOIN visits cv ON cv.id=a.created_visit_id
     WHERE a.client_id=? AND a.status='open' ORDER BY a.created`).all(v.client_id) : [];
  const lastNotes = v.client_id ? db.prepare(
    `SELECT n.note_date, n.wins, n.issues, n.focus, n.body, n.author_name
     FROM client_notes n WHERE n.client_id=? AND n.visit_id IS NOT NULL AND n.visit_id!=?
     ORDER BY n.note_date DESC, n.id DESC LIMIT 2`).all(v.client_id, v.id) : [];
  send(res, 200, { visitId: v.id, client: v.client, openCommitments, lastNotes });
});
/* ---------- Commitments (action items) — manage from the client profile ----------
 * Open items carry into the next visit's Complete dialog. Coaches can also check off,
 * edit, remove, restore or add them from the profile. "Remove" sets status='dropped'
 * (never deleted) so anything removed by mistake can be restored. */
const commitLine = s => String(s||'').replace(/^[-•*]\s*/, '').trim();
function syncVisitCommitments(v, text, actor){
  const want = String(text||'').split('\n').map(commitLine).filter(Boolean);
  const have = db.prepare("SELECT id, text, status FROM action_items WHERE created_visit_id=? AND client_id=?").all(v.id, v.client_id);
  const key = t => t.toLowerCase().replace(/\s+/g, ' ');
  const wantKeys = new Set(want.map(key)), haveKeys = new Set(have.map(a => key(a.text)));
  const now = new Date().toISOString();
  let dropped = 0, added = 0;
  for(const a of have) if(a.status === 'open' && !wantKeys.has(key(a.text))){ db.prepare("UPDATE action_items SET status='dropped', resolved_at=? WHERE id=?").run(now, a.id); dropped++; }
  const ins = db.prepare("INSERT INTO action_items(client_id,contract_id,text,status,created_visit_id,created_by,created) VALUES(?,?,?,'open',?,?,?)");
  for(const t of want) if(!haveKeys.has(key(t))){ ins.run(v.client_id, v.contract_id||null, t, v.id, actor, now); haveKeys.add(key(t)); added++; }
  if(dropped || added) log(actor, 'commitments.sync', { visit: v.id, client: v.client, added, dropped });
}
function canTouchClientCommitments(user, clientId, visitId){
  if(user.role === 'admin') return true;
  const cl = db.prepare('SELECT id, assigned_coach_id FROM clients WHERE id=?').get(clientId);
  if(!cl) return false;
  const v = visitId ? getVisit(visitId) : null;
  if(user.role === 'lead') return v ? canEditTeam(user, v.team) : true;
  if(user.role === 'coach'){
    if(cl.assigned_coach_id && cl.assigned_coach_id === user.coach_id) return true;
    return !!(v && v.cal_coach && v.cal_coach === user.coach_id);
  }
  return false;
}
function clientCommitments(clientId){
  const base = `SELECT a.id, a.text, a.status, a.created, a.created_by, a.created_visit_id, a.resolved_at,
      cv.due AS from_due, cv.cal_week AS from_week, COALESCE(cv.completed_date, cv.scheduled_week, cv.cal_week, cv.due) AS from_date,
      co.name AS from_coach, rv.scheduled_week AS done_on
    FROM action_items a LEFT JOIN visits cv ON cv.id=a.created_visit_id LEFT JOIN coaches co ON co.id=cv.cal_coach
    LEFT JOIN visits rv ON rv.id=a.resolved_visit_id WHERE a.client_id=? AND a.status=?`;
  return {
    open: db.prepare(base + ' ORDER BY a.created, a.id').all(clientId, 'open'),
    done: db.prepare(base + ' ORDER BY a.resolved_at DESC LIMIT 30').all(clientId, 'done'),
    dropped: db.prepare(base + ' ORDER BY a.resolved_at DESC LIMIT 100').all(clientId, 'dropped'),
  };
}
route('GET', /^\/api\/clients\/(\d+)\/commitments$/, ['admin','lead','sales','coach'], (req, res, m) => {
  send(res, 200, clientCommitments(+m[1]));
});
route('POST', /^\/api\/clients\/(\d+)\/commitments$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT id, name FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  if(!canTouchClientCommitments(user, cl.id, null)) return err(res, 403, 'Only the assigned coach, a lead or an admin can add commitments');
  const t = commitLine(body && body.text);
  if(!t) return err(res, 400, 'Write the commitment first');
  if(t.length > 300) return err(res, 400, 'Keep a commitment short (under 300 characters) — put longer write-ups in the visit notes');
  db.prepare("INSERT INTO action_items(client_id,text,status,created_by,created) VALUES(?,?,'open',?,?)").run(cl.id, t, user.email, new Date().toISOString());
  log(user.email, 'commitment.add', { client: cl.name, text: t });
  send(res, 200, { ok: true });
});
route('PATCH', /^\/api\/commitments\/(\d+)$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const a = db.prepare('SELECT * FROM action_items WHERE id=?').get(+m[1]);
  if(!a) return err(res, 404, 'not found');
  if(!canTouchClientCommitments(user, a.client_id, a.created_visit_id)) return err(res, 403, "Only the client's coach, a lead or an admin can change commitments");
  const f = {};
  if(body.text !== undefined){
    const t = commitLine(body.text);
    if(!t) return err(res, 400, 'A commitment cannot be empty — remove it instead');
    if(t.length > 300) return err(res, 400, 'Keep a commitment short (under 300 characters)');
    f.text = t;
  }
  if(body.status !== undefined){
    if(!['open','done','dropped'].includes(body.status)) return err(res, 400, 'bad status');
    f.status = body.status;
    f.resolved_at = body.status === 'open' ? null : new Date().toISOString();
    if(body.status === 'open') f.resolved_visit_id = null;
  }
  if(!Object.keys(f).length) return send(res, 200, { ok: true });
  db.prepare(`UPDATE action_items SET ${Object.keys(f).map(k=>k+'=?').join(',')} WHERE id=?`).run(...Object.values(f), a.id);
  log(user.email, 'commitment.edit', { id: a.id, client_id: a.client_id, from: a.status, ...f });
  send(res, 200, { ok: true });
});
/* Remove every open commitment that came from one visit (or the hand-added ones when
   visit_id is null) — the fix for a visit report pasted into the commitments box. */
route('POST', /^\/api\/clients\/(\d+)\/commitments\/clear$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const cid = +m[1], vid = body && body.visit_id ? +body.visit_id : null;
  if(!canTouchClientCommitments(user, cid, vid)) return err(res, 403, "Only the client's coach, a lead or an admin can change commitments");
  const r = vid
    ? db.prepare("UPDATE action_items SET status='dropped', resolved_at=? WHERE client_id=? AND created_visit_id=? AND status='open'").run(new Date().toISOString(), cid, vid)
    : db.prepare("UPDATE action_items SET status='dropped', resolved_at=? WHERE client_id=? AND created_visit_id IS NULL AND status='open'").run(new Date().toISOString(), cid);
  log(user.email, 'commitments.clear', { client_id: cid, visit: vid, count: r.changes });
  send(res, 200, { ok: true, cleared: r.changes });
});
/* Admin: visits whose commitments look like a pasted report (lots of lines or long lines). */
route('GET', /^\/api\/admin\/commitment-review$/, ['admin'], (req, res) => {
  const rows = db.prepare(`SELECT a.client_id, c.name AS client, a.created_visit_id AS visit_id, COUNT(*) AS n,
      MAX(LENGTH(a.text)) AS longest, SUM(LENGTH(a.text) > 200) AS long_lines, MIN(a.created) AS created, MIN(a.text) AS sample
    FROM action_items a JOIN clients c ON c.id=a.client_id
    WHERE a.status='open' GROUP BY a.client_id, a.created_visit_id HAVING n >= 9 OR longest > 200 ORDER BY n DESC`).all();
  send(res, 200, rows);
});
/* Single visit details */
route('GET', /^\/api\/visits\/(\d+)$/, ['admin','lead','sales','coach'], (req, res, m) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  send(res, 200, v);
});
/* Visit cycle context: all visits in the same contract/cycle for the modal. */
route('GET', /^\/api\/visits\/(\d+)\/cycle$/, ['admin','lead','sales','coach'], (req, res, m) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  const visits = v.contract_id
    ? db.prepare('SELECT * FROM visits WHERE contract_id=? ORDER BY cycle').all(v.contract_id)
    : [v];
  send(res, 200, { visits });
});
/* Bulk "confirm completed" for the admin/lead Today to-do: mark a batch of placed,
 * past-week, still-open visits as done in one action. Per Mike 2026-08-24, scheduled_week
 * is BACKDATED to each visit's scheduled week (cal_week) — not today — so history and
 * "completed this month" stay accurate. Re-checks each visit server-side (must be open,
 * placed, and within the caller's permission) and skips any that don't qualify. */
route('POST', /^\/api\/admin\/confirm-completed$/, ['admin','lead'], (req, res, m, body, user) => {
  const ids = Array.isArray(body && body.ids) ? [...new Set(body.ids.map(Number).filter(Boolean))] : [];
  if(!ids.length) return err(res, 400, 'No visits selected');
  const upd = db.prepare('UPDATE visits SET completed=1, scheduled_week=?, completed_by_coach_id=?, completed_by_email=? WHERE id=? AND completed=0');
  let completed=0, skipped=0;
  db.exec('BEGIN');
  try{
    for(const id of ids){
      const v = getVisit(id);
      if(!v || v.completed || !v.cal_week || !canCompleteVisit(user, v)){ skipped++; continue; }
      upd.run(v.cal_week, v.cal_coach || null, user.email, v.id);
      completed++;
    }
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, 'Bulk confirm failed: ' + e.message); }
  log(user.email, 'admin.confirm_completed_bulk', { requested: ids.length, completed, skipped });
  send(res, 200, { ok:true, completed, skipped });
});
// Admin-only: undo a completion. Clears the completed flag and the completion snapshot
// (who/when) but keeps the visit's notes and calendar placement intact.
route('POST', /^\/api\/visits\/(\d+)\/reopen$/, ['admin'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  if(!v.completed) return err(res, 400, 'Visit is not marked completed');
  db.prepare('UPDATE visits SET completed=0, scheduled_week=NULL, completed_date=NULL, completed_by_coach_id=NULL, completed_by_email=NULL WHERE id=?').run(v.id);
  log(user.email, 'visit.reopen', { id: v.id, client: v.client });
  send(res, 200, { ok: true });
});

/* ----- week blocks -----
 * sales/coach can set/clear open-week labels (Home/Off/Training/etc.) for coaches
 * on their own team — the same team scope lead already had — but this route never
 * touches the visits table, so it can't be used to place or remove a scheduled
 * visit: an occupied week only accepts kind='open', which just clears any stale
 * blocks row underneath it (a no-op when the cell is occupied by a real visit,
 * since occupied cells don't carry a blocks row in the first place). */
route('PUT', /^\/api\/blocks$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const c = getCoach(body.coach); if(!c) return err(res, 400, 'unknown coach');
  
  // Permission check
  if(user.role === 'coach'){
    // Coaches can only manage their own blocks
    if(body.coach !== user.coach_id) return err(res, 403, 'Can only manage your own blocks');
  } else {
    // Admin/lead/sales team check
    if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  }
  
  if(!/^\d{4}-\d{2}-\d{2}$/.test(body.week || '')) return err(res, 400, 'bad week');
  body.week = snapMonday(body.week);
  const occupied = db.prepare('SELECT id FROM visits WHERE cal_coach=? AND cal_week=? AND completed=0').get(body.coach, body.week);
  if(occupied && body.kind !== 'open') return err(res, 409, 'A visit is scheduled that week — unschedule it first');
  if(body.kind === 'open') db.prepare('DELETE FROM blocks WHERE coach_id=? AND week=?').run(body.coach, body.week);
  else db.prepare(`INSERT INTO blocks(coach_id,week,kind,label) VALUES(?,?,?,?)
    ON CONFLICT(coach_id,week) DO UPDATE SET kind=excluded.kind, label=excluded.label`)
    .run(body.coach, body.week, body.kind, body.label || '');
  log(user.email, 'block.set', body);
  send(res, 200, { ok: true });
});

/* ----- prospect holds (soft pencil launch dates) ----- */
route('POST', /^\/api\/place-past-visit$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const visit = db.prepare('SELECT * FROM visits WHERE id=?').get(body.visit_id);
  if(!visit) return err(res, 404, 'Visit not found');
  const coach = getCoach(body.coach_id);
  if(!coach) return err(res, 400, 'unknown coach');
  if(!canEditTeam(user, coach.team)) return err(res, 403, 'Not your team');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(body.week || '')) return err(res, 400, 'bad week');
  body.week = snapMonday(body.week);
  
  // Update the visit to assign it to the coach for this week
  db.prepare('UPDATE visits SET cal_coach=?, cal_week=? WHERE id=?')
    .run(body.coach_id, body.week, body.visit_id);
  
  log(user.email, 'visit.place_past', {visit_id: body.visit_id, coach_id: body.coach_id, week: body.week});
  send(res, 200, {ok: true});
});

const holdWeeks = h => JSON.parse(h.weeks || '[]');
function removeHoldBlocks(h){
  for(const w of holdWeeks(h)) db.prepare("DELETE FROM blocks WHERE coach_id=? AND week=? AND kind='soft_pencil'").run(h.coach_id, w);
}
function resolveHold(h, status, actorEmail){
  db.prepare('UPDATE prospect_holds SET status=?, resolved=? WHERE id=?').run(status, new Date().toISOString(), h.id);
  removeHoldBlocks(h);
  log(actorEmail, 'hold.' + status, { holdId: h.id, name: h.name, coach: h.coach_id, weeks: holdWeeks(h).length });
}
route('GET', /^\/api\/prospect-holds$/, ['admin','lead','sales'], (req, res) => {
  const rows = db.prepare("SELECT * FROM prospect_holds WHERE status='active' ORDER BY expires").all();
  send(res, 200, rows.map(h => ({ ...h, weeks: holdWeeks(h) })));
});
route('POST', /^\/api\/prospect-holds$/, ['admin','lead'], (req, res, m, body, user) => {
  const name = String(body.name || '').trim();
  if(!name) return err(res, 400, 'prospect name required');
  const c = getCoach(body.coachId); if(!c || !c.active) return err(res, 400, 'unknown coach');
  if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  const weeks = [...new Set((body.weeks || []).filter(w => /^\d{4}-\d{2}-\d{2}$/.test(w)).map(snapMonday))].sort();
  if(!weeks.length) return err(res, 400, 'at least one week required');
  const taken = weeks.filter(w => !cellFree(c.id, w));
  if(taken.length) return err(res, 409, `No longer open: ${taken.join(', ')} — re-run availability and try again`);
  const program = String(body.program || 'Quarterly');
  const lastWeek = weeks[weeks.length - 1];
  const expires = /^\d{4}-\d{2}-\d{2}$/.test(body.expires || '') ? body.expires
    : new Date(new Date(lastWeek + 'T12:00:00').getTime() + 30*24*60*60*1000).toISOString().slice(0,10);
  const r = db.prepare(`INSERT INTO prospect_holds(name,coach_id,program,weeks,created_by,created,expires) VALUES(?,?,?,?,?,?,?)`)
    .run(name, c.id, program, JSON.stringify(weeks), user.email, new Date().toISOString(), expires);
  for(const w of weeks){
    db.prepare(`INSERT INTO blocks(coach_id,week,kind,label) VALUES(?,?,'soft_pencil',?)
      ON CONFLICT(coach_id,week) DO UPDATE SET kind='soft_pencil', label=excluded.label`).run(c.id, w, name);
  }
  log(user.email, 'hold.place', { holdId: Number(r.lastInsertRowid), name, coach: c.id, weeks });
  send(res, 200, { ok: true, id: Number(r.lastInsertRowid), weeks, expires });
});
route('POST', /^\/api\/prospect-holds\/(\d+)\/release$/, ['admin','lead'], (req, res, m, body, user) => {
  const h = db.prepare("SELECT * FROM prospect_holds WHERE id=? AND status='active'").get(+m[1]);
  if(!h) return err(res, 404, 'not found or already resolved');
  const c = getCoach(h.coach_id);
  if(c && !canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  resolveHold(h, 'released', user.email);
  send(res, 200, { ok: true });
});
/* Convert = the deal signed. Frees the calendar weeks and hands everything the
   frontend needs to open the normal New Contract form pre-filled. The contract
   itself is still created through the same route as every other client, so
   Keap linking/reconciliation works identically — a converted hold leaves no
   special residue anywhere. */
route('POST', /^\/api\/prospect-holds\/(\d+)\/convert$/, ['admin','lead'], (req, res, m, body, user) => {
  const h = db.prepare("SELECT * FROM prospect_holds WHERE id=? AND status='active'").get(+m[1]);
  if(!h) return err(res, 404, 'not found or already resolved');
  const c = getCoach(h.coach_id);
  if(c && !canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  resolveHold(h, 'converted', user.email);
  send(res, 200, { ok: true, name: h.name, program: h.program, weeks: holdWeeks(h), coachId: h.coach_id, team: c ? c.team : null });
});
/* Nightly upkeep: auto-release holds whose expiry has passed (the deal went quiet),
   and surface soon-to-expire ones in the digest so a hold never silently rots. */
function sweepProspectHolds(){
  const today = new Date().toISOString().slice(0,10);
  const soon = new Date(Date.now() + 7*24*60*60*1000).toISOString().slice(0,10);
  const expired = db.prepare("SELECT * FROM prospect_holds WHERE status='active' AND expires IS NOT NULL AND expires < ?").all(today);
  for(const h of expired) resolveHold(h, 'expired', 'system.nightly');
  const expiring = db.prepare("SELECT * FROM prospect_holds WHERE status='active' AND expires IS NOT NULL AND expires <= ?").all(soon);
  return { expired: expired.map(h => h.name), expiring: expiring.map(h => `${h.name} (${h.expires})`) };
}

/* ----- Visit notes: the ONE definition of "owes a note" -----
   A completed visit owes a note when all four note fields are empty, it was not waived by
   an admin, and it happened on/after meta.notes_tracked_from (coaches began using the app
   2026-09-01; earlier visits are documented in Keap and are nobody's debt here). Every
   list that says "notes missing" — Today, coach profile, month-end — uses these. */
function notesTrackedFrom(){ return getMeta('notes_tracked_from') || '2026-09-01'; }
const NOTES_EMPTY_SQL = "COALESCE(v.notes_wins,'')='' AND COALESCE(v.notes_issues,'')='' AND COALESCE(v.notes_focus,'')='' AND COALESCE(v.notes_commitments,'')=''";
const VISIT_WHEN_SQL = "COALESCE(v.completed_date, v.scheduled_week, v.cal_week, v.due)";
function notesOwedSql(){ return `(${NOTES_EMPTY_SQL}) AND v.notes_waived_at IS NULL AND ${VISIT_WHEN_SQL} >= '${notesTrackedFrom()}'`; }
/* Open visits whose calendar week has passed are "not marked done" — same cutoff applies:
   a sheet-imported week from before the app was in use is not a coach's forgotten write-up. */
function weekPassedTrackedSql(){ return `v.cal_week >= '${notesTrackedFrom()}'`; }
route('POST', /^\/api\/visits\/(\d+)\/waive-notes$/, ['admin'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  const reason = String((body && body.reason) || '').trim();
  db.prepare('UPDATE visits SET notes_waived_at=?, notes_waived_by=?, notes_waived_reason=? WHERE id=?').run(new Date().toISOString(), user.email, reason || null, v.id);
  log(user.email, 'visit.notes_waived', { visitId: v.id, client: v.client, cycle: v.cycle, reason });
  send(res, 200, { ok: true });
});
route('DELETE', /^\/api\/visits\/(\d+)\/waive-notes$/, ['admin'], (req, res, m, body, user) => {
  const v = getVisit(m[1]); if(!v) return err(res, 404, 'not found');
  db.prepare('UPDATE visits SET notes_waived_at=NULL, notes_waived_by=NULL, notes_waived_reason=NULL WHERE id=?').run(v.id);
  log(user.email, 'visit.notes_unwaived', { visitId: v.id, client: v.client });
  send(res, 200, { ok: true });
});
route('GET', /^\/api\/settings\/notes-tracked-from$/, ['admin'], (req, res) => send(res, 200, { notes_tracked_from: notesTrackedFrom() }));
route('PUT', /^\/api\/settings\/notes-tracked-from$/, ['admin'], (req, res, m, body, user) => {
  const d = String((body && body.date) || '');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(d)) return err(res, 400, 'date YYYY-MM-DD required');
  setMeta('notes_tracked_from', d); log(user.email, 'settings.notes_tracked_from', d);
  send(res, 200, { ok: true, notes_tracked_from: d });
});
/* ----- Monthly coaching calls owed -----
 * Every active client gets one coaching call a month, whether or not a visit happens
 * (see the Coaching Calls panel on the client profile). A call is a client_notes row of
 * type 'Coaching Call'; the month it counts for is its for_month (picked by the coach when
 * logging — November's call made on Dec 1 still covers November), else its note_date's month.
 *
 * Ownership is clients.assigned_coach_id — explicit, not inferred from who happened to
 * visit last. Clients with no assigned coach can't be owed by anyone, so they're reported
 * separately to admins instead of silently vanishing.
 *
 * Timing (Mike, 2026-09-16): the current month only counts as owed from the 10th, so the
 * panel isn't 20 red rows every 1st. Last month counts as missed once it has closed.
 * Nothing is owed for a month that ended before the client started billing. */
const CALLS_DUE_FROM_DAY = 10;
// The month a Coaching Call note covers. Use with the table aliased as n.
const CALL_MONTH_SQL = "COALESCE(NULLIF(n.for_month,''), substr(n.note_date,1,7))";
/* A month's coaching-call obligation is satisfied by EITHER a Coaching Call note dated in
   the month OR a completed visit with notes in the month (Mike, 2026-09-18: a coach who was
   in the building and wrote it up has spoken to the client). Same rule on Today, the coach
   profile, month-end and the client-profile strip; this is the one place it is written. */
const VISIT_NOTED_IN_MONTH_SQL = `(SELECT COUNT(*) FROM visits v WHERE v.client_id=cl.id AND v.completed=1
      AND NOT (${NOTES_EMPTY_SQL}) AND substr(${VISIT_WHEN_SQL},1,7)=?)`;
/* Nobody is retroactively guilty. Coaching calls were only logged in the app from the
 * day this panel shipped, so counting every prior month as "missed" would open the
 * dashboard with a red row for essentially every client — noise that trains people to
 * ignore it. The first time this runs we stamp the current month as the floor; months
 * before it are never reported as missed. Admin can move the floor later via meta. */
function callsTrackedFrom(today){
  let k = getMeta('calls_tracked_from');
  if(!k){ k = today.slice(0,7); setMeta('calls_tracked_from', k); }
  return k;
}
function monthKey(d){ return d.slice(0,7); }
function prevMonthKey(k){ const [y,m] = k.split('-').map(Number); return m === 1 ? `${y-1}-12` : `${y}-${String(m-1).padStart(2,'0')}`; }
/* Winding-down clients: nothing owed from the notice month on if they opted out of the
   final visit/calls (the usual case); otherwise owed through their paid-through month. */
function windDownExempt(cl, month){
  if(!cl.notice_given_date) return false;
  if(cl.final_optout === 0) return month > (cl.paid_through_date || addDays(cl.notice_given_date, 30)).slice(0,7);
  return month >= cl.notice_given_date.slice(0,7);
}
function callsOwed(today, { coachId = null, team = null, unassigned = false } = {}){
  const thisM = monthKey(today), lastM = prevMonthKey(thisM);
  const floor = callsTrackedFrom(today);
  const dueThisMonth = +today.slice(8,10) >= CALLS_DUE_FROM_DAY;
  // Every active client is a candidate; WHO owes each month is decided per month below,
  // from the monthly snapshot (owner at the start of that month), not from today's field.
  // That is what makes a handoff clean: August's missed call stays with the launch coach
  // even after Carl takes the client in September.
  const rows = db.prepare(`
    SELECT cl.id AS client_id, cl.name AS client, cl.billing_start, cl.notice_given_date, cl.paid_through_date, cl.final_optout,
      (SELECT MAX(n.note_date) FROM client_notes n WHERE n.client_id=cl.id AND n.note_type='Coaching Call') AS last_call,
      (SELECT COUNT(*) FROM client_notes n WHERE n.client_id=cl.id AND n.note_type='Coaching Call' AND ${CALL_MONTH_SQL}=?) AS calls_this_month,
      (SELECT COUNT(*) FROM client_notes n WHERE n.client_id=cl.id AND n.note_type='Coaching Call' AND ${CALL_MONTH_SQL}=?) AS calls_last_month,
      ${VISIT_NOTED_IN_MONTH_SQL} AS visits_this_month,
      ${VISIT_NOTED_IN_MONTH_SQL} AS visits_last_month
    FROM clients cl
    WHERE cl.deleted_at IS NULL AND cl.archived_at IS NULL AND cl.status='active'
      AND EXISTS(SELECT 1 FROM contracts c WHERE c.client_id=cl.id AND c.status='active')`).all(thisM, lastM, thisM, lastM);
  const coachName = (() => { const cache = {}; return id => { if(!id) return null; if(!(id in cache)){ const c = db.prepare('SELECT name FROM coaches WHERE id=?').get(id); cache[id] = c ? c.name : null; } return cache[id]; }; })();
  const wanted = owner => unassigned ? !owner.coach_id
    : coachId ? owner.coach_id === coachId
    : team ? owner.team === team
    : !!owner.coach_id;
  const byKey = new Map(); // one row per (client, owner) — a client can legitimately appear twice across a handoff
  for(const r of rows){
    const started = (r.billing_start || '').slice(0,7);
    const owed = [];
    if(!r.calls_last_month && !r.visits_last_month && lastM >= floor && (!started || started <= lastM)) owed.push({ month: lastM, kind: 'missed' });
    if(dueThisMonth && !r.calls_this_month && !r.visits_this_month && (!started || started <= thisM)) owed.push({ month: thisM, kind: 'due' });
    for(const o of owed){
      // Winding down (notice given): the client declines the final month — no call owed
      // from the notice month on (Mike, 2026-11-05).
      if(windDownExempt(r, o.month)) continue;
      const owner = clientOwnerForMonth(r.client_id, o.month);
      if(!wanted(owner)) continue;
      const key = r.client_id + '|' + (owner.coach_id || '');
      if(!byKey.has(key)) byKey.set(key, { client_id: r.client_id, client: r.client, coach_id: owner.coach_id, coach: coachName(owner.coach_id),
        team: owner.team || null, last_call: r.last_call || null, missed: null, due: null });
      byKey.get(key)[o.kind] = o.month;
    }
  }
  const out = [...byKey.values()];
  // Worst first: a missed month outranks a merely-due one, then longest since the last call.
  out.sort((a,b) => (b.missed?1:0) - (a.missed?1:0) || (a.last_call||'').localeCompare(b.last_call||''));
  return out.slice(0, 200);
}
/* ----- Month-end reconciliation (Admin > Month-end) -----
   One call per month: revenue by team, coaching-call checklist, visit-note checklist.
   Team for a client in month M is the frozen snapshot (owner at the start of M), falling
   back to the live assignment for clients with no snapshot row. "Active in M" for a
   contract: started on or before month end and not cancelled before month start. Price is
   contracts.price, the Keap monthly-equivalent -- the same number the nightly revenue
   snapshot sums. Checkmarks are DERIVED from the data (a note exists / doesn't), never
   ticked by hand, so the list can't drift from what's actually been written. */
function monthBounds(period){
  const [y, m] = period.split('-').map(Number);
  const start = `${period}-01`;
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0,10);
  return { start, end };
}
route('GET', /^\/api\/admin\/month-end\/(\d{4}-\d{2})$/, ['admin','lead'], (req, res, m, body, user) => {
  const period = m[1]; const { start, end } = monthBounds(period);
  const teamFilter = user.role === 'lead' ? user.team : null;
  const coachName = (() => { const c = {}; return id => { if(!id) return null; if(!(id in c)){ const r = db.prepare('SELECT name FROM coaches WHERE id=?').get(id); c[id] = r ? r.name : null; } return c[id]; }; })();

  // --- Revenue by team: contracts active during the month, attributed to the client's team that month
  const contracts = db.prepare(`
    SELECT c.id, c.client_id, cl.name AS client, c.program, c.price, c.status, c.start_date, c.cancelled_at
    FROM contracts c JOIN clients cl ON cl.id=c.client_id
    WHERE cl.deleted_at IS NULL AND c.archived_at IS NULL
      AND COALESCE(c.start_date, '0000') <= ?
      AND (c.status='active' OR (c.status='cancelled' AND substr(COALESCE(c.cancelled_at,''),1,10) > ?))`).all(end, end);
  const byTeam = {};
  for(const c of contracts){
    const owner = clientOwnerForMonth(c.client_id, period);
    const team = owner.team || '(no team)';
    if(teamFilter && team !== teamFilter) continue;
    const t = (byTeam[team] ||= { team, revenue: 0, contracts: 0, clients: new Set(), unpriced: 0, rows: [] });
    t.contracts++; t.clients.add(c.client_id);
    if(c.price == null) t.unpriced++; else t.revenue += +c.price;
    // Per-client detail for the accordion: one row per contract, coach is the month's owner.
    t.rows.push({ client_id: c.client_id, client: c.client, coach_id: owner.coach_id, coach: coachName(owner.coach_id), program: c.program, price: c.price });
  }
  const revenue = Object.values(byTeam).map(t => ({ team: t.team, revenue: t.revenue, contracts: t.contracts, clients: t.clients.size, unpriced: t.unpriced,
      rows: t.rows.sort((a,b) => (b.price||0) - (a.price||0) || a.client.localeCompare(b.client)) }))
    .sort((a,b) => b.revenue - a.revenue);

  // --- Coaching calls: every client active in the month; done = a Coaching Call note for the month (for_month, else its date)
  const clients = db.prepare(`
    SELECT cl.id, cl.name, cl.billing_start, cl.notice_given_date, cl.paid_through_date, cl.final_optout FROM clients cl
    WHERE cl.deleted_at IS NULL AND (cl.archived_at IS NULL OR substr(cl.archived_at,1,10) > ?)
      AND EXISTS(SELECT 1 FROM contracts c WHERE c.client_id=cl.id AND c.archived_at IS NULL
                 AND COALESCE(c.start_date,'0000') <= ?
                 AND (c.status='active' OR (c.status='cancelled' AND substr(COALESCE(c.cancelled_at,''),1,10) > ?)))
    ORDER BY cl.name`).all(end, end, end);
  const callQ = db.prepare(`SELECT COUNT(*) n, MAX(n.note_date) last FROM client_notes n WHERE n.client_id=? AND n.note_type='Coaching Call' AND ${CALL_MONTH_SQL}=?`);
  const visitQ = db.prepare(`SELECT COUNT(*) n, MAX(COALESCE(v.completed_date, v.scheduled_week, v.cal_week, v.due)) last FROM visits v
    WHERE v.client_id=? AND v.completed=1 AND NOT (${NOTES_EMPTY_SQL}) AND COALESCE(v.completed_date, v.scheduled_week, v.cal_week, v.due) BETWEEN ? AND ?`);
  const calls = [];
  for(const cl of clients){
    if((cl.billing_start||'').slice(0,7) > period) continue; // not billing yet that month
    if(windDownExempt(cl, period)) continue; // winding down — no call owed this month
    const owner = clientOwnerForMonth(cl.id, period);
    if(teamFilter && owner.team !== teamFilter) continue;
    const r = callQ.get(cl.id, period), vq = visitQ.get(cl.id, start, end);
    const done = r.n > 0 || vq.n > 0;
    calls.push({ client_id: cl.id, client: cl.name, team: owner.team || null, coach_id: owner.coach_id, coach: coachName(owner.coach_id), done, calls: r.n, visits: vq.n,
      covered_by: r.n && vq.n ? 'both' : r.n ? 'call' : vq.n ? 'visit' : null, last: [r.last, vq.last].filter(Boolean).sort().pop() || null });
  }
  calls.sort((a,b) => (a.done - b.done) || (a.team||'').localeCompare(b.team||'') || a.client.localeCompare(b.client));

  // --- Visit notes: visits that happened (completed, scheduled_week in month) or were on the
  //     calendar for a week in the month; done = any note field filled
  // Real visit rows: completed in the month (by completion date, else the week it ran),
  // or open and placed on a calendar week that overlaps the month.
  const today = new Date().toISOString().slice(0,10);
  const visits = db.prepare(`
    SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.completed, v.scheduled_week, v.cal_week, v.completed_date, v.team,
      COALESCE(v.completed_by_coach_id, v.cal_coach) AS coach_id, v.cal_coach, v.notes_waived_at,
      (COALESCE(v.notes_wins,'')<>'' OR COALESCE(v.notes_issues,'')<>'' OR COALESCE(v.notes_focus,'')<>'' OR COALESCE(v.notes_commitments,'')<>'') AS has_notes
    FROM visits v
    WHERE (v.completed=1 AND COALESCE(v.completed_date, v.scheduled_week, v.cal_week, v.due) BETWEEN ? AND ?)
       OR (v.completed=0 AND v.cal_week IS NOT NULL AND v.cal_week <= ? AND date(v.cal_week,'+6 days') >= ?)
    ORDER BY COALESCE(v.scheduled_week, v.cal_week)`).all(start, end, end, start);
  const visitNotes = visits.map(v => {
    const when = v.completed ? (v.completed_date || v.scheduled_week || v.cal_week) : v.cal_week;
    const weekOver = v.cal_week ? (new Date(v.cal_week + 'T12:00:00').getTime() + 6*864e5) < Date.parse(today + 'T12:00:00') : true;
    const pre = (when || '') < notesTrackedFrom();
    const waived = !!v.notes_waived_at;
    return { id: v.id, kind: 'visit', client: v.client, client_id: v.client_id, program: v.program, cycle: v.cycle, team: v.team || null,
      coach_id: v.coach_id, coach: coachName(v.coach_id), when, completed: !!v.completed, waived, pre_tracking: pre,
      done: !!v.has_notes || waived || pre,
      state: v.completed ? (v.has_notes ? 'done' : waived ? 'waived' : pre ? 'pre_tracking' : 'no_notes') : (weekOver ? (pre ? 'pre_tracking' : 'not_marked_done') : 'upcoming') };
  });
  // Legacy "visit" calendar blocks from the 2026 sheet. The global calendar draws these,
  // so a month-end list that ignored them under-counted by 2-3x. They are not visit
  // records — no cycle, no notes fields — so they can never be ✓ here; they show as
  // "Sheet visit (not tracked)" until Sheet Recon converts them. A block that coincides
  // with a real visit (same coach, same week, same client) is a duplicate and is skipped.
  const matchClient = buildSheetLabelMatcher();
  const blocks = db.prepare(`SELECT b.coach_id, b.week, b.label, c.team FROM blocks b LEFT JOIN coaches c ON c.id=b.coach_id
    WHERE b.kind IN ('visit','visit_legacy') AND b.week <= ? AND date(b.week,'+6 days') >= ? ORDER BY b.week`).all(end, start);
  for(const b of blocks){
    const m = matchClient(b.label);
    if(m && visits.some(v => v.cal_coach === b.coach_id && v.cal_week === b.week && v.client_id === m.id)) continue;
    visitNotes.push({ id: null, kind: 'sheet', client: m ? m.name : b.label, client_id: m ? m.id : null, matched: !!m, label: b.label,
      program: '', cycle: '', team: b.team || null, coach_id: b.coach_id, coach: coachName(b.coach_id), when: b.week,
      completed: false, done: false, state: 'not_tracked' });
  }
  visitNotes.sort((a,b) => (a.done - b.done) || (a.when||'').localeCompare(b.when||''));
  const filteredVisitNotes = visitNotes.filter(v => !teamFilter || v.team === teamFilter);

  send(res, 200, { period, start, end, team: teamFilter, revenue, calls, visitNotes: filteredVisitNotes,
    summary: { revenueTotal: revenue.reduce((s,t)=>s+t.revenue,0), callsDone: calls.filter(c=>c.done).length, callsTotal: calls.length,
      visitsDone: filteredVisitNotes.filter(v=>v.done).length, visitsTotal: filteredVisitNotes.length,
      sheetVisits: filteredVisitNotes.filter(v=>v.kind==='sheet').length, notesTrackedFrom: notesTrackedFrom() } });
});
/* ----- Today: the role-aware action queue the dashboard is built from -----
   One place that answers "what needs a person right now", computed fresh from
   the DB on every load. Ordering inside each list is worst-first. */
route('GET', /^\/api\/today$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const today = new Date().toISOString().slice(0,10);
  const plus30 = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,10);
  const plus14 = new Date(Date.now()+14*24*60*60*1000).toISOString().slice(0,10);
  const cut60 = new Date(Date.now()-60*24*60*60*1000).toISOString().slice(0,10);
  const cut30 = new Date(Date.now()-30*24*60*60*1000).toISOString().slice(0,10);

  if(user.role === 'coach'){
    const mine = `(v.cal_coach=? OR EXISTS(SELECT 1 FROM clients cl WHERE cl.id=v.client_id AND cl.assigned_coach_id=?))`;
    const nextVisit = db.prepare(`SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.cal_week
      FROM visits v WHERE v.completed=0 AND v.cal_coach=? AND v.cal_week>=? ORDER BY v.cal_week LIMIT 1`).get(user.coach_id, today);
    const overdueMine = db.prepare(`SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.cal_week
      FROM visits v WHERE v.completed=0 AND v.due<? AND ${mine} ORDER BY v.due LIMIT 20`).all(today, user.coach_id, user.coach_id);
    const dueSoonMine = db.prepare(`SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.cal_week
      FROM visits v WHERE v.completed=0 AND v.due>=? AND v.due<=? AND ${mine} ORDER BY v.due LIMIT 20`).all(today, plus30, user.coach_id, user.coach_id);
    const missingNotes = db.prepare(`SELECT v.id, v.client, v.client_id, v.scheduled_week
      FROM visits v WHERE v.completed=1 AND v.completed_by_coach_id=? AND COALESCE(v.scheduled_week, v.due)>=?
      AND ${notesOwedSql()} ORDER BY v.scheduled_week DESC LIMIT 20`).all(user.coach_id, cut30);
    // Placed on a week that has now passed, still not marked complete. The app can't tell
    // whether the coach went and forgot to log it or didn't go — either way it needs a hand.
    // Independent of the due date: a visit placed early can be in this state while its due
    // date is still weeks out, which is exactly when it fell through the cracks before.
    const weekPassed = db.prepare(`SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.cal_week
      FROM visits v WHERE v.completed=0 AND v.cal_week IS NOT NULL AND date(v.cal_week,'+6 days')<? AND ${weekPassedTrackedSql()} AND ${mine}
      ORDER BY v.cal_week LIMIT 20`).all(today, user.coach_id, user.coach_id);
    return send(res, 200, { role:'coach', nextVisit: nextVisit||null, overdueMine, dueSoonMine, missingNotes, weekPassed,
      callsOwed: callsOwed(today, { coachId: user.coach_id }), callsMonth: monthKey(today) });
  }

  const teamFilter = user.role === 'lead' ? user.team : null;
  const tf = teamFilter ? ` AND v.team=?` : '';
  const tArgs = teamFilter ? [teamFilter] : [];
  // Overdue with NO plan — the actual fires. Late-but-scheduled is a separate, calmer list.
  const overdueNoPlan = db.prepare(`SELECT v.id, v.client, v.client_id, v.team, v.program, v.cycle, v.due
    FROM visits v WHERE v.completed=0 AND v.cal_week IS NULL AND v.due<?${tf} ORDER BY v.due LIMIT 100`).all(today, ...tArgs);
  const lateOnCalendar = db.prepare(`SELECT COUNT(*) c FROM visits v WHERE v.completed=0 AND v.cal_week IS NOT NULL AND v.due<?${tf}`).get(today, ...tArgs).c;
  // Confirm-completed to-do: a visit scheduled on a week that's already fully passed but
  // still not marked done. The 2026-sheet apply places past visits without completing them
  // (the sheet shows scheduled, not confirmed-done), so the admin verifies each happened.
  const monThis = (()=>{ const d=new Date(); const off=(d.getUTCDay()+6)%7; d.setUTCDate(d.getUTCDate()-off); return d.toISOString().slice(0,10); })();
  const toConfirm = db.prepare(`SELECT v.id, v.client, v.client_id, v.team, v.program, v.cycle, v.due, v.cal_week, v.cal_coach
    FROM visits v WHERE v.completed=0 AND v.cal_week IS NOT NULL AND v.cal_week<?${tf} ORDER BY v.cal_week DESC LIMIT 200`).all(monThis, ...tArgs);
  const dueSoonUnscheduled = db.prepare(`SELECT v.id, v.client, v.client_id, v.team, v.program, v.cycle, v.due
    FROM visits v WHERE v.completed=0 AND v.cal_week IS NULL AND v.due>=? AND v.due<=?${tf} ORDER BY v.due LIMIT 100`).all(today, plus30, ...tArgs);
  // At-risk: active paying visit-clients with nothing recent and nothing planned.
  let atRisk = db.prepare(`SELECT cl.id, cl.name, cl.assigned_coach_id
    FROM clients cl WHERE cl.status='active' AND cl.deleted_at IS NULL
    AND EXISTS(SELECT 1 FROM contracts k WHERE k.client_id=cl.id AND k.status='active' AND k.program!='Coaching Only')
    AND NOT EXISTS(SELECT 1 FROM visits v WHERE v.client_id=cl.id AND v.completed=1 AND COALESCE(v.scheduled_week, v.due)>=?)
    AND NOT EXISTS(SELECT 1 FROM visits v WHERE v.client_id=cl.id AND v.completed=0 AND v.cal_week IS NOT NULL)
    ORDER BY cl.name LIMIT 50`).all(cut60);
  if(teamFilter){
    const teamCoachIds = new Set(db.prepare('SELECT id FROM coaches WHERE team=?').all(teamFilter).map(r=>r.id));
    atRisk = atRisk.filter(c => c.assigned_coach_id && teamCoachIds.has(c.assigned_coach_id));
  }
  const missingNotes = db.prepare(`SELECT v.id, v.client, v.client_id, v.scheduled_week, v.completed_by_coach_id
    FROM visits v WHERE v.completed=1 AND v.completed_by_coach_id IS NOT NULL AND COALESCE(v.scheduled_week, v.due)>=?${tf}
    AND ${notesOwedSql()} ORDER BY v.scheduled_week DESC LIMIT 50`).all(cut30, ...tArgs);
  const weekPassed = db.prepare(`SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.cal_week, v.cal_coach
    FROM visits v WHERE v.completed=0 AND v.cal_week IS NOT NULL AND date(v.cal_week,'+6 days')<? AND ${weekPassedTrackedSql()}${tf} ORDER BY v.cal_week LIMIT 50`).all(today, ...tArgs);
  const holdsExpiring = db.prepare(`SELECT id, name, coach_id, expires FROM prospect_holds
    WHERE status='active' AND expires IS NOT NULL AND expires<=? ORDER BY expires LIMIT 20`).all(plus14)
    .filter(h => { if(!teamFilter) return true; const c = getCoach(h.coach_id); return c && c.team === teamFilter; });
  const pendingCount = db.prepare("SELECT COUNT(*) c FROM pending_clients WHERE status='pending'").get().c;
  const completedThisMonth = db.prepare(`SELECT COUNT(*) c FROM visits v WHERE v.completed=1 AND COALESCE(v.scheduled_week,v.due) LIKE ?${tf}`)
    .get(today.slice(0,7)+'%', ...tArgs).c;
  const callsOwedAll = callsOwed(today, { team: teamFilter });
  const callsUnowned = teamFilter ? [] : callsOwed(today, { unassigned: true });
  send(res, 200, { role: user.role, team: teamFilter, overdueNoPlan, lateOnCalendar, dueSoonUnscheduled, toConfirm, atRisk, missingNotes, weekPassed, holdsExpiring, pendingCount, completedThisMonth,
    callsOwed: callsOwedAll, callsUnowned, callsMonth: monthKey(today) });
});

/* ----- coaches & teams ----- */
route('POST', /^\/api\/coaches$/, ['admin','lead'], (req, res, m, body, user) => {
  if(!body.name) return err(res, 400, 'name required');
  if(!canEditTeam(user, body.team)) return err(res, 403, 'Not your team');
  const id = (body.team + '_' + body.name).toLowerCase().replace(/[^a-z0-9]+/g,'_') + '_' + Date.now().toString(36);
  db.prepare('INSERT INTO coaches(id,name,team) VALUES(?,?,?)').run(id, body.name.trim(), body.team);
  log(user.email, 'coach.add', { id, name: body.name, team: body.team });
  send(res, 200, { ok: true, id });
});
route('PATCH', /^\/api\/coaches\/([\w-]+)$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(!canEditTeam(user, c.team) || (body.team && !canEditTeam(user, body.team))) return err(res, 403, 'Not your team');
  if(body.name) db.prepare('UPDATE coaches SET name=? WHERE id=?').run(body.name.trim(), c.id);
  if(body.team && body.team !== c.team){
    const leads = teamLedBy(c.id);
    if(leads) return err(res, 400, `${c.name} leads Team ${leads} — pick a new lead for that team before moving them`);
    if(!teamRow(body.team)) return err(res, 400, 'no such team');
  }
  if(body.team){
    db.prepare('UPDATE coaches SET team=? WHERE id=?').run(body.team, c.id);
    db.prepare('UPDATE visits SET team=? WHERE cal_coach=? AND completed=0').run(body.team, c.id);
    // Unplaced visits have no cal_coach; their coach is the client's assigned coach. Before
    // this they kept the old team label when the coach moved, so they surfaced in the wrong
    // lead's to-schedule list and the right lead got "Not your team" trying to place them
    // (Metro Toyota / Vicki Johns, 2026-09-17).
    db.prepare(`UPDATE visits SET team=? WHERE completed=0 AND cal_coach IS NULL
      AND client_id IN (SELECT id FROM clients WHERE assigned_coach_id=?)`).run(body.team, c.id);
    // Keep their login in step — without this the coach's own nav, team overview and
    // to-schedule list stay pointed at the team they just left.
    db.prepare('UPDATE users SET team=? WHERE coach_id=?').run(body.team, c.id);
  }
  if(body.phone !== undefined) db.prepare('UPDATE coaches SET phone=? WHERE id=?').run(String(body.phone||'').trim(), c.id);
  if(body.start_date !== undefined){
    if(body.start_date && !/^\d{4}-\d{2}-\d{2}$/.test(body.start_date)) return err(res, 400, 'bad start date');
    db.prepare('UPDATE coaches SET start_date=? WHERE id=?').run(body.start_date || null, c.id);
  }
  // Handle coach certification levels
  if(body.is_handoff_capable !== undefined) db.prepare('UPDATE coaches SET is_handoff_capable=? WHERE id=?').run(body.is_handoff_capable ? 1 : 0, c.id);
  // is_lead is derived from teams.lead_coach_id now; the old checkbox routes through the
  // one write path so it can never create a second lead on a team.
  if(body.is_lead !== undefined){
    const cur = getCoach(c.id);
    try{
      if(body.is_lead){ if(!cur.team) return err(res, 400, 'coach has no team'); setTeamLead(cur.team, c.id, user.email); }
      else { const leads = teamLedBy(c.id); if(leads) setTeamLead(leads, null, user.email); }
    }catch(e){ return err(res, 400, e.message); }
  }
  if(body.is_advisor_only !== undefined) db.prepare('UPDATE coaches SET is_advisor_only=? WHERE id=?').run(body.is_advisor_only ? 1 : 0, c.id);
  log(user.email, 'coach.edit', { id: c.id, ...body });
  send(res, 200, { ok: true });
});
/* ----- Offboard a coach (quit / let go) — 2026-10-16 -----
   One action that does everything leaving involves, instead of the old one-click
   Deactivate that dumped every store into "unassigned" and left the login working:
   - each assigned store goes to the coach picked for it (or is left unassigned), using the
     same cascade as a single-client reassignment
   - visits they were covering for other coaches go back to that client's coach if the week
     is free there, else to the to-schedule list
   - their future blocks (Home/Off/Training) are cleared
   - their login is switched off (admins excepted) — sessions die immediately
   - if they lead a team, the team gets the new lead picked here (or none for now)
   - left_date / reason recorded; completed history stays credited to them
   Current-month coaching-call ownership stays with them via the month snapshot (by design). */
route('GET', /^\/api\/coaches\/([\w-]+)\/offboard-preview$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  const today = new Date().toISOString().slice(0,10);
  const thisMon = snapMonday(today);
  const clients = db.prepare(`SELECT cl.id, cl.name,
      (SELECT GROUP_CONCAT(DISTINCT program) FROM contracts WHERE client_id=cl.id AND status='active' AND archived_at IS NULL) AS programs,
      (SELECT COUNT(*) FROM visits v WHERE v.client_id=cl.id AND v.completed=0) AS open_visits,
      (SELECT COUNT(*) FROM visits v WHERE v.client_id=cl.id AND v.completed=0 AND v.cal_coach=?) AS on_their_calendar,
      (SELECT MIN(cal_week) FROM visits v WHERE v.client_id=cl.id AND v.completed=0 AND v.cal_week>=?) AS next_visit
    FROM clients cl WHERE cl.assigned_coach_id=? AND cl.deleted_at IS NULL AND cl.archived_at IS NULL ORDER BY cl.name`).all(c.id, thisMon, c.id);
  const covering = db.prepare(`SELECT v.id, v.client, v.cycle, v.program, v.cal_week, co.name AS owner_name
      FROM visits v LEFT JOIN clients cl ON cl.id=v.client_id LEFT JOIN coaches co ON co.id=cl.assigned_coach_id
      WHERE v.cal_coach=? AND v.completed=0 AND (cl.assigned_coach_id IS NULL OR cl.assigned_coach_id<>?) ORDER BY v.cal_week`).all(c.id, c.id);
  const candidates = db.prepare(`SELECT id, name, team,
      (SELECT COUNT(*) FROM clients WHERE assigned_coach_id=coaches.id AND deleted_at IS NULL AND archived_at IS NULL) AS stores
    FROM coaches WHERE active=1 AND id<>? ORDER BY team, name`).all(c.id).filter(x => canEditTeam(user, x.team));
  send(res, 200, {
    coach: c, today, clients, covering, candidates,
    leadsTeam: teamLedBy(c.id),
    logins: db.prepare('SELECT email, role, active FROM users WHERE coach_id=?').all(c.id),
    futureBlocks: db.prepare('SELECT COUNT(*) n FROM blocks WHERE coach_id=? AND week>=?').get(c.id, thisMon).n,
    callsOwedNow: callsOwed(today, { coachId: c.id }).length,
  });
});
route('POST', /^\/api\/coaches\/([\w-]+)\/offboard$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(!c.active) return err(res, 400, 'Coach is already inactive');
  if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  body = body || {};
  const today = new Date().toISOString().slice(0,10);
  const leftDate = /^\d{4}-\d{2}-\d{2}$/.test(body.left_date || '') ? body.left_date : today;
  const reason = String(body.reason || '').trim().slice(0, 200) || null;
  const assignments = body.assignments && typeof body.assignments === 'object' ? body.assignments : {};
  const clients = db.prepare('SELECT * FROM clients WHERE assigned_coach_id=? AND deleted_at IS NULL AND archived_at IS NULL').all(c.id);
  // Validate every destination before writing anything, so nothing half-happens.
  const destFor = {};
  for(const cl of clients){
    const toId = assignments[cl.id] ? String(assignments[cl.id]) : '';
    if(!toId){ destFor[cl.id] = null; continue; }
    const d = getCoach(toId);
    if(!d || !d.active || d.id === c.id) return err(res, 400, `${cl.name}: pick an active coach other than ${c.name}`);
    if(!canEditTeam(user, d.team)) return err(res, 403, `${cl.name}: ${d.name} is not on your team`);
    destFor[cl.id] = d;
  }
  const ledTeam = teamLedBy(c.id);
  const newLeadId = ledTeam && body.new_lead_coach_id ? String(body.new_lead_coach_id) : null;
  if(newLeadId){
    const nl = getCoach(newLeadId);
    if(!nl || !nl.active || nl.id === c.id) return err(res, 400, 'Pick an active coach as the new team lead');
    const elsewhere = teamLedBy(nl.id);
    if(elsewhere && elsewhere !== ledTeam) return err(res, 400, `${nl.name} already leads Team ${elsewhere}`);
  }
  const summary = { reassigned: 0, unassigned: 0, keptWeek: 0, needsReplacing: 0, teamMoved: 0, coveringMoved: 0, coveringUnscheduled: 0,
    blocksRemoved: 0, loginsDisabled: 0, leadTeam: ledTeam || null, newLead: newLeadId, callsOwedNow: callsOwed(today, { coachId: c.id }).length };
  // Team lead first — setTeamLead runs its own transaction and steps the old lead down.
  if(ledTeam){
    try{ setTeamLead(ledTeam, newLeadId, user.email); }
    catch(e){ return err(res, 400, 'Could not change the team lead: ' + e.message); }
  }
  const thisMon = snapMonday(today);
  db.exec('BEGIN');
  try{
    for(const cl of clients){
      const d = destFor[cl.id];
      const r = reassignClientCoach(cl, d, user.email, { vacateCoachId: c.id });
      if(d){ summary.reassigned++; summary.keptWeek += r.cascade.keptWeek; summary.needsReplacing += r.cascade.needsReplacing; summary.teamMoved += r.cascade.teamMoved; }
      else { summary.unassigned++; summary.needsReplacing += r.vacated; }
    }
    // Whatever is still on their calendar belongs to someone else's client (covering).
    const left = db.prepare('SELECT v.*, cl.assigned_coach_id AS owner FROM visits v LEFT JOIN clients cl ON cl.id=v.client_id WHERE v.cal_coach=? AND v.completed=0').all(c.id);
    for(const v of left){
      const owner = v.owner && v.owner !== c.id ? getCoach(v.owner) : null;
      if(owner && owner.active && cellFree(owner.id, v.cal_week, v.id)){
        db.prepare('UPDATE visits SET cal_coach=?, team=? WHERE id=?').run(owner.id, owner.team, v.id); summary.coveringMoved++;
      } else {
        db.prepare('UPDATE visits SET cal_coach=NULL, cal_week=NULL WHERE id=?').run(v.id); summary.coveringUnscheduled++;
      }
    }
    summary.blocksRemoved = db.prepare('DELETE FROM blocks WHERE coach_id=? AND week>=?').run(c.id, thisMon).changes;
    summary.loginsDisabled = db.prepare("UPDATE users SET active=0 WHERE coach_id=? AND active=1 AND role<>'admin'").run(c.id).changes;
    db.prepare('UPDATE coaches SET active=0, is_lead=0, left_date=?, reason=? WHERE id=?').run(leftDate, reason, c.id);
    db.exec('COMMIT');
  }catch(e){
    db.exec('ROLLBACK');
    return err(res, 500, `Offboarding failed and the store/calendar changes were rolled back${ledTeam ? ` (the Team ${ledTeam} lead change already went through)` : ''}: ` + (e && e.message || e));
  }
  log(user.email, 'coach.offboard', { id: c.id, name: c.name, team: c.team, leftDate, reason, ...summary });
  send(res, 200, { ok: true, ...summary });
});
route('DELETE', /^\/api\/coaches\/([\w-]+)$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  // Reassignment is optional — pass reassignToCoachId to hand this coach's current
  // stores + open scheduled slots to someone else in one step; omit it to just free
  // them up (stores become unassigned, slots return to the to-schedule pool).
  // Either way, nothing about their COMPLETED history changes — completed_by_coach_id
  // permanently credits the coach who actually did the work, so their profile/history
  // stays intact and correct even after they're deactivated.
  const toId = body && body.reassignToCoachId ? String(body.reassignToCoachId) : null;
  let dest = null;
  if(toId){
    dest = getCoach(toId);
    if(!dest) return err(res, 400, 'reassignment target coach not found');
    if(!canEditTeam(user, dest.team)) return err(res, 403, 'Reassignment target is not on your team');
  }
  const storesMoved = db.prepare('SELECT COUNT(*) n FROM clients WHERE assigned_coach_id=?').get(c.id).n;
  db.prepare('UPDATE clients SET assigned_coach_id=? WHERE assigned_coach_id=?').run(toId, c.id);
  // Every visit currently on this coach's calendar (cal_coach set implies cal_week set —
  // this never touches unscheduled work, that's tracked via clients.assigned_coach_id
  // above, not here). Reassigning blindly onto the new coach's calendar without checking
  // for a conflict would silently double-book them if they already have something that
  // week — same cellFree check used for a single-client coach reassignment, applied here
  // too so both paths behave identically.
  const cascade = { keptWeek: 0, needsReplacing: 0, unscheduled: 0 };
  const openVisits = db.prepare('SELECT * FROM visits WHERE cal_coach=? AND completed=0').all(c.id);
  for(const v of openVisits){
    if(dest && cellFree(dest.id, v.cal_week, v.id)){
      db.prepare('UPDATE visits SET cal_coach=?, team=? WHERE id=?').run(dest.id, dest.team, v.id);
      cascade.keptWeek++;
    } else if(dest){
      db.prepare('UPDATE visits SET cal_coach=NULL, cal_week=NULL, team=? WHERE id=?').run(dest.team, v.id);
      cascade.needsReplacing++;
    } else {
      db.prepare('UPDATE visits SET cal_coach=NULL, cal_week=NULL WHERE id=?').run(v.id);
      cascade.unscheduled++;
    }
  }
  db.prepare("UPDATE users SET active=0 WHERE coach_id=? AND role<>'admin'").run(c.id);
  const ledTeam = teamLedBy(c.id);
  if(ledTeam){ try{ setTeamLead(ledTeam, null, user.email); }catch(e){ console.warn('coach.remove: could not clear lead', e.message); } }
  db.prepare('UPDATE coaches SET active=0, is_lead=0, left_date=COALESCE(left_date, ?) WHERE id=?').run(new Date().toISOString().slice(0,10), c.id);
  log(user.email, 'coach.remove', { id: c.id, name: c.name, storesMoved, reassignedTo: toId || null, ...cascade });
  send(res, 200, { ok: true, storesMoved, cascade });
});
route('GET', /^\/api\/coaches\/inactive$/, ['admin','lead'], (req, res, m, body, user) => {
  const rows = db.prepare('SELECT * FROM coaches WHERE active=0 ORDER BY team,name').all()
    .filter(c => canEditTeam(user, c.team));
  send(res, 200, rows);
});
route('POST', /^\/api\/coaches\/([\w-]+)\/reactivate$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  if(c.active) return err(res, 400, 'Coach is already active');
  db.prepare('UPDATE coaches SET active=1, left_date=NULL, reason=NULL WHERE id=?').run(c.id);
  const loginsRestored = db.prepare('UPDATE users SET active=1 WHERE coach_id=? AND active=0').run(c.id).changes;
  log(user.email, 'coach.reactivate', { id: c.id, name: c.name, team: c.team, loginsRestored });
  send(res, 200, { ok: true, loginsRestored });
});

/* Permanently delete a coach (only allowed for inactive/former coaches) */
route('DELETE', /^\/api\/coaches\/([\w-]+)\/permanent$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(!canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  if(c.active !== 0) return err(res, 400, 'Only former coaches (inactive=0) can be permanently deleted. Deactivate the coach first.');
  // Permanent deletion of a coach — this is irreversible and removes all coach records
  // NOTE: completed_by_coach_id references in visits table will become orphaned (NULL) if
  // we want to maintain referential integrity, or we leave them as-is if there's no
  // foreign key constraint. For now, we leave completed_by_coach_id intact so historical
  // visit records still show who did the work, even if that coach record no longer exists.
  // This maintains historical accuracy while removing the coach from the active system.
  db.prepare('DELETE FROM coaches WHERE id=?').run(c.id);
  log(user.email, 'coach.permanent_delete', { id: c.id, name: c.name, team: c.team });
  send(res, 200, { ok: true, deleted: c.name });
});
/* Get all coaches (active and inactive) for assignment purposes */
route('GET', /^\/api\/coaches\/all$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  let query = 'SELECT * FROM coaches ORDER BY active DESC, team, name';
  let rows = db.prepare(query).all();
  if(user.role !== 'admin') rows = rows.filter(c => canEditTeam(user, c.team));
  send(res, 200, rows);
});
/* ----- coach profile: assigned stores, visit history, notes — the "what happens
   when a coach leaves" answer is that none of this ever disappears. A deactivated
   coach's profile is still fully browsable by admins/leads; only future scheduling
   moves on without them. ----- */
route('GET', /^\/api\/coaches\/([\w-]+)\/profile$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const c = getCoach(m[1]); if(!c) return err(res, 404, 'not found');
  if(user.role === 'coach' && user.coach_id !== c.id) return err(res, 403, 'You can only view your own profile');
  if(user.role === 'lead' && !canEditTeam(user, c.team)) return err(res, 403, 'Not your team');
  const todayIso = new Date().toISOString().slice(0,10);
  const yr = todayIso.slice(0,4);
  const login = db.prepare('SELECT email, role, active FROM users WHERE coach_id=? ORDER BY active DESC LIMIT 1').get(c.id) || null;
  const leadsTeam = teamLedBy(c.id);
  const teamLead = (db.prepare('SELECT co.name FROM teams t JOIN coaches co ON co.id=t.lead_coach_id WHERE t.name=?').get(c.team) || {}).name || null;

  // Stores: one row per assigned client with the things an admin actually asks about it.
  const assignedClients = db.prepare(`
    SELECT cl.id, cl.name, cl.status,
      (SELECT GROUP_CONCAT(DISTINCT c2.program) FROM contracts c2 WHERE c2.client_id=cl.id AND c2.status='active') AS programs,
      (SELECT MIN(v.due) FROM visits v WHERE v.client_id=cl.id AND v.completed=0) AS next_due,
      (SELECT v.cal_week FROM visits v WHERE v.client_id=cl.id AND v.completed=0 AND v.cal_week IS NOT NULL ORDER BY v.cal_week LIMIT 1) AS next_week,
      (SELECT MAX(COALESCE(v.completed_date, v.scheduled_week)) FROM visits v WHERE v.client_id=cl.id AND v.completed=1) AS last_visit,
      (SELECT MAX(n.note_date) FROM client_notes n WHERE n.client_id=cl.id AND n.note_type='Coaching Call') AS last_call,
      (SELECT COUNT(*) FROM visits v WHERE v.client_id=cl.id AND v.completed=0 AND v.due<?) AS overdue_n
    FROM clients cl WHERE cl.assigned_coach_id=? AND cl.deleted_at IS NULL AND cl.archived_at IS NULL ORDER BY cl.name`).all(todayIso, c.id);

  const visitHistory = db.prepare(`
    SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.scheduled_week, v.completed_date, v.store,
      (COALESCE(v.notes_wins,'')<>'' OR COALESCE(v.notes_issues,'')<>'' OR COALESCE(v.notes_focus,'')<>'' OR COALESCE(v.notes_commitments,'')<>'') AS has_notes,
      v.notes_waived_at, v.notes_waived_reason,
      (${VISIT_WHEN_SQL} < '${notesTrackedFrom()}') AS pre_tracking
    FROM visits v WHERE v.completed_by_coach_id=? AND v.completed=1 ORDER BY COALESCE(v.completed_date, v.scheduled_week) DESC LIMIT 500`).all(c.id);
  const upcoming = db.prepare(`
    SELECT v.id, v.client, v.client_id, v.program, v.cycle, v.due, v.cal_week
    FROM visits v WHERE v.cal_coach=? AND v.completed=0 ORDER BY v.cal_week`).all(c.id);
  const completedThisYear = visitHistory.filter(v => (v.completed_date || v.scheduled_week || '').slice(0,4) === yr).length;
  const notes = db.prepare(`
    SELECT n.id, n.client_id, cl.name AS client_name, n.note_date, n.for_month, n.note_type, n.body, n.store, n.author_name, n.author_email, n.source, n.visit_id
    FROM client_notes n JOIN clients cl ON cl.id = n.client_id
    WHERE n.author_email IN (SELECT email FROM users WHERE coach_id=?)
    ORDER BY n.note_date DESC, n.id DESC LIMIT 300`).all(c.id);

  // Needs attention: everything in this coach's court, worked out fresh. Same definitions
  // as Today so the admin and the coach are looking at the same list.
  const in14 = new Date(Date.now() + 14*864e5).toISOString().slice(0,10);
  const openWork = db.prepare(`
    SELECT v.id, v.client, v.client_id, v.due, v.program, v.cycle, v.cal_week, v.cal_coach
    FROM visits v LEFT JOIN clients cl ON cl.id = v.client_id
    WHERE v.completed=0 AND (v.cal_coach=? OR cl.assigned_coach_id=?)
    ORDER BY v.due`).all(c.id, c.id);
  const overdue = openWork.filter(v => v.due && v.due < todayIso);
  const dueSoon = openWork.filter(v => v.due && v.due >= todayIso && v.due <= in14);
  const weekPassed = openWork.filter(v => v.cal_week && v.cal_week >= notesTrackedFrom() && new Date(v.cal_week+'T12:00:00').getTime() + 6*864e5 < Date.parse(todayIso+'T12:00:00'));
  const missingNotes = db.prepare(`
    SELECT v.id, v.client, v.client_id, v.cycle, v.program, COALESCE(v.completed_date, v.scheduled_week) AS visited
    FROM visits v
    WHERE v.completed_by_coach_id=? AND v.completed=1 AND ${notesOwedSql()}
    ORDER BY visited DESC LIMIT 50`).all(c.id);
  const callsOwedNow = callsOwed(todayIso, { coachId: c.id });
  send(res, 200, {
    coach: c, login, leadsTeam, teamLead,
    assignedClients,
    stats: { assignedStores: assignedClients.length, completedThisYear, allTimeCompleted: visitHistory.length, upcomingCount: upcoming.length,
      attention: overdue.length + missingNotes.length + weekPassed.length + callsOwedNow.length },
    visitHistory, upcoming, notes,
    todo: { overdue, dueSoon, weekPassed, missingNotes, callsOwed: callsOwedNow },
  });
});
/* ----- Video guides (Scribe embeds on the FAQ page) -----
   Stored as JSON in meta.guides so an admin can add the next walkthrough from the FAQ page
   itself instead of a deploy. Each guide: { id, title, url, roles[], created }. `url` is the
   Scribe embed src — admins may paste the whole <iframe ...> tag; we pull the src out. Only
   scribehow.com embeds are accepted, so this can never become a way to frame arbitrary
   third-party pages inside the app. */
function allGuides(){ try{ const a = JSON.parse(getMeta('guides') || '[]'); return Array.isArray(a) ? a : []; }catch(_){ return []; } }
function guidesFor(role){ return allGuides().filter(g => !g.roles || !g.roles.length || g.roles.includes(role)); }
function parseScribeEmbed(raw){
  let url = String(raw || '').trim();
  const m = url.match(/src=["']([^"']+)["']/i); if(m) url = m[1];
  url = url.replace(/&amp;/g, '&');
  try{
    const u = new URL(url);
    if(!/(^|\.)scribehow\.com$/i.test(u.hostname)) return null;
    // Normalise share links to embed links: /shared/X -> /embed/X ; keep ?as=video if present
    if(u.pathname.startsWith('/shared/')) u.pathname = u.pathname.replace('/shared/', '/embed/');
    if(!u.pathname.startsWith('/embed/')) return null;
    return u.toString();
  }catch(_){ return null; }
}
route('POST', /^\/api\/guides$/, ['admin'], (req, res, m, body, user) => {
  const title = String(body.title || '').trim();
  const url = parseScribeEmbed(body.embed || body.url);
  if(!title) return err(res, 400, 'title required');
  if(!url) return err(res, 400, 'Paste the Scribe embed code or a scribehow.com/embed link');
  const ROLES = ['admin','lead','sales','coach'];
  const roles = Array.isArray(body.roles) ? body.roles.filter(r => ROLES.includes(r)) : [];
  const guides = allGuides();
  const g = { id: 'g_' + Date.now().toString(36), title, url, roles, created: new Date().toISOString(), by: user.email };
  guides.push(g); setMeta('guides', JSON.stringify(guides));
  log(user.email, 'guide.add', { id: g.id, title });
  send(res, 200, { ok: true, guide: g });
});
route('PATCH', /^\/api\/guides\/([\w-]+)$/, ['admin'], (req, res, m, body, user) => {
  const guides = allGuides(); const g = guides.find(x => x.id === m[1]); if(!g) return err(res, 404, 'not found');
  if(body.title !== undefined){ const t = String(body.title).trim(); if(!t) return err(res, 400, 'title required'); g.title = t; }
  if(body.embed !== undefined || body.url !== undefined){ const u = parseScribeEmbed(body.embed || body.url); if(!u) return err(res, 400, 'bad Scribe link'); g.url = u; }
  if(body.roles !== undefined) g.roles = Array.isArray(body.roles) ? body.roles.filter(r => ['admin','lead','sales','coach'].includes(r)) : [];
  if(body.order !== undefined){ // move: -1 up, +1 down
    const i = guides.indexOf(g), j = i + (+body.order < 0 ? -1 : 1);
    if(j >= 0 && j < guides.length){ guides.splice(i, 1); guides.splice(j, 0, g); }
  }
  setMeta('guides', JSON.stringify(guides));
  log(user.email, 'guide.edit', { id: g.id, ...body });
  send(res, 200, { ok: true });
});
route('DELETE', /^\/api\/guides\/([\w-]+)$/, ['admin'], (req, res, m, body, user) => {
  const guides = allGuides(); const g = guides.find(x => x.id === m[1]); if(!g) return err(res, 404, 'not found');
  setMeta('guides', JSON.stringify(guides.filter(x => x.id !== g.id)));
  log(user.email, 'guide.delete', { id: g.id, title: g.title });
  send(res, 200, { ok: true });
});
route('POST', /^\/api\/teams$/, ['admin'], (req, res, m, body, user) => {
  const t = String(body.name || '').trim();
  if(!t) return err(res, 400, 'team name required');
  if(teamRow(t)) return err(res, 400, 'a team with that name already exists');
  db.prepare('INSERT INTO teams(name, active) VALUES(?,1)').run(t);
  mirrorTeamsMeta();
  log(user.email, 'team.add', t);
  if(body.lead_coach_id){
    try{ setTeamLead(t, String(body.lead_coach_id), user.email); }
    catch(e){ return send(res, 200, { ok: true, warning: 'Team created, but lead not set: ' + e.message }); }
  }
  send(res, 200, { ok: true });
});
/* Who leads a team — the ONE write path (see setTeamLead in db.js). Pass coach_id null
   to clear. Everything derived (is_lead flag, login role, the lead's own team) follows. */
route('PUT', /^\/api\/teams\/([^/]+)\/lead$/, ['admin'], (req, res, m, body, user) => {
  const t = decodeURIComponent(m[1]);
  if(!teamRow(t)) return err(res, 404, 'no such team');
  const coachId = body && body.coach_id ? String(body.coach_id) : null;
  try{ setTeamLead(t, coachId, user.email); }
  catch(e){ return err(res, 400, e.message); }
  send(res, 200, { ok: true, team: teamRow(t) });
});
/* Rename a team everywhere at once. Team names are plain strings on coaches,
   visits, and users (there's no team id), so a rename has to cascade through all
   three plus the meta list in one transaction — a partial rename would strand
   coaches on a team that no longer exists in the list. */
route('PATCH', /^\/api\/teams\/rename$/, ['admin'], (req, res, m, body, user) => {
  const from = String(body.from || '').trim();
  const to = String(body.to || '').trim();
  if(!teamRow(from)) return err(res, 404, 'no such team');
  if(!to) return err(res, 400, 'new name required');
  if(teamRow(to)) return err(res, 400, `"${to}" already exists — to merge two teams, move the coaches over and delete the empty one instead`);
  db.exec('BEGIN');
  try{
    db.prepare('UPDATE teams SET name=? WHERE name=?').run(to, from);
    const nCoaches = db.prepare('UPDATE coaches SET team=? WHERE team=?').run(to, from).changes;
    const nVisits = db.prepare('UPDATE visits SET team=? WHERE team=?').run(to, from).changes;
    const nUsers = db.prepare('UPDATE users SET team=? WHERE team=?').run(to, from).changes;
    db.prepare('UPDATE client_month_snapshots SET team=? WHERE team=?').run(to, from);
    mirrorTeamsMeta();
    db.exec('COMMIT');
    log(user.email, 'team.rename', { from, to, nCoaches, nVisits, nUsers });
    send(res, 200, { ok: true, nCoaches, nVisits, nUsers });
  }catch(e){ db.exec('ROLLBACK'); err(res, 500, 'Rename failed: ' + e.message); }
});
/* Delete only ever allowed on an empty team — no coaches (active or former), no
   users, no open visits. History on completed visits keeps the old team string,
   which is correct: that's what the team was called when the work happened. */
route('DELETE', /^\/api\/teams\/([^/]+)$/, ['admin'], (req, res, m, body, user) => {
  const t = decodeURIComponent(m[1]);
  if(!teamRow(t)) return err(res, 404, 'no such team');
  const blockers = [];
  const nCoaches = db.prepare('SELECT COUNT(*) c FROM coaches WHERE team=? AND active=1').get(t).c;
  const nUsers = db.prepare('SELECT COUNT(*) c FROM users WHERE team=? AND active=1').get(t).c;
  const nOpen = db.prepare('SELECT COUNT(*) c FROM visits WHERE team=? AND completed=0').get(t).c;
  if(nCoaches) blockers.push(`${nCoaches} active coach(es)`);
  if(nUsers) blockers.push(`${nUsers} active user(s)`);
  if(nOpen) blockers.push(`${nOpen} open visit(s)`);
  if(blockers.length) return err(res, 409, `Can't delete "${t}" — it still has ${blockers.join(', ')}. Move or deactivate them first.`);
  // Row goes, name string stays on completed visits — that is what the team was called
  // when the work happened (Cliff's team, 2026).
  if(teamRow(t).lead_coach_id) setTeamLead(t, null, user.email);
  db.prepare('DELETE FROM teams WHERE name=?').run(t);
  mirrorTeamsMeta();
  log(user.email, 'team.delete', t);
  send(res, 200, { ok: true });
});

/* ----- users (admin) ----- */
route('POST', /^\/api\/users$/, ['admin'], (req, res, m, body, user) => {
  const { email, name, role, team, coach_id, password } = body;
  if(!email || !name || !role) return err(res, 400, 'email, name, role required');
  if(role === 'lead' && !teamLedBy(coach_id)) return err(res, 400, 'A lead login must be linked to the coach who leads a team — set the team lead in Admin → Teams first');
  if(!/^\S+@\S+\.\S+$/.test(String(email))) return err(res, 400, 'bad email');
  // Password is optional: leave it blank to create a Google-sign-in-only account.
  // The stored sentinel can never match checkPw's salt:hash format, so password
  // login is structurally impossible for these accounts until an admin sets one.
  const pw = password ? hashPw(String(password)) : 'sso-only';
  try{
    db.prepare('INSERT INTO users(email,name,pw,role,team,coach_id) VALUES(?,?,?,?,?,?)')
      .run(email.toLowerCase().trim(), name.trim(), pw, role, team || null, coach_id || null);
  }catch(e){ return err(res, 400, 'email already exists'); }
  log(user.email, 'user.add', { email, role, team, ssoOnly: !password });
  send(res, 200, { ok: true, ssoOnly: !password });
});
route('PATCH', /^\/api\/users\/(\d+)$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const target = +m[1];
  if(user.role !== 'admin' && user.id !== target) return err(res, 403, 'forbidden');
  if(body.password){
    db.prepare('UPDATE users SET pw=? WHERE id=?').run(hashPw(String(body.password)), target);
    log(user.email, 'user.password', { id: target });
  }
  if(user.role === 'admin'){
    if(body.email !== undefined){
      const newEmail = String(body.email).toLowerCase().trim();
      if(!/^\S+@\S+\.\S+$/.test(newEmail)) return err(res, 400, 'bad email');
      try{ db.prepare('UPDATE users SET email=? WHERE id=?').run(newEmail, target); }
      catch(e){ return err(res, 400, 'that email is already in use'); }
    }
    if(body.role === 'lead'){
      const cid = body.coach_id !== undefined ? body.coach_id : (db.prepare('SELECT coach_id FROM users WHERE id=?').get(target) || {}).coach_id;
      if(!teamLedBy(cid)) return err(res, 400, 'A lead login must be linked to the coach who leads a team — set the team lead in Admin → Teams first');
    }
    for(const k of ['name','role','team','coach_id']) if(body[k] !== undefined)
      db.prepare(`UPDATE users SET ${k}=? WHERE id=?`).run(body[k], target);
    if(body.active !== undefined) db.prepare('UPDATE users SET active=? WHERE id=?').run(body.active ? 1 : 0, target);
    // Linked to a coach? The coach record owns the team — adopt it, so linking an
    // account (or editing its team by hand) can't reintroduce the drift.
    const linked = db.prepare('SELECT coach_id FROM users WHERE id=?').get(target);
    if(linked && linked.coach_id){
      const lc = db.prepare('SELECT team FROM coaches WHERE id=?').get(linked.coach_id);
      if(lc && lc.team) db.prepare('UPDATE users SET team=? WHERE id=?').run(lc.team, target);
    }
    log(user.email, 'user.edit', { id: target, ...body, password: undefined });
  }
  send(res, 200, { ok: true });
});

/* ----- pending clients (Keap subscriptions awaiting team assignment) ----- */
/* Fuzzy-match a new Keap subscription against active prospect holds: if sales
   soft-penciled "Acme Motors — Launch" and Keap now fires a subscription for
   "Acme Motors of Dallas", the Unassigned Clients row should say so, and offer
   to convert the hold instead of making someone connect the dots by memory.
   Token-overlap on normalized names: every meaningful word of the shorter name
   appearing in the longer one counts as a match. */
/* ---------- program change / successor contracts (Mike, 2026-09-15) ----------
 * A cadence change is never an edit to a contract: CCI cancels the Keap subscription and
 * uploads a new one the same day, so the app sees a cancelled contract and then a brand
 * new subscription in Unassigned Clients. Left alone that reads as a churn followed by a
 * stranger. This matches the incoming subscription back to the dealership it belongs to
 * so it can be assigned as a SUCCESSOR: the old contract keeps its history, the new one
 * records what it took over from, and the coach keeps the weeks they had already booked. */
function matchProgramChangeForPending(pc){
  let cl = null;
  if(pc.keap_company_id) cl = db.prepare('SELECT * FROM clients WHERE keap_id=? AND deleted_at IS NULL').get(String(pc.keap_company_id));
  if(!cl){
    const key = normName(pc.company_name || '');
    if(key) cl = db.prepare('SELECT * FROM clients WHERE norm=? AND deleted_at IS NULL').get(key);
  }
  if(!cl) return null;
  // Only a dealership with nothing live right now — if they still have an active
  // contract this is an additional subscription, not a replacement.
  const active = db.prepare("SELECT COUNT(*) c FROM contracts WHERE client_id=? AND status='active'").get(cl.id).c;
  if(active) return null;
  const prev = db.prepare(`SELECT * FROM contracts WHERE client_id=? AND status='cancelled'
    ORDER BY COALESCE(start_date,'') DESC, id DESC LIMIT 1`).get(cl.id);
  if(!prev) return null;
  const open = db.prepare('SELECT id, cycle, due, cal_week, cal_coach FROM visits WHERE contract_id=? AND completed=0 ORDER BY COALESCE(cal_week, due), id').all(prev.id);
  // Carry the dealership's current coach + team so the assign form can default to the
  // people already serving them — a program change rarely changes who visits.
  const teamRow = db.prepare("SELECT team FROM visits WHERE contract_id=? AND team IS NOT NULL AND team<>'' ORDER BY id DESC LIMIT 1").get(prev.id);
  const coachRow = cl.assigned_coach_id ? db.prepare('SELECT id, name, team FROM coaches WHERE id=?').get(cl.assigned_coach_id) : null;
  return {
    clientId: cl.id, clientName: cl.name, archived: !!cl.archived_at,
    assignedCoachId: coachRow ? coachRow.id : null, assignedCoachName: coachRow ? coachRow.name : null,
    team: (teamRow && teamRow.team) || (coachRow && coachRow.team) || null,
    contractId: prev.id, program: prev.program, visits: prev.visits, startDate: prev.start_date,
    keapSubscriptionId: prev.keap_subscription_id || null, price: prev.price,
    completedVisits: db.prepare('SELECT COUNT(*) c FROM visits WHERE contract_id=? AND completed=1').get(prev.id).c,
    placed: open.filter(v => v.cal_week).map(v => ({ id: v.id, cycle: v.cycle, cal_week: v.cal_week, cal_coach: v.cal_coach })),
    unplaced: open.filter(v => !v.cal_week).length,
  };
}
/* Hand the old contract's open work over to its replacement. Completed visits are never
 * touched — they stay on the old contract, which is the whole point of keeping it.
 * Placed visits hand their week to the new cycle's visits in order, so a coach who has
 * already booked Nov 9 keeps Nov 9; it is simply "1 of 4 Quarterly" now instead of
 * "8 of 12 Monthly". Anything left over (a downgrade has fewer slots than it had booked)
 * is removed and reported. */
function migrateToSuccessorContract(oldContractId, newContractId, actorEmail){
  const open = db.prepare('SELECT * FROM visits WHERE contract_id=? AND completed=0 ORDER BY COALESCE(cal_week, due), id').all(oldContractId);
  const placed = open.filter(v => v.cal_week);
  const fresh = db.prepare('SELECT * FROM visits WHERE contract_id=? AND completed=0 ORDER BY due, id').all(newContractId);
  const carried = [];
  const take = db.prepare('UPDATE visits SET cal_week=?, cal_coach=?, team=COALESCE(?, team) WHERE id=?');
  for(let i = 0; i < Math.min(placed.length, fresh.length); i++){
    take.run(placed[i].cal_week, placed[i].cal_coach, placed[i].team || null, fresh[i].id);
    carried.push({ week: placed[i].cal_week, from: placed[i].cycle, to: fresh[i].cycle });
  }
  const droppedPlaced = Math.max(0, placed.length - fresh.length);
  const del = db.prepare('DELETE FROM visits WHERE id=?');
  for(const v of open) del.run(v.id);
  log(actorEmail || 'system', 'contract.succession', { oldContractId, newContractId, carried: carried.length, droppedPlaced, removedUnplaced: open.length - placed.length });
  return { carried, droppedPlaced, removedUnplaced: open.length - placed.length };
}
function matchHoldForName(name){
  const target = normName(name);
  if(!target) return null;
  const targetTokens = new Set(target.split(' ').filter(t => t.length > 1));
  const holds = db.prepare("SELECT * FROM prospect_holds WHERE status='active'").all();
  let best = null;
  for(const h of holds){
    // Strip decoration like "— Launch" that sales adds to labels
    const hn = normName(h.name.replace(/\b(launch|hold|prospect)\b/gi, ''));
    if(!hn) continue;
    const holdTokens = hn.split(' ').filter(t => t.length > 1);
    if(!holdTokens.length || !targetTokens.size) continue;
    const smaller = holdTokens.length <= targetTokens.size ? holdTokens : [...targetTokens];
    const larger = new Set(holdTokens.length <= targetTokens.size ? [...targetTokens] : holdTokens);
    const hits = smaller.filter(t => larger.has(t)).length;
    const score = hits / smaller.length;
    if(score >= 0.6 && (!best || score > best.score)) best = { score, hold: h };
  }
  if(!best) return null;
  const c = getCoach(best.hold.coach_id);
  return { id: best.hold.id, name: best.hold.name, program: best.hold.program, weeks: holdWeeks(best.hold),
    coachId: best.hold.coach_id, coachName: c ? c.name : best.hold.coach_id, team: c ? c.team : null };
}
/* ---------- Wind-up (Mike, 2026-12-01) ----------
 * The mirror of wind-down. A client has signed and starts within ~60 days, but the app only
 * learns about a client when Keap's nightly sweep sees an active subscription. A wind-up
 * creates the client now with an 'upcoming' contract and its visit cycle, assigned to a
 * team / coach, so the visits can be planned on the calendar ahead of time. Nothing else
 * counts it yet: revenue, coaching calls owed, month-end and health all look for 'active'.
 * When Keap's subscription arrives it shows in Unassigned Clients as "Matches wind-up", and
 * one click confirms it ONTO the upcoming contract — same contract, same visits and booked
 * weeks — which becomes active with Keap's price and start date. */
/* Keap-linked wind-ups whose start date has arrived become active (revenue, calls and
   health begin). Hand-made wind-ups with no Keap link wait to be attached instead. */
function activateStartedWindups(actor){
  const today = new Date().toISOString().slice(0,10);
  const due = db.prepare("SELECT c.id, c.client_id, c.start_date, cl.name FROM contracts c JOIN clients cl ON cl.id=c.client_id WHERE c.status='upcoming' AND COALESCE(c.keap_subscription_id,'')<>'' AND substr(c.start_date,1,10) <= ?").all(today);
  for(const c of due){
    db.prepare("UPDATE contracts SET status='active', confirmed_at=COALESCE(confirmed_at, ?) WHERE id=?").run(new Date().toISOString(), c.id);
    log(actor || 'system', 'windup.started', { contractId: c.id, client: c.name, start: c.start_date });
  }
  return { started: due.map(c => c.name) };
}
function windupRows(){
  return db.prepare(`SELECT c.id AS contract_id, c.client_id, cl.name AS client, cl.keap_id, cl.company_id, cl.assigned_coach_id, co.name AS coach, co.team AS coach_team,
      c.program, c.visits, c.start_date, c.windup_by, c.windup_at, c.stores, c.keap_subscription_id, c.price, c.source,
      (SELECT COUNT(*) FROM visits v WHERE v.contract_id=c.id) AS visit_count,
      (SELECT COUNT(*) FROM visits v WHERE v.contract_id=c.id AND v.cal_week IS NOT NULL) AS placed,
      (SELECT MIN(v.due) FROM visits v WHERE v.contract_id=c.id) AS first_due,
      (SELECT v.team FROM visits v WHERE v.contract_id=c.id LIMIT 1) AS team
    FROM contracts c JOIN clients cl ON cl.id=c.client_id LEFT JOIN coaches co ON co.id=cl.assigned_coach_id
    WHERE c.status='upcoming' AND c.archived_at IS NULL AND cl.deleted_at IS NULL ORDER BY c.start_date, cl.name`).all();
}
function matchWindupForPending(pc){
  const rows = windupRows().filter(w => !w.keap_subscription_id); if(!rows.length) return null;
  let hit = null;
  if(pc.keap_company_id) hit = rows.find(w => String(w.keap_id || '') === String(pc.keap_company_id) || String(w.company_id || '') === String(pc.keap_company_id));
  const name = pc.company_name || pc.contact_name || '';
  if(!hit && name){
    const key = normName(name);
    hit = rows.find(w => normName(w.client) === key) || null;
    if(!hit){
      // Same token-overlap rule as the soft-pencil hold matcher.
      const toks = new Set(key.split(' ').filter(t => t.length > 1));
      let best = null;
      for(const w of rows){
        const wt = normName(w.client).split(' ').filter(t => t.length > 1);
        if(!wt.length || !toks.size) continue;
        const small = wt.length <= toks.size ? wt : [...toks], large = new Set(wt.length <= toks.size ? [...toks] : wt);
        const score = small.filter(t => large.has(t)).length / small.length;
        if(score >= 0.6 && (!best || score > best.score)) best = { score, w };
      }
      hit = best ? best.w : null;
    }
  }
  if(!hit) return null;
  return { contractId: hit.contract_id, clientId: hit.client_id, clientName: hit.client, program: hit.program, visits: hit.visit_count, placed: hit.placed,
    start: hit.start_date, coach: hit.coach, team: hit.team || hit.coach_team };
}
route('GET', /^\/api\/windups$/, ['admin','lead','sales','coach'], (req, res) => {
  const today = new Date().toISOString().slice(0,10);
  const pending = db.prepare("SELECT * FROM pending_clients WHERE status='pending'").all();
  const rows = windupRows().map(w => {
    const pm = pending.find(pc => { const m = matchWindupForPending(pc); return m && m.contractId === w.contract_id; });
    return { ...w, team: w.team || w.coach_team, overdue: !!(w.start_date && w.start_date < today), days_to_start: w.start_date ? Math.round((new Date(w.start_date) - new Date(today)) / 864e5) : null,
      keap_waiting: pm ? { id: pm.id, company: pm.company_name, start: pm.start_date, amount: pm.billing_amount } : null };
  });
  send(res, 200, rows);
});
route('POST', /^\/api\/windups$/, ['admin','lead'], (req, res, m, body, user) => {
  const client = String(body.client || '').trim();
  const program = String(body.program || '');
  const n = program === 'Coaching Only' ? 0 : +body.n;
  const start = body.start, first = body.first || null, team = body.team, coachId = body.coachId || null;
  if(!client) return err(res, 400, 'Client name required');
  if(!(program in CYCLE_LEN)) return err(res, 400, 'Pick a program');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(start || '')) return err(res, 400, 'Planned start date required');
  if(program !== 'Coaching Only' && (!(n > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(first || ''))) return err(res, 400, 'Number of visits and first visit due date required');
  if(!team) return err(res, 400, 'Team required');
  if(!canEditTeam(user, team)) return err(res, 403, 'You can only set up wind-ups for your own team');
  if(coachId){ const c = getCoach(coachId); if(!c || !c.active) return err(res, 400, 'unknown coach'); if(c.team !== team) return err(res, 400, `${c.name} isn't on Team ${team}`); }
  // Never stack a second wind-up, or a wind-up on top of a live client.
  const existing = db.prepare('SELECT * FROM clients WHERE norm=? AND deleted_at IS NULL').get(normName(client));
  if(existing){
    if(db.prepare("SELECT 1 FROM contracts WHERE client_id=? AND status='upcoming' AND archived_at IS NULL").get(existing.id)) return err(res, 409, `${existing.name} already has a wind-up`);
    if(db.prepare("SELECT 1 FROM contracts WHERE client_id=? AND status='active' AND archived_at IS NULL").get(existing.id)) return err(res, 409, `${existing.name} already has an active contract — use Change Program or a new contract instead`);
  }
  const isNew = !existing;
  const { clientId, contractId, ids } = createContractAndVisits({
    clientName: client, program, n, first: first || start, startDate: start, team, source: 'windup', status: 'upcoming',
    keapCompanyId: body.keap_company_id || '', company_id: body.keap_company_id || null, stores: body.stores, actorEmail: user.email });
  const now = new Date().toISOString();
  db.prepare('UPDATE contracts SET windup_by=?, windup_at=? WHERE id=?').run(user.email, now, contractId);
  // A brand-new client's billing start is the planned start until Keap says otherwise.
  if(isNew) db.prepare("UPDATE clients SET billing_start=? WHERE id=?").run(start, clientId);
  db.prepare("UPDATE clients SET status='active' WHERE id=?").run(clientId);
  if(coachId) db.prepare('UPDATE clients SET assigned_coach_id=? WHERE id=?').run(coachId, clientId);
  log(user.email, 'windup.create', { client, clientId, contractId, program, n, start, first, team, coachId });
  send(res, 200, { ok: true, clientId, contractId, visits: ids.length });
});
route('PATCH', /^\/api\/windups\/(\d+)$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = db.prepare("SELECT * FROM contracts WHERE id=? AND status='upcoming'").get(+m[1]);
  if(!c) return err(res, 404, 'Not a wind-up (it may already be confirmed or cancelled)');
  const team = (db.prepare('SELECT team FROM visits WHERE contract_id=? LIMIT 1').get(c.id) || {}).team;
  if(team && !canEditTeam(user, team)) return err(res, 403, 'Not your team');
  if(body.start !== undefined && c.keap_subscription_id && body.start !== c.start_date) return err(res, 400, 'The start date comes from Keap — change it there');
  if(body.start !== undefined && !c.keap_subscription_id){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(body.start || '')) return err(res, 400, 'bad date');
    db.prepare('UPDATE contracts SET start_date=? WHERE id=?').run(body.start, c.id);
  }
  if(body.coachId !== undefined){
    const coachId = body.coachId || null;
    if(coachId){ const co = getCoach(coachId); if(!co || !co.active) return err(res, 400, 'unknown coach'); if(!canEditTeam(user, co.team)) return err(res, 403, 'Coach is not on your team'); }
    db.prepare('UPDATE clients SET assigned_coach_id=? WHERE id=?').run(coachId, c.client_id);
  }
  log(user.email, 'windup.edit', { contractId: c.id, start: body.start, coachId: body.coachId });
  send(res, 200, { ok: true });
});
/* Deal fell through: remove the planned visits (and any weeks they held) and cancel the
   upcoming contract. A client that only ever existed for this wind-up is archived too. */
route('POST', /^\/api\/windups\/(\d+)\/cancel$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = db.prepare("SELECT * FROM contracts WHERE id=? AND status='upcoming'").get(+m[1]);
  if(!c) return err(res, 404, 'Not a wind-up (it may already be confirmed or cancelled)');
  if(c.keap_subscription_id) return err(res, 400, "This client comes from Keap — cancel the subscription in Keap and the nightly sync removes it here");
  const team = (db.prepare('SELECT team FROM visits WHERE contract_id=? LIMIT 1').get(c.id) || {}).team;
  if(team && !canEditTeam(user, team)) return err(res, 403, 'Not your team');
  const now = new Date().toISOString();
  const removed = db.prepare('DELETE FROM visits WHERE contract_id=? AND completed=0').run(c.id).changes;
  db.prepare("UPDATE contracts SET status='cancelled', cancelled_at=?, cancel_source='windup-cancelled' WHERE id=?").run(now, c.id);
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(c.client_id);
  let archived = false;
  const others = db.prepare("SELECT COUNT(*) n FROM contracts WHERE client_id=? AND id<>? AND status IN ('active','upcoming')").get(c.client_id, c.id).n;
  if(cl && !others && !cl.archived_at){ archiveClient(cl, 'Wind-up cancelled — the client never started', user.email); archived = true; }
  log(user.email, 'windup.cancel', { contractId: c.id, client: cl && cl.name, visitsRemoved: removed, archived, reason: String(body.reason || '').slice(0, 200) });
  send(res, 200, { ok: true, visitsRemoved: removed, archived });
});
/* Keap's subscription arrived: confirm it onto the wind-up's contract. */
route('POST', /^\/api\/pending-clients\/(\d+)\/confirm-windup$/, ['admin','lead'], (req, res, m, body, user) => {
  const pc = db.prepare('SELECT * FROM pending_clients WHERE id=?').get(+m[1]);
  if(!pc) return err(res, 404, 'not found');
  if(pc.status !== 'pending') return err(res, 400, 'already handled');
  const c = db.prepare("SELECT * FROM contracts WHERE id=? AND status='upcoming'").get(+body.contractId);
  if(!c) return err(res, 404, 'That wind-up is no longer waiting (confirmed or cancelled already)');
  const team = (db.prepare('SELECT team FROM visits WHERE contract_id=? LIMIT 1').get(c.id) || {}).team;
  if(team && !canEditTeam(user, team)) return err(res, 403, 'Not your team');
  const now = new Date().toISOString();
  const start = /^\d{4}-\d{2}-\d{2}$/.test(pc.start_date || '') ? pc.start_date : c.start_date;
  db.exec('BEGIN');
  try{
    db.prepare("UPDATE contracts SET status='active', source='keap', keap_subscription_id=?, price=?, start_date=?, confirmed_at=? WHERE id=?")
      .run(pc.keap_subscription_id, pc.billing_amount ?? null, start, now, c.id);
    const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(c.client_id);
    if(pc.keap_company_id){
      if(!cl.keap_id) db.prepare('UPDATE clients SET keap_id=? WHERE id=?').run(String(pc.keap_company_id), cl.id);
      if(!cl.company_id) db.prepare('UPDATE clients SET company_id=? WHERE id=?').run(String(pc.keap_company_id), cl.id);
    }
    // Billing start follows Keap's real start (it was only the planned date until now).
    db.prepare('UPDATE clients SET billing_start=? WHERE id=? AND (billing_start IS NULL OR billing_start=? OR billing_start>?)').run(start, cl.id, c.start_date, start);
    db.prepare("UPDATE pending_clients SET status='assigned', resolved_client_id=?, resolved_contract_id=? WHERE id=?").run(cl.id, c.id, pc.id);
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, String(e && e.message || e)); }
  log(user.email, 'windup.confirm', { pendingId: pc.id, contractId: c.id, clientId: c.client_id, keapSubscriptionId: pc.keap_subscription_id, plannedStart: c.start_date, keapStart: start, price: pc.billing_amount });
  send(res, 200, { ok: true, clientId: c.client_id, contractId: c.id, start, plannedStart: c.start_date });
});
route('GET', /^\/api\/pending-clients$/, ['admin','lead'], (req, res, m, body, user) => {
  const includeIgnored = new URL(req.url, 'http://x').searchParams.get('includeIgnored') === '1';
  const rows = db.prepare(includeIgnored
    ? "SELECT * FROM pending_clients WHERE status IN ('pending','ignored') ORDER BY status='pending' DESC, created DESC"
    : "SELECT * FROM pending_clients WHERE status='pending' ORDER BY created DESC").all();
  send(res, 200, rows.map(r => ({ ...r,
    windup_match: matchWindupForPending(r),
    hold_match: matchHoldForName(r.company_name || r.contact_name || ''),
    program_change_match: matchProgramChangeForPending(r) })));
});
/* Diagnostic for "(unknown)" rows — re-fetches this pending item's subscription and
 * contact straight from Keap right now and returns the raw JSON, so a field-name
 * mismatch (Keap nesting company info somewhere other than where the app expects)
 * can be seen and fixed precisely instead of guessed at again. */
/* Diagnostic for "everything is 404ing" — hits a handful of known-shape Keap
 * endpoints directly with the configured token so we can see, side by side,
 * which paths this account's Keap API actually answers to right now, rather
 * than guessing whether it's the token, the base URL, or the resource path. */
route('GET', /^\/api\/admin\/keap-diag$/, ['admin'], async (req, res) => {
  if(!KEAP_TOKEN) return err(res, 400, 'KEAP_TOKEN is not configured on this server.');
  // Summarize rather than return raw bodies — a "list" response can be megabytes if an
  // unrecognized query param gets silently ignored and Keap falls back to its full
  // default page, which is itself useful signal but must never be dumped whole.
  const summarize = j => {
    if(j == null) return null;
    if(Array.isArray(j)) return { _shape: 'array', length: j.length, sample: j[0] };
    if(typeof j === 'object'){
      const out = {};
      for(const k of Object.keys(j)){
        const v = j[k];
        if(Array.isArray(v)) out[k] = { _shape: 'array', length: v.length, sample: v[0] };
        else out[k] = v;
      }
      return out;
    }
    return j;
  };
  const checks = [
    ['account profile (sanity check token+base)', '/v1/account/profile'],
    ['contacts list', '/v1/contacts?limit=1'],
    ['subscriptions list (no id)', '/v1/subscriptions?limit=1'],
    ['subscriptions list (page params as used by Backfill)', '/v1/subscriptions?limit=1&offset=0'],
  ];
  const out = { keapBase: KEAP_BASE, results: [] };
  for(const [label, path] of checks){
    const r = await keapGet(path);
    out.results.push({ label, path, ok: r.ok, status: r.status, json: summarize(r.json) });
  }
  // The critical test: does GET-by-ID work at all for a subscription we can PROVE
  // exists (the first row returned by the list call above)? If the list works but
  // this 404s, the "get one subscription by id" endpoint itself is the broken path —
  // not any particular ID being stale/deleted.
  const listResult = out.results.find(r => r.label.startsWith('subscriptions list (no id)'));
  const knownId = listResult && listResult.json && listResult.json.subscriptions && listResult.json.subscriptions.sample && listResult.json.subscriptions.sample.id;
  if(knownId != null){
    // Keap's own "next"/"previous" pagination links above are shaped
    // ".../v1/subscriptions/?limit=1&offset=1" — note the trailing slash before the
    // query string. Try a handful of URL-shape variants for the single-item fetch in
    // case the item route needs something the collection route tolerates either way.
    const variants = [
      `/v1/subscriptions/${knownId}`,
      `/v1/subscriptions/${knownId}/`,
      `/v1/subscriptions?id=${knownId}`,
      `/v1/subscriptions/?id=${knownId}`,
    ];
    for(const path of variants){
      const r = await keapGet(path);
      out.results.push({ label: `single subscription fetch, KNOWN-GOOD id ${knownId}`, path, ok: r.ok, status: r.status, json: summarize(r.json) });
    }
  }
  // Product lookup is the other single-item-by-id call the coaching-subscription
  // filter depends on (keapGetProductName) — check it the same way: list to prove a
  // real id exists, then try fetching that exact id.
  const productsList = await keapGet('/v1/products?limit=1');
  out.results.push({ label: 'products list', path: '/v1/products?limit=1', ok: productsList.ok, status: productsList.status, json: summarize(productsList.json) });
  const knownProductId = productsList.ok && productsList.json && (productsList.json.products || productsList.json.result_set) && (productsList.json.products || productsList.json.result_set)[0] && (productsList.json.products || productsList.json.result_set)[0].id;
  if(knownProductId != null){
    const r = await keapGet(`/v1/products/${knownProductId}`);
    out.results.push({ label: `single product fetch, KNOWN-GOOD id ${knownProductId}`, path: `/v1/products/${knownProductId}`, ok: r.ok, status: r.status, json: summarize(r.json) });
  }
  // And contact-by-id, since keap-raw / queueSubscriptionAsPending both fetch a
  // specific contact by id too — worth confirming that one's genuinely fine (it
  // returned a real "Unable to find this Contact" message earlier, unlike
  // subscriptions' blank SPA-fallback 404, which is a good sign it's a real route).
  const contactsList = out.results.find(r => r.label === 'contacts list');
  const knownContactId = contactsList && contactsList.json && contactsList.json.contacts && contactsList.json.contacts.sample && contactsList.json.contacts.sample.id;
  if(knownContactId != null){
    const r = await keapGet(`/v1/contacts/${knownContactId}?optional_properties=company`);
    out.results.push({ label: `single contact fetch, KNOWN-GOOD id ${knownContactId}`, path: `/v1/contacts/${knownContactId}`, ok: r.ok, status: r.status, json: summarize(r.json) });
  }
  // End-to-end check against the exact real case in question: resolve subscription
  // 7202 (Steven Kia) through the list-based lookup, resolve its product name the
  // same way, and show exactly what program the resync flow would now suggest.
  const testSubId = new URL(req.url, 'http://x').searchParams.get('testSubId');
  if(testSubId){
    const sub = await keapFindSubscriptionById(testSubId, { force: true });
    if(sub.ok){
      const suggestion = await suggestProgramForSubscription(sub.json);
      out.testSubscription = { subId: testSubId, billing_cycle: sub.json.billing_cycle, billing_frequency: sub.json.billing_frequency, product_id: sub.json.product_id, productName: await keapGetProductName(sub.json), suggestion };
    } else {
      out.testSubscription = { subId: testSubId, error: sub.error || sub.status };
    }
  }
  // Investigating "first pay date" for the 90-day due-date rule: does Keap expose
  // actual order/payment history via list endpoints (already proven reliable for
  // subscriptions/products/contacts), and if so what do the date fields look like?
  // Nothing downstream depends on this yet — this is purely to observe real shapes
  // against a known contact before writing any code that assumes a field name.
  const ordersList = await keapGet('/v1/orders?limit=1');
  out.results.push({ label: 'orders list (no filter)', path: '/v1/orders?limit=1', ok: ordersList.ok, status: ordersList.status, json: summarize(ordersList.json) });
  const txList = await keapGet('/v1/transactions?limit=1');
  out.results.push({ label: 'transactions list (no filter)', path: '/v1/transactions?limit=1', ok: txList.ok, status: txList.status, json: summarize(txList.json) });
  const testContactId = new URL(req.url, 'http://x').searchParams.get('testContactId');
  if(testContactId){
    const ordersForContact = await keapGet(`/v1/orders?contact_id=${encodeURIComponent(testContactId)}&limit=50`);
    out.testContactOrders = { contactId: testContactId, path: `/v1/orders?contact_id=${testContactId}&limit=50`, ok: ordersForContact.ok, status: ordersForContact.status, json: summarize(ordersForContact.json) };
    const txForContact = await keapGet(`/v1/transactions?contact_id=${encodeURIComponent(testContactId)}&limit=50`);
    out.testContactTransactions = { contactId: testContactId, path: `/v1/transactions?contact_id=${testContactId}&limit=50`, ok: txForContact.ok, status: txForContact.status, json: summarize(txForContact.json) };
  }
  send(res, 200, out);
});
/* Company billing lookup — everything Keap knows about one company's money, keyed by
 * company id (clients.keap_id). Built for the Tinney case: a cancelled dealership that
 * was never Keap-linked, where before we can decide what "coverage end / last-bill
 * date" should be we need to SEE the real subscription and its actual date fields —
 * and, because a cancelled subscription can drop out of the /v1/subscriptions list
 * entirely, also its orders/transactions (where the real last charge date lives).
 * Read-only; never writes. Returns raw Keap objects so exact field names are visible.
 * Query: ?keapId=<company id> and/or ?contactId=<contact id> (at least one). */
route('GET', /^\/api\/admin\/keap\/company-billing$/, ['admin'], async (req, res) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const keapId = String(q.get('keapId') || '').trim();
  const contactIdParam = String(q.get('contactId') || '').trim();
  if(!keapId && !contactIdParam) return err(res, 400, 'keapId (company id) or contactId required');
  if(!KEAP_TOKEN) return err(res, 400, 'KEAP_TOKEN is not configured on this server.');
  const out = { keapId: keapId || null, contactId: contactIdParam || null, subscriptions: {}, contacts: {}, orders: {}, transactions: {} };

  // 1) Subscriptions: the list endpoint is the only one that works for this account
  //    (see keapFindSubscriptionById note). Filter by company id on the sub, or by contact.
  const listing = await keapListAllSubscriptions();
  if(!listing.ok){ out.subscriptions.error = listing.error; }
  else{
    out.subscriptions.totalListed = listing.subs.length;
    out.subscriptions.sampleKeys = listing.subs[0] ? Object.keys(listing.subs[0]) : [];
    const matches = listing.subs.filter(s =>
      (keapId && String(s.contact_id_company) === keapId) ||
      (contactIdParam && String(s.contact_id) === contactIdParam));
    out.subscriptions.matchCount = matches.length;
    out.subscriptions.matches = matches; // full raw objects — inspect for end/next-bill/paid-thru dates
  }

  // 2) Resolve this company's contacts (a cancelled sub may be gone from the list above,
  //    so we still want a contact id to reach orders/transactions).
  let contactIds = contactIdParam ? [contactIdParam] : [];
  if(keapId){
    const c = await keapGet(`/v1/contacts?company_id=${encodeURIComponent(keapId)}&limit=50`);
    const list = (c.json && (c.json.contacts || c.json.results)) || [];
    out.contacts = { ok: c.ok, status: c.status, ids: list.map(x => x.id) };
    if(!contactIds.length) contactIds = list.map(x => String(x.id));
  }

  // 3) Orders + transactions per contact — where a real charge/last-bill date lives.
  out.orders.byContact = {}; out.transactions.byContact = {};
  for(const cid of contactIds.slice(0, 5)){
    const o = await keapGet(`/v1/orders?contact_id=${encodeURIComponent(cid)}&limit=50`);
    out.orders.byContact[cid] = { ok: o.ok, status: o.status, data: (o.json && (o.json.orders || o.json.results)) || o.json };
    const t = await keapGet(`/v1/transactions?contact_id=${encodeURIComponent(cid)}&limit=50`);
    out.transactions.byContact[cid] = { ok: t.ok, status: t.status, data: (t.json && (t.json.transactions || t.json.results)) || t.json };
  }
  send(res, 200, out);
});
route('GET', /^\/api\/admin\/pending-clients\/(\d+)\/keap-raw$/, ['admin'], async (req, res, m) => {
  const pc = db.prepare('SELECT * FROM pending_clients WHERE id=?').get(+m[1]);
  if(!pc) return err(res, 404, 'not found');
  if(!KEAP_TOKEN) return err(res, 400, 'KEAP_TOKEN is not configured on this server.');
  const out = { pendingClient: pc };
  if(pc.keap_subscription_id){
    const sub = await keapFindSubscriptionById(pc.keap_subscription_id, { force: true });
    out.subscription = { ok: sub.ok, status: sub.status, json: sub.json, error: sub.error };
  }
  if(pc.keap_contact_id){
    const c = await keapGet(`/v1/contacts/${pc.keap_contact_id}?optional_properties=company`);
    out.contact = { ok: c.ok, status: c.status, json: c.json };
  }
  send(res, 200, out);
});
route('POST', /^\/api\/pending-clients\/(\d+)\/assign$/, ['admin','lead'], (req, res, m, body, user) => {
  const pc = db.prepare('SELECT * FROM pending_clients WHERE id=?').get(+m[1]);
  if(!pc) return err(res, 404, 'not found');
  if(pc.status !== 'pending') return err(res, 400, 'already handled');
  const { client, program, n, first, team, coachId } = body;
  const isCoachingOnly = program === 'Coaching Only';
  if(!client || !team) return err(res, 400, 'client and team required');
  if(!isCoachingOnly && (!first || !(n > 0))) return err(res, 400, 'program visit count and first due date required');
  if(!canEditTeam(user, team)) return err(res, 403, 'You can only assign to your own team');
  if(coachId && !getCoach(coachId)) return err(res, 400, 'unknown coach');
  // A matching wind-up must be attached, not duplicated by a second contract + visit cycle.
  const wm = !body.ignoreWindup && matchWindupForPending(pc);
  if(wm) return err(res, 409, `WINDUP: This looks like the wind-up for ${wm.clientName} (planned start ${wm.start}). Use "Attach to wind-up" so the planned visits are kept.`);
  // Successor: this subscription replaces a cancelled contract for the same dealership.
  // Validated server-side rather than trusted from the form — it must be a cancelled
  // contract belonging to the client this assignment resolves to.
  const succeedsId = body.succeedsContractId ? +body.succeedsContractId : null;
  // Keap start date in the future = wind-up: the contract is created 'upcoming' so the coach
  // can plan visits now, while revenue / calls / health ignore it until that date (the
  // nightly run makes it active on the day). The date on the Keap contract is what counts.
  const keapStart = String(pc.start_date || '').slice(0,10);
  const upcoming = /^\d{4}-\d{2}-\d{2}$/.test(keapStart) && keapStart > new Date().toISOString().slice(0,10);
  const { clientId, contractId, ids } = createContractAndVisits({
    clientName: client, program, n: isCoachingOnly ? 0 : n, first: first || null, team, source: 'keap',
    keapSubscriptionId: pc.keap_subscription_id, price: pc.billing_amount, keapCompanyId: pc.keap_company_id, company_id: pc.keap_company_id,
    actorEmail: user.email, status: upcoming ? 'upcoming' : 'active', startDate: upcoming ? keapStart : undefined,
  });
  if(upcoming) db.prepare('UPDATE contracts SET windup_by=?, windup_at=? WHERE id=?').run(user.email, new Date().toISOString(), contractId);
  let succession = null;
  if(succeedsId){
    const prev = db.prepare("SELECT * FROM contracts WHERE id=? AND client_id=? AND status='cancelled'").get(succeedsId, clientId);
    if(prev){
      db.prepare('UPDATE contracts SET succeeds_contract_id=? WHERE id=?').run(prev.id, contractId);
      succession = migrateToSuccessorContract(prev.id, contractId, user.email);
    }
  }
  if(coachId) db.prepare('UPDATE clients SET assigned_coach_id=? WHERE id=?').run(coachId, clientId);
  db.prepare("UPDATE pending_clients SET status='assigned', resolved_client_id=?, resolved_contract_id=? WHERE id=?")
    .run(clientId, contractId, pc.id);
  log(user.email, 'pendingclient.assign', { pendingId: pc.id, client, team, contractId, coachId, succeedsContractId: succeedsId || undefined, upcoming: upcoming ? keapStart : undefined });
  send(res, 200, { ok: true, clientId, contractId, ids, succession, upcoming: upcoming ? keapStart : null });
});
/* Put an ignored subscription back in the queue. Ignore is otherwise permanent by
 * design (the row blocks the webhook and the backfill from resurfacing it), which is
 * right for genuine noise but a dead end when something was ignored by mistake — the
 * only other way back was Admin → Keap events → Reprocess, which nobody would guess. */
route('POST', /^\/api\/pending-clients\/(\d+)\/unignore$/, ['admin','lead'], (req, res, m, body, user) => {
  const pc = db.prepare('SELECT * FROM pending_clients WHERE id=?').get(+m[1]);
  if(!pc) return err(res, 404, 'not found');
  if(pc.status === 'assigned') return err(res, 400, 'That subscription already has a contract');
  db.prepare("UPDATE pending_clients SET status='pending' WHERE id=?").run(pc.id);
  log(user.email, 'pendingclient.unignore', { pendingId: pc.id, company: pc.company_name, subId: pc.keap_subscription_id });
  send(res, 200, { ok: true });
});
route('POST', /^\/api\/pending-clients\/(\d+)\/ignore$/, ['admin','lead'], (req, res, m, body, user) => {
  const pc = db.prepare('SELECT * FROM pending_clients WHERE id=?').get(+m[1]);
  if(!pc) return err(res, 404, 'not found');
  db.prepare("UPDATE pending_clients SET status='ignored', ignored_by=? WHERE id=?").run(user.email, pc.id);
  log(user.email, 'pendingclient.ignore', { pendingId: pc.id, company: pc.company_name });
  send(res, 200, { ok: true });
});
/* Hard-delete ONE pending row outright — distinct from Ignore (which is a permanent
 * "we looked at this, skip it" decision, kept as status='ignored' forever so the
 * unique constraint on keap_subscription_id blocks it from resurfacing).
 * This is for the opposite case: a row whose stored keap_subscription_id/keap_contact_id
 * are stale/corrupt (e.g. captured under an old bug, or the underlying Keap record was
 * since deleted/merged) and 404 when re-fetched — deleting it lets a corrected Backfill
 * cleanly re-create it fresh under the real current Keap IDs instead of being permanently
 * blocked by a row that can never resolve. */
route('POST', /^\/api\/admin\/pending-clients\/(\d+)\/delete$/, ['admin'], (req, res, m, body, user) => {
  const pc = db.prepare('SELECT * FROM pending_clients WHERE id=?').get(+m[1]);
  if(!pc) return err(res, 404, 'not found');
  db.prepare('DELETE FROM pending_clients WHERE id=?').run(pc.id);
  log(user.email, 'pendingclient.delete_stale', { pendingId: pc.id, company: pc.company_name, keapSubscriptionId: pc.keap_subscription_id, keapContactId: pc.keap_contact_id });
  send(res, 200, { ok: true });
});
route('POST', /^\/api\/pending-clients\/ignore-all$/, ['admin','lead'], (req, res, m, body, user) => {
  // Bulk clear, not a bulk "soft ignore" — this DELETES the pending rows rather than
  // flipping status to 'ignored'. That distinction matters: a single Ignore click is a
  // human decision about one real subscription that should never resurface, so it stays
  // as a permanent 'ignored' row the unique constraint respects forever. Ignore All exists
  // for the opposite situation — clearing out a batch that never should have been queued
  // in the first place (e.g. a Backfill run from before the product filter existed) — and
  // deleting those rows outright means a corrected Backfill can cleanly re-queue anything
  // that's actually legitimate afterward instead of having it permanently blocked.
  const r = db.prepare("DELETE FROM pending_clients WHERE status='pending'").run();
  log(user.email, 'pendingclient.ignore_all', { count: r.changes });
  send(res, 200, { ok: true, count: r.changes });
});
route('POST', /^\/api\/keap\/sync$/, ['admin'], (req, res, m, body, user) => {
  keapSyncAllLinkedContracts(user.email)
    .then(summary => send(res, 200, { ok: true, ...summary }))
    .catch(e => { console.error('keap sync failed:', e); err(res, 500, 'Sync failed: ' + String(e && e.message || e)); });
});
/* Per-contract version of the button above, from a client's own profile — same
 * underlying check (re-fetch the linked subscription, update price/status if it's
 * drifted), just scoped to one contract instead of sweeping every Keap-linked
 * contract in the system. */
route('POST', /^\/api\/contracts\/(\d+)\/keap-resync$/, ['admin'], async (req, res, m, body, user) => {
  const contract = db.prepare('SELECT * FROM contracts WHERE id=?').get(+m[1]);
  if(!contract) return err(res, 404, 'not found');
  if(!contract.keap_subscription_id) return err(res, 400, `This contract isn't linked to Keap yet — use "Link to Keap" to attach a subscription ID first.`);
  try{
    const r = await onSubscriptionChange(contract.keap_subscription_id, 'subscription.edit', { source: 'manual_resync' });
    if(r.error) return err(res, 502, `Keap lookup failed: ${r.error}`);
    log(user.email, 'contract.keap_resync', { contractId: contract.id, subId: contract.keap_subscription_id, statusChanged: !!r.statusChanged, priceChanged: !!r.priceChanged });
    // Program/cadence is never auto-corrected — just surfaced as a suggestion, and
    // the product name (e.g. "...and Quarterly Live-in-Drive") is checked first
    // since that's the real cadence; billing_cycle/frequency reflects how the
    // subscription is BILLED, which can differ from how often it's actually visited.
    const sub = await keapFindSubscriptionById(contract.keap_subscription_id);
    let programSuggestion = null;
    if(sub.ok && sub.json){
      const suggestion = await suggestProgramForSubscription(sub.json);
      if(suggestion.guessed !== contract.program) programSuggestion = { guessed: suggestion.guessed, current: contract.program, basis: suggestion.basis };
    }
    send(res, 200, { ok: true, ...r, programSuggestion });
  }catch(e){ err(res, 500, String(e && e.message || e)); }
});
/* Re-point a contract at a different Keap subscription ID — for when the link
 * itself is wrong, not just stale. Validates the new ID is real (via the same
 * list-based lookup everything else uses — see keapFindSubscriptionById) and isn't
 * already claimed by another contract before touching anything, then relinks and
 * immediately resyncs price/status from the corrected subscription in one step. */
route('POST', /^\/api\/contracts\/(\d+)\/keap-relink$/, ['admin'], async (req, res, m, body, user) => {
  const contract = db.prepare('SELECT * FROM contracts WHERE id=?').get(+m[1]);
  if(!contract) return err(res, 404, 'not found');
  const subId = String(body.subscriptionId || '').trim();
  if(!subId) return err(res, 400, 'Subscription ID required');
  const conflict = db.prepare('SELECT c.id, cl.name FROM contracts c JOIN clients cl ON cl.id=c.client_id WHERE c.keap_subscription_id=? AND c.id!=?').get(subId, contract.id);
  if(conflict) return err(res, 409, `Subscription ${subId} is already linked to ${conflict.name}'s contract (#${conflict.id}) — unlink it there first.`);
  const found = await keapFindSubscriptionById(subId, { force: true });
  if(!found.ok) return err(res, 400, `Keap doesn't have a subscription with ID ${subId} (${found.error || found.status}). Double-check the ID in Keap and try again.`);
  const oldSubId = contract.keap_subscription_id;
  db.prepare('UPDATE contracts SET keap_subscription_id=? WHERE id=?').run(subId, contract.id);
  log(user.email, 'contract.keap_relink', { contractId: contract.id, oldSubId: oldSubId || null, newSubId: subId });
  // Program/cadence is never auto-corrected — just surfaced as a suggestion, product
  // name checked first (see suggestProgramForSubscription above) since billing_cycle
  // reflects payment frequency, not necessarily visit frequency.
  let programSuggestion = null;
  if(found.json){
    const suggestion = await suggestProgramForSubscription(found.json);
    if(suggestion.guessed !== contract.program) programSuggestion = { guessed: suggestion.guessed, current: contract.program, basis: suggestion.basis };
  }
  try{
    const r = await onSubscriptionChange(subId, 'subscription.edit', { source: 'manual_relink' });
    send(res, 200, { ok: true, relinked: true, oldSubId: oldSubId || null, newSubId: subId, ...r, programSuggestion });
  }catch(e){
    // The relink itself already committed — report the resync failure but don't
    // pretend the whole operation failed, since the link change did take effect.
    send(res, 200, { ok: true, relinked: true, oldSubId: oldSubId || null, newSubId: subId, resyncError: String(e && e.message || e), programSuggestion });
  }
});
/* Manual correction of a contract's program/cadence label — e.g. after a resync or
 * relink surfaces a mismatch against what Keap's billing actually implies. This
 * only ever changes the contract row's own program/visits fields; it never touches
 * the visits table, so already-generated visits keep whatever program/cycle label
 * they were created with (that's what the per-visit Edit button on the profile's
 * Visit history table is for) — no auto-regeneration of anyone's calendar. */
route('PATCH', /^\/api\/contracts\/(\d+)$/, ['admin'], (req, res, m, body, user) => {
  const contract = db.prepare('SELECT * FROM contracts WHERE id=?').get(+m[1]);
  if(!contract) return err(res, 404, 'not found');
  const f = {};
  if(body.program !== undefined){
    if(!PROGRAM_NAMES.includes(body.program)) return err(res, 400, 'unknown program');
    f.program = body.program;
  }
  if(body.visits !== undefined){
    const n = +body.visits;
    if(!Number.isFinite(n) || n < 0) return err(res, 400, 'bad visit count');
    f.visits = n;
  }
  if(body.stores !== undefined){
    const list = normStores(body.stores);
    f.stores = list.length ? JSON.stringify(list) : null;
  }
  if(!Object.keys(f).length) return err(res, 400, 'nothing to update');
  db.prepare(`UPDATE contracts SET ${Object.keys(f).map(k=>k+'=?').join(',')} WHERE id=?`).run(...Object.values(f), contract.id);
  log(user.email, 'contract.edit', { contractId: contract.id, ...f, oldProgram: contract.program, oldVisits: contract.visits });
  send(res, 200, { ok: true });
});
/* Regenerate a contract's remaining visit schedule from scratch on its CURRENT
 * program/cadence — for when the contract's program was corrected (e.g. Monthly ->
 * Quarterly) after visits had already been generated under the old cadence, or when
 * an anchor date needs to move and the rest of the schedule should follow it (the
 * "butterfly effect" — pass a new anchorDate, or a corrected firstPayDate, to
 * re-space everything from there). Completed visits are NEVER touched — only
 * not-yet-completed visits under this contract are deleted and replaced.
 * Two ways to set where the new schedule starts:
 *   - firstPayDate: the corrected "actually charged" date — the due date is always
 *     that + 90 days (same rule new contracts use), and the corrected pay date is
 *     saved back onto the contract for next time.
 *   - anchorDate: the due date itself, for contracts with no clean pay date on
 *     record (e.g. Keap-linked legacy contracts) — bypasses the 90-day math.
 * If neither is passed, falls back to the contract's own existing start_date.
 * Whichever way is used, first_pay_date is saved to match what was actually
 * submitted (cleared to null if the field was submitted empty), so it never sits
 * out of sync with the due date it's supposed to explain. */
route('POST', /^\/api\/contracts\/(\d+)\/regenerate$/, ['admin'], (req, res, m, body, user) => {
  const contract = db.prepare('SELECT * FROM contracts WHERE id=?').get(+m[1]);
  if(!contract) return err(res, 404, 'not found');
  const client = db.prepare('SELECT name FROM clients WHERE id=?').get(contract.client_id);
  if(!client) return err(res, 404, 'client not found');
  const n = +contract.visits;
  if(!Number.isFinite(n) || n <= 0) return err(res, 400, `${contract.program} has no fixed visit count to schedule — nothing to regenerate.`);
  const firstPayDateProvided = body.firstPayDate !== undefined;
  let firstPayDate = firstPayDateProvided ? String(body.firstPayDate || '').trim() : null;
  let anchorDate;
  if(firstPayDate){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(firstPayDate)) return err(res, 400, 'First pay date must be YYYY-MM-DD');
    anchorDate = addDays(firstPayDate, 90);
  } else {
    anchorDate = body.anchorDate !== undefined && body.anchorDate !== null && body.anchorDate !== ''
      ? String(body.anchorDate).trim() : (contract.start_date || null);
  }
  if(!anchorDate) return err(res, 400, 'This contract has no start date — set an anchor date (or a first pay date) to regenerate from.');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(anchorDate)) return err(res, 400, 'Anchor date must be YYYY-MM-DD');
  // Guard against exactly the failure mode that produced the Bowman Chevrolet
  // duplicates: regenerating a contract whose cycle numbers (e.g. "2 of 4") are
  // ALREADY completed just creates a second, stray, never-scheduled copy of the
  // same slot — it can never be a legitimate correction, only a duplicate. Block
  // by default; the UI surfaces this as a hard stop rather than a silently-created
  // mess, and a caller can pass force:true only if they've confirmed this really
  // is intentional (which in practice it never should be — completed cycles need
  // a NEW contract for a renewal, not a regenerate on the old one).
  const completedCycles = db.prepare('SELECT cycle, due FROM visits WHERE contract_id=? AND completed=1').all(contract.id);
  const completedCycleSet = new Set(completedCycles.map(r => r.cycle));
  const collisions = [];
  for(let k = 0; k < n; k++){
    const label = `${k+1} of ${n}`;
    if(completedCycleSet.has(label)) collisions.push(label);
  }
  if(collisions.length && !body.force){
    return err(res, 409, `This contract already has a COMPLETED visit for ${collisions.join(', ')} — regenerating would create duplicate, never-scheduled copies of already-finished cycles, not fix anything. If this client genuinely renewed, that needs a new contract, not a regenerate on this one. Pass force:true only if you're certain this is intentional.`);
  }
  // Same team every not-completed visit under this contract already carries — a
  // contract's visits are always created on one team, so the first row's team is as
  // good as any; fall back to the caller's own team only if none exist yet.
  const teamRow = db.prepare(`SELECT team FROM visits WHERE contract_id=? ORDER BY id LIMIT 1`).get(contract.id);
  const team = (teamRow && teamRow.team) || user.team || null;
  const deletedVisits = db.prepare('DELETE FROM visits WHERE contract_id=? AND completed=0').run(contract.id).changes;
  const iv = INTERVAL[contract.program] ?? 3;
  const ids = [];
  for(let k = 0; k < n; k++){
    const d = new Date(anchorDate + 'T12:00:00'); d.setMonth(d.getMonth() + k * iv);
    const r = db.prepare(`INSERT INTO visits(client,program,cycle,due,team,source,sold,client_id,contract_id)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(client.name, contract.program, `${k+1} of ${n}`, d.toISOString().slice(0,10), team, 'app', new Date().toISOString().slice(0,10), contract.client_id, contract.id);
    ids.push(Number(r.lastInsertRowid));
  }
  if(firstPayDateProvided){
    // Explicit from the dialog (always sends this field, even blank) — save exactly
    // what was submitted, clearing to null if the field was left empty, so the
    // stored pay date never claims a relationship to a due date it didn't produce.
    db.prepare('UPDATE contracts SET start_date=?, first_pay_date=? WHERE id=?').run(anchorDate, firstPayDate || null, contract.id);
  } else {
    // Called without the field at all (e.g. a future non-UI caller) — don't touch
    // whatever first_pay_date already exists on the contract.
    db.prepare('UPDATE contracts SET start_date=? WHERE id=?').run(anchorDate, contract.id);
  }
  log(user.email, 'contract.regenerate', { contractId: contract.id, client: client.name, program: contract.program, anchorDate, firstPayDate: firstPayDate || null, deletedVisits, createdVisits: n });
  send(res, 200, { ok: true, deletedVisits, createdVisits: n, anchorDate, firstPayDate: firstPayDate || null });
});
/* Delete a contract outright — for duplicates (e.g. a leftover sheet-import row
 * sitting alongside the correctly Keap-linked one) or ones created by mistake.
 * Completed visit history is never destroyed: a completed visit generated under
 * this contract is only detached (contract_id cleared) so it stays exactly as-is
 * on the client's Visit history — its own program/cycle/scheduled_week/notes live on
 * the visit row itself, not on the contract. Only NOT-YET-completed visits under
 * this contract are removed, since those were generated by the contract being
 * deleted and would otherwise be dangling duplicates on the board. */
route('DELETE', /^\/api\/contracts\/(\d+)$/, ['admin'], (req, res, m, body, user) => {
  const contract = db.prepare('SELECT * FROM contracts WHERE id=?').get(+m[1]);
  if(!contract) return err(res, 404, 'not found');
  const client = db.prepare('SELECT name FROM clients WHERE id=?').get(contract.client_id);
  const detached = db.prepare('UPDATE visits SET contract_id=NULL WHERE contract_id=? AND completed=1').run(contract.id).changes;
  const deletedVisits = db.prepare('DELETE FROM visits WHERE contract_id=? AND completed=0').run(contract.id).changes;
  db.prepare('DELETE FROM contracts WHERE id=?').run(contract.id);
  log(user.email, 'contract.delete', { contractId: contract.id, client: client && client.name, program: contract.program, keapSubscriptionId: contract.keap_subscription_id || null, deletedVisits, detachedCompletedVisits: detached });
  send(res, 200, { ok: true, deletedVisits, detachedCompletedVisits: detached });
});
route('GET', /^\/api\/keap\/cancelled-contracts$/, ['admin','lead'], (req, res) => {
  send(res, 200, db.prepare(`
    SELECT c.id, c.program, c.status, cl.name AS client_name,
      (SELECT v.team FROM visits v WHERE v.contract_id=c.id ORDER BY v.id LIMIT 1) AS team
    FROM contracts c JOIN clients cl ON cl.id=c.client_id
    WHERE c.status='cancelled' ORDER BY c.id DESC LIMIT 50`).all());
});
/* System-wide duplicate-visit finder — the Bowman Chevrolet of Clinton case
 * (found 2026-08-21) generalized: a not-completed, never-scheduled visit sitting
 * under the same contract as an already-COMPLETED visit with the identical cycle
 * label (e.g. two "2 of 4"s), landing close in time to it.
 *
 * IMPORTANT — confirmed against the Coach Master File and directly from Mike
 * 2026-08-21: a contract's "k of n" cycle is NOT a one-time batch. It repeats
 * forever at the same cadence (wrapping back to "1 of n" every n visits) until
 * the client cancels or the program changes. That means the SAME cycle label
 * legitimately recurs roughly every n*interval months for the life of a healthy,
 * ongoing contract — e.g. Bowman Chevrolet's real "1 of 4" for cycle 2 (Sep 2025)
 * is a full year after cycle 1's real, completed "1 of 4" (Sep 2024), and that's
 * correct, not a duplicate. The ORIGINAL version of this query didn't check
 * timing at all, so it would have wrongly flagged that legitimate year-later
 * repeat. The fix: only flag a cycle-label match when the two due dates are
 * within 45 days of each other — a real duplicate (like the stray same-quarter
 * copies this was built to catch) sits days apart, never anywhere near a full
 * cycle length apart. Read-only; the actual deletion happens only via the
 * confirm step below, and re-derives this same query itself rather than trusting
 * a client-submitted id list. */
function findDuplicateVisits(){
  return db.prepare(`
    SELECT DISTINCT v1.id AS dupId, v1.contract_id, v1.client_id, v1.client, v1.program, v1.cycle, v1.due AS dupDue
    FROM visits v1
    JOIN visits v2 ON v2.contract_id = v1.contract_id AND v2.cycle = v1.cycle AND v2.completed = 1 AND v2.id != v1.id
    WHERE v1.completed = 0 AND v1.cal_week IS NULL AND v1.contract_id IS NOT NULL
      AND ABS(julianday(v1.due) - julianday(v2.due)) <= 45
    ORDER BY v1.contract_id, v1.cycle
  `).all();
}
/* Open visits whose team label disagrees with the coach responsible for them.
   The coach is v.cal_coach when the visit is on a calendar, else the client's assigned
   coach; the visit's team should be THAT coach's current team. A mismatch means the label
   went stale — a coach moved teams and unplaced visits weren't carried, or the rolling
   generator copied an old label forward — and the visit is showing up in the wrong lead's
   list. Read-only here; the repair below relabels to the coach's team, open visits only. */
function findTeamMismatches(){
  return db.prepare(`
    SELECT v.id, v.client, v.client_id, v.cycle, v.program, v.due, v.cal_week, v.team AS visit_team,
      COALESCE(v.cal_coach, cl.assigned_coach_id) AS coach_id, co.name AS coach, co.team AS coach_team,
      CASE WHEN v.cal_coach IS NOT NULL THEN 'on calendar' ELSE 'assigned' END AS via
    FROM visits v
    LEFT JOIN clients cl ON cl.id = v.client_id
    JOIN coaches co ON co.id = COALESCE(v.cal_coach, cl.assigned_coach_id)
    WHERE v.completed=0 AND co.team IS NOT NULL AND co.team<>''
      AND IFNULL(v.team,'') <> co.team
    ORDER BY co.team, co.name, v.due`).all();
}
route('GET', /^\/api\/admin\/team-mismatch-audit$/, ['admin'], (req, res) => {
  const rows = findTeamMismatches();
  const byTeamPair = {};
  for(const r of rows){ const k = `${r.visit_team||'(none)'} → ${r.coach_team}`; byTeamPair[k] = (byTeamPair[k]||0) + 1; }
  send(res, 200, { count: rows.length, byTeamPair, rows });
});
route('POST', /^\/api\/admin\/team-mismatch-repair$/, ['admin'], (req, res, m, body, user) => {
  const rows = findTeamMismatches();
  const upd = db.prepare('UPDATE visits SET team=? WHERE id=? AND completed=0');
  db.exec('BEGIN');
  try{ for(const r of rows) upd.run(r.coach_team, r.id); db.exec('COMMIT'); }
  catch(e){ db.exec('ROLLBACK'); return err(res, 500, e.message); }
  log(user.email, 'admin.team_mismatch_repair', { fixed: rows.length, sample: rows.slice(0,20).map(r=>({ id:r.id, client:r.client, from:r.visit_team, to:r.coach_team })) });
  send(res, 200, { ok: true, fixed: rows.length });
});
route('GET', /^\/api\/admin\/duplicate-visits-audit$/, ['admin'], (req, res) => {
  const dups = findDuplicateVisits();
  const byContract = {};
  for(const d of dups){
    (byContract[d.contract_id] ||= { contractId: d.contract_id, clientId: d.client_id, client: d.client, program: d.program, duplicates: [] })
      .duplicates.push({ visitId: d.dupId, cycle: d.cycle, due: d.dupDue });
  }
  send(res, 200, { count: dups.length, contracts: Object.values(byContract) });
});
route('POST', /^\/api\/admin\/duplicate-visits-cleanup$/, ['admin'], (req, res, m, body, user) => {
  const dups = findDuplicateVisits();
  const del = db.prepare('DELETE FROM visits WHERE id=?');
  let deleted = 0;
  const affected = new Set();
  for(const d of dups){
    del.run(d.dupId);
    deleted++;
    affected.add(`${d.client} (contract #${d.contract_id})`);
  }
  log(user.email, 'admin.duplicate_visits_cleanup', { deleted, affected: [...affected] });
  send(res, 200, { ok: true, deleted, affectedContracts: [...affected] });
});

/* ===== Phantom contract cleanup (found via Suski Chevrolet Buick, generalized 2026-08-25) =====
 * Historical sheet imports created a brand-new, unpriced, Keap-unlinked contract shell
 * alongside a client's real contract instead of updating it, whenever a re-import didn't
 * recognize the existing one as the same client/program/start-date — the two rows have sat
 * side by side ever since. This finds every such pair still live and, on confirm, re-points
 * any visits sitting on the phantom onto the real contract first (so no history is lost),
 * then archives the phantom — never deletes it, fully reversible via unarchive below — so it
 * can never again be picked as a client's primary contract. Cases where BOTH rows in a group
 * are unpriced/unlinked (no single "real" row to prefer) are surfaced separately as
 * manualReview and are never auto-touched; those need a person to look at each one. Re-derives
 * the pair list server-side on both audit and cleanup — never trusts a client-submitted id
 * list — same safety pattern as the duplicate-visits audit/cleanup above. */
function findPhantomContractPairs(){
  const rows = db.prepare(`SELECT c.*, cl.name AS client_name FROM contracts c
    JOIN clients cl ON cl.id=c.client_id WHERE cl.deleted_at IS NULL AND c.archived_at IS NULL`).all();
  const byKey = {};
  for(const c of rows){
    if(!c.start_date) continue;
    const k = c.client_id+'|'+(c.program||'')+'|'+c.start_date;
    (byKey[k] ||= []).push(c);
  }
  const pairs = [], manualReview = [];
  for(const group of Object.values(byKey)){
    if(group.length < 2) continue;
    const priced = group.filter(c => c.price != null && c.keap_subscription_id);
    // Found live 2026-08-25 (Suski Chevrolet Buick, re-checked after the first cleanup
    // pass): a shell isn't always unpriced. Suski still had a THIRD contract — same
    // program, same start date as the real one, no Keap link, zero visits attached —
    // but it happened to carry a price, so the original price==null requirement let it
    // slide right through the first cleanup untouched. The real defining trait of a
    // shell was never "no price," it's "no Keap link" (source='sheet' is what a past
    // import leaves behind either way). Price is just usually absent on these, not
    // always. Loosened to catch that case without changing anything else.
    const shells = group.filter(c => !c.keap_subscription_id && c.source === 'sheet');
    if(priced.length === 1 && shells.length >= 1 && priced.length + shells.length === group.length){
      for(const shell of shells){
        pairs.push({
          clientId: priced[0].client_id, client: priced[0].client_name,
          program: priced[0].program, startDate: priced[0].start_date,
          realContractId: priced[0].id, realPrice: priced[0].price, realKeap: priced[0].keap_subscription_id,
          shellContractId: shell.id,
        });
      }
    } else {
      manualReview.push({ clientId: group[0].client_id, client: group[0].client_name, program: group[0].program,
        startDate: group[0].start_date, contractIds: group.map(c=>c.id) });
    }
  }
  return { pairs, manualReview };
}
route('GET', /^\/api\/admin\/phantom-contracts-audit$/, ['admin'], (req, res) => {
  const { pairs, manualReview } = findPhantomContractPairs();
  send(res, 200, { count: pairs.length, pairs, manualReviewCount: manualReview.length, manualReview });
});
route('POST', /^\/api\/admin\/phantom-contracts-cleanup$/, ['admin'], (req, res, m, body, user) => {
  const { pairs } = findPhantomContractPairs();
  const moveVisits = db.prepare('UPDATE visits SET contract_id=? WHERE contract_id=?');
  const archive = db.prepare('UPDATE contracts SET archived_at=?, archived_reason=? WHERE id=?');
  const now = new Date().toISOString();
  let archived = 0, visitsMoved = 0;
  const affected = [];
  db.exec('BEGIN');
  try{
    for(const p of pairs){
      visitsMoved += moveVisits.run(p.realContractId, p.shellContractId).changes;
      archive.run(now, `phantom duplicate of contract #${p.realContractId} (${p.client})`, p.shellContractId);
      archived++;
      affected.push(`${p.client} (contract #${p.shellContractId} → merged into #${p.realContractId})`);
    }
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, String(e && e.message || e)); }
  log(user.email, 'admin.phantom_contracts_cleanup', { archived, visitsMoved, affected });
  send(res, 200, { ok: true, archived, visitsMoved, affected });
});
route('POST', /^\/api\/contracts\/(\d+)\/unarchive$/, ['admin'], (req, res, m, body, user) => {
  const contract = db.prepare('SELECT * FROM contracts WHERE id=?').get(+m[1]);
  if(!contract) return err(res, 404, 'not found');
  if(!contract.archived_at) return err(res, 400, 'This contract is not archived.');
  db.prepare('UPDATE contracts SET archived_at=NULL, archived_reason=NULL WHERE id=?').run(contract.id);
  log(user.email, 'admin.contract_unarchive', { contractId: contract.id, client: db.prepare('SELECT name FROM clients WHERE id=?').get(contract.client_id)?.name });
  send(res, 200, { ok: true });
});

/* ===== 2026 Sheet → Cadence reconciliation (READ-ONLY audit) =====
 * The 2026 Schedule sheet is the true plan of coaching visits, but it was imported
 * as calendar BLOCKS (kind 'visit'/'visit_legacy', "from sheet") that are pure
 * display — not linked to any contract, not counted as a cycle. Meanwhile the
 * tracked visits are cadence-SYNTHESIZED and don't match the sheet (found 2026-08-24:
 * 257 sheet visits, 0 backed by a tracked visit; counts diverge for ~71% of clients).
 * This maps each real sheet visit onto the client's nearest cadence cycle so the two
 * finally agree. Read-only — proposes, writes nothing. Rules confirmed with Mike:
 *  - Only kind='visit'/'visit_legacy' blocks count (shadow/training/home/launch-available
 *    are already separated into other kinds by the import — the lead's real card only).
 *  - CARRYOVER label = a 2025 make-up = an EXTRA tracked visit, never a cadence slot.
 *  - Name matching: exact, then most-specific containment (the longest client name that
 *    fits) — apostrophe-insensitive so "Lum's" == "Lums". Unmatched are surfaced, never
 *    force-matched. */
// Name normalization: apostrophe-insensitive + common sheet spelling/abbreviation
// variants folded to the client spelling, so "Lum's"=="Lums", "Volkswagon"=="Volkswagen",
// "…Chrysler Jeep Dodge Ram"=="…CDJR". Applied to BOTH labels and client names so they
// meet in the middle. Confirmed with Mike 2026-08-24 (normalize before apply).
function reconNorm(x){
  let s=' '+String(x||'').toLowerCase().replace(/&/g,' and ').replace(/['’`]/g,'').replace(/[^a-z0-9]+/g,' ').replace(/\s+/g,' ').trim()+' ';
  s=s.replace(/ volkswagon /g,' volkswagen ')
     .replace(/ chrysler (jeep dodge|dodge jeep) ram /g,' cdjr ').replace(/ chrysler jeep dodge /g,' cdjr ')
     .replace(/ northbend /g,' north bend ');
  return s.trim();
}
const RECON_STOP=new Set(['of','the','and','inc','llc','co','a','group','automotive']);
function reconToks(x){ return reconNorm(x).split(' ').filter(w=>w&&!RECON_STOP.has(w)); }
// Confirmed-by-Mike (2026-08-24) label→client aliases where the sheet name and the
// client name share no distinctive token (geography/branding differs), so the fuzzy
// matcher can't safely infer them. Keyed by reconNorm(label) → reconNorm(client name).
const RECON_ALIASES = {
  'planet honda colorado':'planet honda of golden co',
  'm a g classic hyundai of hampton':'m a g hyundai genesis of hampton',
  'm a g cdjr goldsboro':'m a g classic cdjrf of goldsboro',
  'm a g classic cdjr goldsboro':'m a g classic cdjrf of goldsboro',
  'm a g classic cdjr pineville':'m a g classic cdjr of south charlotte',
};
// Client ids the 2026 sheet resync must NEVER touch, confirmed by Mike (2026-08-24) —
// "Mills -" (client 83) is the zero-price, no-real-history record that the rolling-
// schedule bug resurrected with 29 phantom visits earlier this session; excluded here
// (from the resync's own client-matching pool, not just from extra/carryover creation)
// so no sheet label — now or after a future re-upload — can ever match it and place or
// create a visit against it.
const RECON_EXCLUDE_CLIENT_IDS = new Set([83]);
/* Label → client matcher used by the sheet recon AND by Month-end to attach legacy
   "visit" calendar blocks to the client they belong to. Same rules as the recon audit. */
function buildSheetLabelMatcher(){
  const clients = db.prepare("SELECT id,name FROM clients WHERE deleted_at IS NULL").all()
    .map(c=>({id:c.id,name:c.name,n:reconNorm(c.name),t:reconToks(c.name)})).filter(c=>c.n);
  return (label)=>{
    const clean = String(label).replace(/carryover/ig,'').replace(/\bshadow\b/ig,'');
    let ln = reconNorm(clean);
    if(RECON_ALIASES[ln]) ln = RECON_ALIASES[ln];                                            // confirmed variant → client
    if(!ln) return null;
    let ex = clients.find(c=>c.n===ln); if(ex) return ex;                                   // exact
    let cand = clients.filter(c=>ln.includes(c.n)).sort((a,b)=>b.n.length-a.n.length); if(cand.length) return cand[0]; // client name inside label
    cand = clients.filter(c=>c.n.includes(ln)).sort((a,b)=>b.n.length-a.n.length); if(cand.length) return cand[0];     // label inside client name
    // order-independent token-subset, only when the best is unambiguous
    const lt = reconToks(clean); if(!lt.length) return null;
    const subs = clients.filter(c=>c.t.length && (c.t.every(t=>lt.includes(t)) || lt.every(t=>c.t.includes(t))));
    if(subs.length){
      const score=c=>c.t.filter(t=>lt.includes(t)).length;
      subs.sort((a,b)=>score(b)-score(a)||b.n.length-a.n.length);
      const top=score(subs[0]);
      if(subs.filter(c=>score(c)===top).length===1) return subs[0];
    }
    return null;
  };
}
function reconcileSheet2026(){
  const y='2026', lo=y+'-01-01', hi=y+'-12-31', today=new Date().toISOString().slice(0,10);
  const matchClient = buildSheetLabelMatcher();
  const coaches = db.prepare("SELECT id,name FROM coaches").all();
  const coachName = id => (coaches.find(c=>c.id===id)||{}).name || id || '—';
  const blocks = db.prepare("SELECT coach_id, week, label FROM blocks WHERE (kind='visit' OR kind='visit_legacy') AND week>=? AND week<=? ORDER BY week").all(lo,hi);
  const cyc = db.prepare("SELECT id,client_id,contract_id,program,cycle,due,completed,cal_week,cal_coach FROM visits WHERE due>=? AND due<=?").all(lo,hi);
  const cycByClient={}; for(const v of cyc){ (cycByClient[v.client_id]=cycByClient[v.client_id]||[]).push(v); }
  const byClient={}, unmatched=[];
  for(const b of blocks){ const m=matchClient(b.label); if(!m){ unmatched.push({week:b.week, coach:coachName(b.coach_id), label:b.label}); continue; }
    (byClient[m.id]=byClient[m.id]||{clientId:m.id, client:m.name, blocks:[]}).blocks.push(b); }
  const dd=(a,b)=>Math.abs((Date.parse(a)-Date.parse(b))/864e5);
  const plan=[];
  for(const cid of Object.keys(byClient)){
    const {client,blocks:bl}=byClient[cid];
    const carry=bl.filter(b=>/carryover/i.test(b.label)).sort((a,b)=>a.week.localeCompare(b.week));
    const normal=bl.filter(b=>!/carryover/i.test(b.label)).sort((a,b)=>a.week.localeCompare(b.week));
    const cad=(cycByClient[cid]||[]).slice().sort((a,b)=>a.due.localeCompare(b.due));
    const claimed=new Array(cad.length).fill(false);
    const items=[];
    for(const b of normal){
      let bi=-1,bd=1e15; for(let i=0;i<cad.length;i++){ if(claimed[i])continue; const d=dd(b.week,cad[i].due); if(d<bd){bd=d;bi=i;} }
      if(bi>=0){ claimed[bi]=true; const cy=cad[bi];
        items.push({type:'place', week:b.week, coach:coachName(b.coach_id), coachId:b.coach_id, label:b.label,
          visitId:cy.id, cycle:cy.cycle, due:cy.due, contractId:cy.contract_id, completed:!!cy.completed, alreadyPlaced:!!cy.cal_week, past:b.week<today}); }
      else items.push({type:'extra', week:b.week, coach:coachName(b.coach_id), coachId:b.coach_id, label:b.label, past:b.week<today});
    }
    for(const b of carry) items.push({type:'carryover', week:b.week, coach:coachName(b.coach_id), coachId:b.coach_id, label:b.label, past:b.week<today});
    for(let i=0;i<cad.length;i++) if(!claimed[i]) items.push({type:'unscheduled', cycle:cad[i].cycle, due:cad[i].due, visitId:cad[i].id});
    const counts={ place:items.filter(x=>x.type==='place').length, extra:items.filter(x=>x.type==='extra').length,
      carryover:items.filter(x=>x.type==='carryover').length, unscheduled:items.filter(x=>x.type==='unscheduled').length };
    plan.push({ clientId:+cid, client, counts, cadenceCount:cad.length, items });
  }
  plan.sort((a,b)=>a.client.localeCompare(b.client));
  const totals={ sheetVisits:blocks.length, matchedClients:plan.length, unmatched:unmatched.length, place:0, extra:0, carryover:0, unscheduled:0 };
  for(const p of plan){ totals.place+=p.counts.place; totals.extra+=p.counts.extra; totals.carryover+=p.counts.carryover; totals.unscheduled+=p.counts.unscheduled; }
  return { year:y, generatedAt:new Date().toISOString(), totals, plan, unmatched };
}
route('GET', /^\/api\/admin\/sheet-recon-2026$/, ['admin'], (req, res) => { send(res, 200, reconcileSheet2026()); });
/* Apply the reconciliation. Re-derives the plan server-side (never trusts the client),
 * then, per Mike's 2026-08-24 rules:
 *  - PLACE  : set cal_week + cal_coach on the matched cadence cycle (place only — never
 *             auto-complete; past-week placements surface on the admin "confirm completed"
 *             to-do), and delete the now-superseded "from sheet" block.
 *  - EXTRA / CARRYOVER : create an additional tracked visit on the client's EXISTING
 *             contract (a carryover is a prior cycle, not a new contract), placed on the
 *             sheet week/coach; delete the block.
 *  - UNSCHEDULED cadence cycles : left untouched (stay to-schedule).
 *  - UNMATCHED labels : left as blocks for manual mapping.
 * All in one transaction. */
route('POST', /^\/api\/admin\/sheet-recon-2026\/apply$/, ['admin'], (req, res, m, body, user) => {
  const todayS = new Date().toISOString().slice(0,10);
  const recon = reconcileSheet2026();
  const coachTeam = {}; for(const c of db.prepare('SELECT id,team FROM coaches').all()) coachTeam[c.id]=c.team;
  const clientTeam = {}; for(const r of db.prepare("SELECT client_id, team FROM visits WHERE team IS NOT NULL AND team!='' GROUP BY client_id").all()) clientTeam[r.client_id]=r.team;
  const contractsByClient = {};
  for(const c of db.prepare("SELECT id,client_id,program,status FROM contracts WHERE archived_at IS NULL").all()){ (contractsByClient[c.client_id]=contractsByClient[c.client_id]||[]).push(c); }
  const upd = db.prepare('UPDATE visits SET cal_week=?, cal_coach=? WHERE id=?');
  const delBlock = db.prepare('DELETE FROM blocks WHERE coach_id=? AND week=?');
  const insVisit = db.prepare(`INSERT INTO visits(client,program,cycle,due,team,source,sold,client_id,contract_id,cal_week,cal_coach)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  let placed=0, created=0, blocksDeleted=0, skipped=0;
  db.exec('BEGIN');
  try{
    for(const p of recon.plan){
      const placeContract = (p.items.find(i=>i.type==='place'&&i.contractId)||{}).contractId;
      const cons = contractsByClient[p.clientId]||[];
      const primary = placeContract || ((cons.filter(c=>c.status==='active').sort((a,b)=>a.id-b.id)[0]||cons[0]||{}).id);
      const primCon = cons.find(c=>c.id===primary) || {};
      for(const it of p.items){
        if(it.type==='place'){
          upd.run(it.week, it.coachId, it.visitId); placed++;
          if(delBlock.run(it.coachId, it.week).changes) blocksDeleted++;
        } else if(it.type==='extra' || it.type==='carryover'){
          if(!primary){ skipped++; continue; }
          const cyc = it.type==='carryover' ? 'Carryover' : 'Extra visit';
          const team = clientTeam[p.clientId] || coachTeam[it.coachId] || null;
          insVisit.run(p.client, primCon.program||'', cyc, it.week, team, 'sheet-2026', todayS, p.clientId, primary, it.week, it.coachId);
          created++;
          if(delBlock.run(it.coachId, it.week).changes) blocksDeleted++;
        }
      }
    }
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, 'Apply failed: ' + e.message); }
  log(user.email, 'admin.sheet_recon_2026_apply', { placed, created, blocksDeleted, skipped });
  send(res, 200, { ok:true, placed, created, blocksDeleted, skipped });
});

/* ===== Re-import the 2026 Schedule from an updated CSV + re-reconcile =====
 * The original reconciliation ran off a one-time block import. To keep the app current
 * as the master sheet changes, this ingests an uploaded CSV directly and reconciles from
 * it — applying the rule Mike confirmed 2026-08-24: two coaches on the SAME client the
 * SAME week is ONE visit (the lead/assigned coach holds the real card; the other rides
 * along and never consumes a cadence cycle). Read-only preview here; apply is separate. */
function parseCsvText(text){
  const rows=[]; let row=[], field='', i=0, q=false;
  while(i<text.length){ const c=text[i];
    if(q){ if(c==='"'){ if(text[i+1]==='"'){field+='"';i+=2;continue;} q=false;i++;continue;} field+=c;i++;continue; }
    if(c==='"'){q=true;i++;continue;}
    if(c===','){row.push(field);field='';i++;continue;}
    if(c==='\r'){i++;continue;}
    if(c==='\n'){row.push(field);rows.push(row);row=[];field='';i++;continue;}
    field+=c;i++;
  }
  if(field.length||row.length){row.push(field);rows.push(row);}
  return rows;
}
const SCHED_SKIP=/^(home|home\/off|off|vacation|training|start|truck|top ?dog|virtual event|not hired yet|launch available|-|)$/i;
function isScheduleVisit(raw){
  const c=String(raw||'').trim(); if(!c || SCHED_SKIP.test(c)) return false;
  const l=c.toLowerCase();
  if(l==='m.a.g.'||l==='mag'||l==='m.a.g') return false;          // bare M.A.G. — no store, ambiguous
  if(l.includes('shadow')) return false;                          // tagged shadow never counts
  if(/\bbootcamp\b/.test(l)) return false;
  if(/\b(recon wk|hold)\b/.test(l)) return false;
  if(/(group meeting|group\/visit|group visit|spec\.? group|fixed meeting|meeting\/visit)/.test(l)) return false;
  return true;
}
function parseSchedule2026(csv){
  const rows=parseCsvText(csv);
  const dateRe=/^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/;
  const toISO=(mo,d,y)=>snapMonday(`${y}-${String(+mo).padStart(2,'0')}-${String(+d).padStart(2,'0')}`);
  let colWeeks=null;
  for(const r of rows){ const ws=r.slice(1).map(c=>{const mm=dateRe.exec((c||'').trim());return mm?toISO(mm[1],mm[2],mm[3]):null;}); if(ws.filter(Boolean).length>=40){ colWeeks=ws; break; } }
  if(!colWeeks) return { error:'Could not find the weekly date header row in this CSV.' };
  const visits=[]; const coachNames=new Set();
  for(const r of rows){
    const coach=(r[0]||'').trim(); if(!coach) continue;
    const cells=r.slice(1);
    if(cells.filter(c=>dateRe.test((c||'').trim())).length>=40) continue;   // skip repeated date-header rows
    coachNames.add(coach);
    for(let i=0;i<cells.length && i<colWeeks.length;i++){
      const wk=colWeeks[i]; if(!wk) continue;
      const cell=(cells[i]||'').trim();
      if(!isScheduleVisit(cell)) continue;
      visits.push({ label:cell, week:wk, coachName:coach, carryover:/carryover/i.test(cell) });
    }
  }
  return { visits, coachNames:[...coachNames] };
}
// Module-level client matcher (mirrors the one inside reconcileSheet2026): exact →
// confirmed alias → most-specific containment → unambiguous token-subset.
function reconMatch(label, clients){
  const clean=String(label).replace(/carryover/ig,'').replace(/\bshadow\b/ig,'');
  let ln=reconNorm(clean); if(RECON_ALIASES[ln]) ln=RECON_ALIASES[ln]; if(!ln) return null;
  let ex=clients.find(c=>c.n===ln); if(ex) return ex;
  let cand=clients.filter(c=>ln.includes(c.n)).sort((a,b)=>b.n.length-a.n.length); if(cand.length) return cand[0];
  cand=clients.filter(c=>c.n.includes(ln)).sort((a,b)=>b.n.length-a.n.length); if(cand.length) return cand[0];
  const lt=reconToks(clean); if(!lt.length) return null;
  const subs=clients.filter(c=>c.t.length && (c.t.every(t=>lt.includes(t))||lt.every(t=>c.t.includes(t))));
  if(subs.length){ const score=c=>c.t.filter(t=>lt.includes(t)).length; subs.sort((a,b)=>score(b)-score(a)||b.n.length-a.n.length);
    const top=score(subs[0]); if(subs.filter(c=>score(c)===top).length===1) return subs[0]; }
  return null;
}
function resyncPreview2026(){
  const row=db.prepare('SELECT csv, uploaded_at, filename FROM sheet2026_import WHERE id=1').get();
  if(!row) return { imported:false };
  const parsed=parseSchedule2026(row.csv);
  if(parsed.error) return { imported:true, error:parsed.error, uploadedAt:row.uploaded_at, filename:row.filename };
  const y='2026', lo=y+'-01-01', hi=y+'-12-31';
  const clients=db.prepare("SELECT id,name FROM clients WHERE deleted_at IS NULL").all().filter(c=>!RECON_EXCLUDE_CLIENT_IDS.has(c.id)).map(c=>({id:c.id,name:c.name,n:reconNorm(c.name),t:reconToks(c.name)})).filter(c=>c.n);
  const coaches=db.prepare("SELECT id,name FROM coaches").all();
  const coachByNorm={}; for(const c of coaches) coachByNorm[reconNorm(c.name)]=c;
  const assigned={}; for(const c of db.prepare("SELECT id,assigned_coach_id FROM clients").all()) assigned[c.id]=c.assigned_coach_id;
  // Surfaced so the preview shows, before Apply is ever clicked, which extra/carryover
  // items a departed/notice-given client would have get silently skipped (Apply never
  // creates new visits for them — see the apply route's comment for why).
  const clientActiveNow={}; for(const c of db.prepare("SELECT id,status,notice_given_date FROM clients").all()) clientActiveNow[c.id]=c.status==='active' && !c.notice_given_date;
  // group by (client|week), collapsing same-client same-week multi-coach to one
  const groups={}; const unmatched={};
  for(const v of parsed.visits){
    if(v.week<lo||v.week>hi) continue;
    const cl=reconMatch(v.label, clients);
    if(!cl) unmatched[v.label]=(unmatched[v.label]||0)+1;
    const key=(cl?('c'+cl.id):('n'+reconNorm(v.label)))+'|'+v.week;
    const g=groups[key]||(groups[key]={client:cl, label:v.label, week:v.week, coaches:[], carryover:false});
    g.coaches.push(v.coachName); if(v.carryover) g.carryover=true;
  }
  const doubles=[]; let coCollapsed=0; const perClient={};
  for(const k in groups){ const g=groups[k];
    if(g.coaches.length>1){ doubles.push({client:g.client?g.client.name:g.label, week:g.week, coaches:[...new Set(g.coaches)]}); coCollapsed+=g.coaches.length-1; }
    if(!g.client) continue;
    const matched=g.coaches.map(n=>coachByNorm[reconNorm(n)]).filter(Boolean);
    const credit=matched.find(c=>c.id===assigned[g.client.id]) || matched[0] || null;
    (perClient[g.client.id]=perClient[g.client.id]||{client:g.client.name, visits:[]}).visits.push({week:g.week, coachId:credit?credit.id:null, coach:credit?credit.name:(g.coaches[0]||'—'), carryover:g.carryover, coCount:g.coaches.length-1});
  }
  // Claimable slots = genuine cadence-generated visits, PLUS any extra/carryover visit
  // this same engine already created and got marked COMPLETE — a permanent historical
  // record that a re-uploaded sheet's matching entry should recognize as already
  // satisfied, not duplicate. A NOT-completed 'sheet-2026' visit stays excluded: it's a
  // synthetic placement, not a real slot, and letting it self-claim would mean the apply
  // step deletes-then-updates it and silently loses it (found in testing). Found live
  // 2026-08-25 on Suski Chevrolet Buick: a completed Carryover from an earlier apply run
  // sat right next to a second, incomplete Carryover for the identical date — because
  // carryover items never checked for an existing match before inserting a new one.
  const cyc=db.prepare("SELECT id,client_id,contract_id,program,cycle,due,completed,cal_week FROM visits WHERE due>=? AND due<=? AND (source IS NULL OR source!='sheet-2026' OR completed=1)").all(lo,hi);
  const cycByClient={}; for(const v of cyc){ (cycByClient[v.client_id]=cycByClient[v.client_id]||[]).push(v); }
  const dd=(a,b)=>Math.abs((Date.parse(a)-Date.parse(b))/864e5);
  const plan=[];
  for(const cid in perClient){ const pc=perClient[cid];
    const carry=pc.visits.filter(v=>v.carryover).sort((a,b)=>a.week.localeCompare(b.week));
    const normal=pc.visits.filter(v=>!v.carryover).sort((a,b)=>a.week.localeCompare(b.week));
    const cad=(cycByClient[cid]||[]).slice().sort((a,b)=>a.due.localeCompare(b.due));
    const claimed=new Array(cad.length).fill(false); const items=[];
    const tryMatch=(v)=>{ let bi=-1,bd=1e15; for(let i=0;i<cad.length;i++){if(claimed[i])continue;const d=dd(v.week,cad[i].due);if(d<bd){bd=d;bi=i;}} return bi; };
    for(const v of normal){ const bi=tryMatch(v);
      if(bi>=0){claimed[bi]=true;const cy=cad[bi];items.push({type:'place',week:v.week,coach:v.coach,coachId:v.coachId,coCount:v.coCount,cycle:cy.cycle,due:cy.due,visitId:cy.id,contractId:cy.contract_id,completed:!!cy.completed});}
      else items.push({type:'extra',week:v.week,coach:v.coach,coachId:v.coachId,coCount:v.coCount}); }
    for(const v of carry){ const bi=tryMatch(v);
      if(bi>=0){claimed[bi]=true;const cy=cad[bi];items.push({type:'place',week:v.week,coach:v.coach,coachId:v.coachId,coCount:v.coCount,cycle:cy.cycle,due:cy.due,visitId:cy.id,contractId:cy.contract_id,completed:!!cy.completed,wasCarryover:true});}
      else items.push({type:'carryover',week:v.week,coach:v.coach,coachId:v.coachId}); }
    for(let i=0;i<cad.length;i++) if(!claimed[i]) items.push({type:'unscheduled',cycle:cad[i].cycle,due:cad[i].due,visitId:cad[i].id});
    const clientIsActive = clientActiveNow[cid] !== false; // default true if somehow missing
    if(!clientIsActive) for(const it of items) if(it.type==='extra'||it.type==='carryover') it.willSkipInactive=true;
    plan.push({ clientId:+cid, client:pc.client, clientActive:clientIsActive, counts:{ place:items.filter(x=>x.type==='place').length, extra:items.filter(x=>x.type==='extra').length, carryover:items.filter(x=>x.type==='carryover').length, unscheduled:items.filter(x=>x.type==='unscheduled').length }, items });
  }
  plan.sort((a,b)=>a.client.localeCompare(b.client));
  const totals={place:0,extra:0,carryover:0,unscheduled:0};
  for(const p of plan){ for(const k in totals) totals[k]+=p.counts[k]; }
  const skippedInactiveNew = plan.reduce((n,p)=>n+p.items.filter(i=>i.willSkipInactive).length,0);
  const unmatchedCoaches=parsed.coachNames.filter(n=>!coachByNorm[reconNorm(n)]);
  return { imported:true, uploadedAt:row.uploaded_at, filename:row.filename,
    summary:{ ...totals, skippedInactiveNew, visitsAfterDedupe:totals.place+totals.extra+totals.carryover, matchedClients:plan.length,
      sameWeekDoubles:doubles.length, coVisitsCollapsed:coCollapsed, unmatchedLabelCount:Object.keys(unmatched).length, unmatchedCoaches },
    doubles: doubles.sort((a,b)=>a.client.localeCompare(b.client)), unmatchedLabels:Object.keys(unmatched).sort(), plan };
}
route('POST', /^\/api\/admin\/sheet-2026\/import$/, ['admin'], (req, res, m, body, user) => {
  const csv=String((body&&body.csv)||''); if(csv.length<50) return err(res, 400, 'That CSV looks empty.');
  const parsed=parseSchedule2026(csv);
  if(parsed.error) return err(res, 400, parsed.error);
  db.prepare(`INSERT INTO sheet2026_import(id,uploaded_at,filename,uploaded_by,csv) VALUES(1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET uploaded_at=excluded.uploaded_at, filename=excluded.filename, uploaded_by=excluded.uploaded_by, csv=excluded.csv`)
    .run(new Date().toISOString(), String((body&&body.filename)||'2026 schedule.csv'), user.email, csv);
  log(user.email, 'sheet2026.import', { filename: body&&body.filename, visitCells: parsed.visits.length, coaches: parsed.coachNames.length });
  send(res, 200, { ok:true, visitCells: parsed.visits.length, coaches: parsed.coachNames.length });
});
route('GET', /^\/api\/admin\/sheet-2026\/resync-preview$/, ['admin'], (req, res) => { send(res, 200, resyncPreview2026()); });
/* Apply the resync. Re-derives the plan server-side from the stored CSV (never trusts
 * the client), then, per Mike's 2026-08-24 constraint — "we can't just replace what's
 * on the calendar with written cards, they still need to be attached to visits that
 * are in the LID inventory alongside contracts that are attached to clients" — every
 * result is a properly linked `visits` row (client_id + contract_id), never a bare
 * calendar block. This supersedes the older per-block sheet-recon-2026 apply, which
 * (before the same-week multi-coach dedupe rule existed) could plant a placement or an
 * extra/carryover visit that's now known to be wrong (e.g. Johnson City Acura's
 * double-booked 7/6 cycle). To fully re-reconcile rather than layer on top of that
 * earlier, sometimes-wrong state, for every client the CSV covers this:
 *  1. Deletes that client's not-completed visits with source='sheet-2026' (extras/
 *     carryovers this same engine created previously) — they'll be recreated only if
 *     the corrected plan still calls for them.
 *  2. Clears cal_week/cal_coach on that client's not-completed, non-'sheet-2026'
 *     cadence-cycle visits due in 2026 — undoing stale/duplicate placements — before
 *     re-placing them fresh per the corrected plan.
 *  3. PLACE: sets cal_week/cal_coach on the matched cadence-cycle visit (place only —
 *     never auto-completes; a past-week placement surfaces on the "Confirm completed"
 *     to-do same as always).
 *  4. EXTRA / CARRYOVER: inserts a new visit row on the client's EXISTING contract
 *     (never a new contract), placed on the sheet week/coach, source='sheet-2026'.
 *  5. UNSCHEDULED cadence cycles and UNMATCHED labels are left untouched.
 * Completed visits are never modified or deleted. Re-running this with the same CSV
 * converges to the same state (idempotent) — safe to re-apply any time the sheet is
 * re-uploaded. All in one transaction. */
route('POST', /^\/api\/admin\/sheet-2026\/apply$/, ['admin'], (req, res, m, body, user) => {
  const recon = resyncPreview2026();
  if(!recon.imported) return err(res, 400, 'No 2026 schedule CSV has been imported yet.');
  if(recon.error) return err(res, 400, recon.error);
  const coachTeam = {}; for(const c of db.prepare('SELECT id,team FROM coaches').all()) coachTeam[c.id]=c.team;
  const clientTeam = {}; for(const r of db.prepare("SELECT client_id, team FROM visits WHERE team IS NOT NULL AND team!='' GROUP BY client_id").all()) clientTeam[r.client_id]=r.team;
  // Never create a NEW visit (extra/carryover) for a client who has departed or given
  // notice — confirmed 2026-08-24 in a pre-apply audit: the live sheet still carries
  // extra/carryover cells for several since-cancelled/inactive M.A.G. stores, two with
  // FUTURE 2026 weeks, which would have resurrected them with upcoming scheduled work —
  // the same class of bug as the rolling-schedule notice-given fix earlier this session.
  // PLACE items are unaffected: they only correct cal_week/cal_coach on a visit row that
  // already exists, which is safe (accurate history) even for a departed client.
  const clientActive = {}; for(const c of db.prepare("SELECT id,status,notice_given_date FROM clients").all()) clientActive[c.id] = c.status==='active' && !c.notice_given_date;
  const contractsByClient = {};
  for(const c of db.prepare("SELECT id,client_id,program,status FROM contracts WHERE archived_at IS NULL").all()){ (contractsByClient[c.client_id]=contractsByClient[c.client_id]||[]).push(c); }
  const clearStaleExtra = db.prepare("DELETE FROM visits WHERE client_id=? AND source='sheet-2026' AND completed=0");
  const clearStalePlacement = db.prepare("SELECT id FROM visits WHERE client_id=? AND (source IS NULL OR source!='sheet-2026') AND completed=0 AND due>='2026-01-01' AND due<='2026-12-31' AND cal_week IS NOT NULL");
  const unplace = db.prepare('UPDATE visits SET cal_week=NULL, cal_coach=NULL WHERE id=?');
  const upd = db.prepare('UPDATE visits SET cal_week=?, cal_coach=? WHERE id=?');
  const insVisit = db.prepare(`INSERT INTO visits(client,program,cycle,due,team,source,sold,client_id,contract_id,cal_week,cal_coach)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const todayS = new Date().toISOString().slice(0,10);
  let removedStale=0, cleared=0, placed=0, created=0, skipped=0;
  db.exec('BEGIN');
  try{
    for(const p of recon.plan){
      removedStale += clearStaleExtra.run(p.clientId).changes;
      for(const row of clearStalePlacement.all(p.clientId)){ unplace.run(row.id); cleared++; }
      // An extra/carryover visit is happening NOW — it belongs on the client's currently
      // ACTIVE contract, never a completed/closed one, even if an older completed
      // contract happens to be what a 'place' item's cadence cycle is on (found in
      // testing: Johnson City Acura has both a completed 2025 contract and an active
      // 2026 one — a naive "first place item's contract" pick landed a real 2026 extra
      // visit on the completed contract). Fall back to a place item's contract, then
      // any contract, only when the client has no active one.
      const placeContract = (p.items.find(i=>i.type==='place'&&i.contractId)||{}).contractId;
      const cons = contractsByClient[p.clientId]||[];
      const activeCon = cons.filter(c=>c.status==='active').sort((a,b)=>a.id-b.id)[0];
      const primary = (activeCon||{}).id || placeContract || (cons[0]||{}).id;
      const primCon = cons.find(c=>c.id===primary) || {};
      for(const it of p.items){
        if(it.type==='place'){
          upd.run(it.week, it.coachId, it.visitId); placed++;
        } else if(it.type==='extra' || it.type==='carryover'){
          if(!primary || !clientActive[p.clientId]){ skipped++; continue; }
          const cyc = it.type==='carryover' ? 'Carryover' : 'Extra visit';
          const team = clientTeam[p.clientId] || coachTeam[it.coachId] || null;
          insVisit.run(p.client, primCon.program||'', cyc, it.week, team, 'sheet-2026', todayS, p.clientId, primary, it.week, it.coachId);
          created++;
        }
      }
    }
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, 'Apply failed: ' + e.message); }
  log(user.email, 'admin.sheet_2026_apply', { placed, created, cleared, removedStale, skipped });
  send(res, 200, { ok:true, placed, created, cleared, removedStale, skipped });
});

/* Archive-to-system handoff gap, found 2026-08-23 alongside Cowboy Chevrolet GMC
 * and Bowman Chevrolet of Clinton: some completed visits imported from the sheet
 * were never linked to a contract_id. Every contract-scoped feature (rolling
 * schedule, Regenerate, the duplicate finder above) reads history by contract_id,
 * so to all of them these contracts look like they have zero history — which is
 * exactly how Bowman got 4 duplicate visits recreated from scratch, and exactly
 * why the duplicate finder above missed it (its join requires v2.contract_id to
 * match, and the real completed originals have contract_id = NULL).
 *
 * Read-only. For each orphaned completed visit, proposes which contract it
 * belongs to: 'high' confidence when the client has exactly one contract whose
 * program matches; 'ambiguous' when the client has more than one contract with
 * a matching program (needs a human to pick); 'none' when no contract on that
 * client has a matching program at all (needs a human to look directly). Nothing
 * gets linked until a human approves — see the (not-yet-built) apply step. */
function findOrphanedVisits(){
  const orphans = db.prepare(`
    SELECT id, client_id, client, program, cycle, due, completed, sold, source
    FROM visits WHERE contract_id IS NULL
    ORDER BY client_id, due
  `).all();
  const contractsByClient = {};
  const getContracts = (clientId) => contractsByClient[clientId] ??=
    db.prepare('SELECT id, program, status, start_date, keap_subscription_id FROM contracts WHERE client_id=?').all(clientId);
  return orphans.map(v => {
    const contracts = getContracts(v.client_id);
    const sameProgram = contracts.filter(c => c.program === v.program);
    let confidence, candidateContractId, reason;
    if(sameProgram.length === 1){
      confidence = 'high'; candidateContractId = sameProgram[0].id;
      reason = `Only contract #${sameProgram[0].id} on this client is ${v.program}.`;
    } else if(sameProgram.length > 1){
      confidence = 'ambiguous'; candidateContractId = null;
      reason = `${sameProgram.length} contracts on this client are ${v.program} (#${sameProgram.map(c=>c.id).join(', #')}) — needs a human pick.`;
    } else if(contracts.length === 0){
      confidence = 'none'; candidateContractId = null;
      reason = `This client has no contracts at all yet.`;
    } else {
      confidence = 'none'; candidateContractId = null;
      reason = `No contract on this client is program "${v.program}" (has: ${contracts.map(c=>`#${c.id} ${c.program}`).join(', ')}).`;
    }
    return {
      visitId: v.id, clientId: v.client_id, client: v.client, program: v.program,
      cycle: v.cycle, due: v.due, completed: !!v.completed, source: v.source,
      confidence, candidateContractId,
      candidates: sameProgram.map(c => c.id), reason,
    };
  });
}
/* Dashboard endpoint for non-admins: returns count of orphaned visits by confidence level */
route('GET', /^\/api\/orphaned-visits$/, ['admin','lead','sales','coach'], (req, res) => {
  const rows = findOrphanedVisits();
  const byConfidence = { high: 0, ambiguous: 0, none: 0 };
  for(const r of rows) byConfidence[r.confidence]++;
  send(res, 200, { count: rows.length, byConfidence });
});
route('GET', /^\/api\/admin\/orphaned-visits-audit$/, ['admin'], (req, res) => {
  const rows = findOrphanedVisits();
  const byConfidence = { high: 0, ambiguous: 0, none: 0 };
  for(const r of rows) byConfidence[r.confidence]++;
  send(res, 200, { count: rows.length, byConfidence, rows });
});

/* Apply step for the orphaned-visit audit above. Links ONLY 'high'-confidence
 * orphans (the client has exactly one contract whose program matches the visit's)
 * onto that contract by setting contract_id. Never touches 'ambiguous' or 'none'
 * orphans — those need a human to pick. The candidate contract is recomputed here
 * server-side via findOrphanedVisits(), so the caller can never supply an arbitrary
 * contract id; the request only chooses WHICH high-confidence orphans to link.
 * Idempotent and safe to re-run: findOrphanedVisits() only returns visits with
 * contract_id IS NULL, and the UPDATE is additionally guarded by contract_id IS NULL.
 * Optional body: {visitIds:[...]} restricts the action to those visit ids (each still
 * linked only if it classifies 'high'); {dryRun:true} returns exactly what WOULD be
 * linked without writing anything. */
route('POST', /^\/api\/admin\/orphaned-visits\/apply$/, ['admin'], (req, res, m, body, user) => {
  const rows = findOrphanedVisits();
  const only = Array.isArray(body && body.visitIds) ? new Set(body.visitIds.map(Number)) : null;
  const toLink = [], skipped = [];
  for(const r of rows){
    if(only && !only.has(r.visitId)) continue;
    if(r.confidence === 'high' && r.candidateContractId){
      toLink.push(r);
    } else {
      skipped.push({ visitId: r.visitId, confidence: r.confidence, reason: r.reason });
    }
  }
  const preview = toLink.map(r => ({ visitId: r.visitId, client: r.client, program: r.program, cycle: r.cycle, due: r.due, contractId: r.candidateContractId }));
  if(body && body.dryRun){
    return send(res, 200, { ok: true, dryRun: true, wouldLinkCount: preview.length, skippedCount: skipped.length, wouldLink: preview, skipped });
  }
  const link = db.prepare('UPDATE visits SET contract_id=? WHERE id=? AND contract_id IS NULL');
  const linked = [];
  db.exec('BEGIN');
  try{
    for(const r of toLink){
      const changes = link.run(r.candidateContractId, r.visitId).changes;
      if(changes === 1) linked.push({ visitId: r.visitId, client: r.client, program: r.program, cycle: r.cycle, contractId: r.candidateContractId });
      else skipped.push({ visitId: r.visitId, confidence: 'high', reason: 'already linked at write time (no change)' });
    }
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, 'Link failed: ' + e.message); }
  log(user.email, 'admin.orphaned_visits_link', { linkedCount: linked.length, linked });
  send(res, 200, { ok: true, linkedCount: linked.length, skippedCount: skipped.length, linked, skipped });
});

/* Split-contract finder, found 2026-08-23 while checking Keap sync on clients that
 * DO match the archive: a client's real, current visit cycle is sitting on one
 * active contract (usually no keap_subscription_id, no price — this is the sheet-
 * imported "system of record" for the schedule), while a SEPARATE active contract
 * on the same client holds the actual Keap subscription link and price, with only
 * 0-1 visits attached. Same root cause as the orphaned-visit gap above: the archive
 * and the Keap-driven billing record were never reconciled into one contract row.
 * This matters more than the orphaned-visit gap because Keap webhooks update a
 * contract by keap_subscription_id — so a price/cadence change from Keap lands on
 * the near-empty contract, not the one with the real schedule, and anything that
 * reads "this contract's history" (rolling schedule, Regenerate) would see almost
 * nothing there and risk recreating a duplicate schedule from scratch.
 *
 * Read-only. For each client with 2+ active contracts, proposes a primary (the one
 * with the most visits already attached — ties broken toward whichever already has
 * a keap_subscription_id) and lists what would need to move onto it from each
 * other active contract on the client: its keap_subscription_id, price, and any
 * visits. Nothing is merged until a human approves — no apply step exists yet. */
function findContractSplits(){
  const contracts = db.prepare(`
    SELECT c.*, cl.name AS client_name FROM contracts c
    JOIN clients cl ON cl.id = c.client_id
    WHERE c.status = 'active'
    ORDER BY c.client_id
  `).all();
  const byClient = {};
  for(const c of contracts) (byClient[c.client_id] ??= []).push(c);
  const visitCount = db.prepare('SELECT COUNT(*) n FROM visits WHERE contract_id=?');
  const results = [];
  for(const [clientId, cs] of Object.entries(byClient)){
    if(cs.length < 2) continue;
    const withVisits = cs.map(c => ({ ...c, visits: visitCount.get(c.id).n }));
    const primary = withVisits.slice().sort((a, b) =>
      (b.visits - a.visits) || ((b.keap_subscription_id ? 1 : 0) - (a.keap_subscription_id ? 1 : 0)) || (a.id - b.id)
    )[0];
    const others = withVisits.filter(c => c.id !== primary.id);
    results.push({
      clientId: +clientId, client: cs[0].client_name,
      primary: { contractId: primary.id, program: primary.program, price: primary.price, keapSubscriptionId: primary.keap_subscription_id || null, visits: primary.visits },
      moveFrom: others.map(o => ({
        contractId: o.id, program: o.program, price: o.price, keapSubscriptionId: o.keap_subscription_id || null, visits: o.visits,
        wouldMove: [
          o.keap_subscription_id && !primary.keap_subscription_id ? `keap subscription ${o.keap_subscription_id}` : null,
          o.price != null && primary.price == null ? `price $${o.price}` : null,
          o.visits > 0 ? `${o.visits} visit(s)` : null,
        ].filter(Boolean),
      })),
    });
  }
  return results;
}
route('GET', /^\/api\/admin\/contract-splits-audit$/, ['admin'], (req, res) => {
  const rows = findContractSplits();
  send(res, 200, { count: rows.length, rows });
});

/* Actually merges a split: folds one or more "secondary" active contracts into
 * one "primary" active contract on the same client. Confirmed against real cases
 * 2026-08-23 (Mike): Tinney Chevrolet GMC's split ties to a CANCELLED Keap
 * subscription (handle via Resync/Link to Keap, not this merge — the cancelled
 * status needs to surface, not get papered over); Cox Chevrolet's "secondary" is
 * a genuinely separate Coaching Only subscription ("SUB - Chris Collins Signature
 * Coaching Program"), not a duplicate at all; Toyota of Ann Arbor is a real
 * mid-cycle program-change-plus-billing-credit situation that needs Mike's manual
 * input, not automated merging. This function does not filter those out itself —
 * the caller decides which clients to actually merge.
 *
 * What it does, per client:
 *  - Every visit on every secondary contract moves onto the primary contract.
 *  - A COMPLETED visit's cycle label is never touched — it's the ground-truth
 *    archive history.
 *  - A NOT-completed visit's cycle label IS recomputed, in due-date order,
 *    continuing the wrap (1..n) from whatever the last completed cycle was —
 *    same logic as the rolling schedule generator's anchor detection — so the
 *    merged contract's history reads as one coherent, correctly-numbered cycle
 *    instead of two contracts each independently numbering from "1". Due dates
 *    and calendar placement (cal_week) are never changed, only the label.
 *  - If two not-completed visits land within 45 days of each other after the
 *    merge (a real duplicate, not just the next cycle), only one survives —
 *    preferring whichever is already on the calendar — and the other is deleted.
 *  - The secondary's keap_subscription_id/price/first_pay_date move onto the
 *    primary only where the primary doesn't already have one.
 *  - The secondary contract is then set to status='completed' (contracts.status
 *    has no "merged" value to use instead) with merged_into_contract_id/merged_at
 *    stamped, so it's never mistaken for a still-open contract again but the row
 *    survives for audit trail. */
function planContractMerge(clientId, primaryId, secondaryIds){
  const primary = db.prepare('SELECT * FROM contracts WHERE id=? AND client_id=?').get(primaryId, clientId);
  if(!primary) throw new Error(`Contract #${primaryId} not found on client #${clientId}`);
  if(primary.merged_into_contract_id) throw new Error(`Contract #${primary.id} was already merged into #${primary.merged_into_contract_id} — pick that one as primary instead.`);
  const secondaries = secondaryIds.map(id => {
    const c = db.prepare('SELECT * FROM contracts WHERE id=? AND client_id=?').get(id, clientId);
    if(!c) throw new Error(`Contract #${id} not found on client #${clientId}`);
    if(c.merged_into_contract_id) throw new Error(`Contract #${id} was already merged into #${c.merged_into_contract_id} — nothing left to move.`);
    return c;
  });
  const n = +primary.visits || 0;
  const iv = INTERVAL[primary.program] ?? 3;
  const allIds = [primary.id, ...secondaries.map(s => s.id)];
  const visits = db.prepare(`SELECT * FROM visits WHERE contract_id IN (${allIds.map(()=>'?').join(',')})`).all(...allIds);
  const completed = visits.filter(v => v.completed).sort((a,b) => (a.due||'').localeCompare(b.due||''));
  const notCompleted = visits.filter(v => !v.completed).sort((a,b) => (a.due||'').localeCompare(b.due||''));

  // dedupe not-completed visits that land within 45 days of each other
  const kept = [];
  const dropped = [];
  for(const v of notCompleted){
    const near = kept.find(k => k.due && v.due && Math.abs((new Date(k.due) - new Date(v.due)) / 864e5) <= 45);
    if(near){
      // prefer whichever is already on the calendar; tie-break lower id
      const loser = (near.cal_week ? v : (v.cal_week ? near : (near.id <= v.id ? v : near)));
      const winner = loser === v ? near : v;
      if(loser === near){ kept.splice(kept.indexOf(near), 1); kept.push(winner); }
      dropped.push(loser);
    } else {
      kept.push(v);
    }
  }
  kept.sort((a,b) => (a.due||'').localeCompare(b.due||''));

  // relabel kept not-completed visits, continuing the wrap from the last completed cycle.
  // Exception: if the last completed visit's own label implies a DIFFERENT cycle-size
  // than the primary contract's current one, that's a real program/cadence change (e.g.
  // Quarterly -> Bi-Annual), and per business rule "the day they change their subscription
  // frequency is the day we calculate their new cycle" — so restart at 1 of new_n rather
  // than continuing the old modulus.
  let nextK = 1;
  let cadenceChanged = false;
  if(completed.length){
    const last = completed[completed.length - 1];
    const parsed = /^(\d+)\s*of\s*(\d+)/i.exec(last.cycle || '');
    const k = parsed ? +parsed[1] : n;
    const lastN = parsed ? +parsed[2] : n;
    cadenceChanged = n && lastN && lastN !== n;
    nextK = cadenceChanged ? 1 : (n ? (k % n) + 1 : k + 1);
  }
  const relabeled = kept.map(v => {
    const newCycle = n ? `${nextK} of ${n}` : v.cycle;
    nextK = n ? (nextK % n) + 1 : nextK + 1;
    return { ...v, newCycle };
  });

  const keapMove = !primary.keap_subscription_id && secondaries.find(s => s.keap_subscription_id) || null;
  const priceMove = (primary.price == null) && secondaries.find(s => s.price != null) || null;
  const firstPayMove = !primary.first_pay_date && secondaries.find(s => s.first_pay_date) || null;

  return {
    clientId, primaryId: primary.id, secondaryIds: secondaries.map(s => s.id),
    cadenceChanged,
    keapMove: keapMove ? { fromContractId: keapMove.id, keapSubscriptionId: keapMove.keap_subscription_id } : null,
    priceMove: priceMove ? { fromContractId: priceMove.id, price: priceMove.price } : null,
    firstPayMove: firstPayMove ? { fromContractId: firstPayMove.id, firstPayDate: firstPayMove.first_pay_date } : null,
    completed: completed.map(v => ({ id: v.id, cycle: v.cycle, due: v.due, fromContractId: v.contract_id })),
    relabeled: relabeled.map(v => ({ id: v.id, oldCycle: v.cycle, newCycle: v.newCycle, due: v.due, fromContractId: v.contract_id, onCalendar: !!v.cal_week })),
    dropped: dropped.map(v => ({ id: v.id, cycle: v.cycle, due: v.due, fromContractId: v.contract_id })),
  };
}
function applyContractMerge(plan, actorEmail){
  const moveVisit = db.prepare('UPDATE visits SET contract_id=? WHERE id=?');
  const relabelVisit = db.prepare('UPDATE visits SET contract_id=?, cycle=? WHERE id=?');
  const deleteVisit = db.prepare('DELETE FROM visits WHERE id=?');
  for(const v of plan.completed) moveVisit.run(plan.primaryId, v.id);
  for(const v of plan.relabeled) relabelVisit.run(plan.primaryId, v.newCycle, v.id);
  for(const v of plan.dropped) deleteVisit.run(v.id);
  const sets = [], vals = [];
  if(plan.keapMove){ sets.push('keap_subscription_id=?'); vals.push(plan.keapMove.keapSubscriptionId); }
  if(plan.priceMove){ sets.push('price=?'); vals.push(plan.priceMove.price); }
  if(plan.firstPayMove){ sets.push('first_pay_date=?'); vals.push(plan.firstPayMove.firstPayDate); }
  if(sets.length) db.prepare(`UPDATE contracts SET ${sets.join(', ')} WHERE id=?`).run(...vals, plan.primaryId);
  const now = new Date().toISOString();
  for(const secId of plan.secondaryIds){
    db.prepare(`UPDATE contracts SET status='completed', merged_into_contract_id=?, merged_at=?, keap_subscription_id=NULL WHERE id=?`)
      .run(plan.primaryId, now, secId);
  }
  log(actorEmail, 'admin.contract_merge', plan);
}
route('POST', /^\/api\/admin\/contract-splits\/preview$/, ['admin'], (req, res, m, body) => {
  try{
    const plan = planContractMerge(body.clientId, body.primaryId, body.secondaryIds || []);
    send(res, 200, plan);
  }catch(e){ err(res, 400, e.message); }
});
route('POST', /^\/api\/admin\/contract-splits\/apply$/, ['admin'], (req, res, m, body, user) => {
  try{
    const plan = planContractMerge(body.clientId, body.primaryId, body.secondaryIds || []);
    applyContractMerge(plan, user.email);
    send(res, 200, { ok: true, plan });
  }catch(e){ err(res, 400, e.message); }
});

/* ----- Keap webhook diagnostics (admin only) -----
   Two separate questions when "I added a store in Keap and it never showed up":
   1. Did ANYTHING from Keap ever reach this app? (raw keap_events — every inbound
      hit, whether we acted on it or not, is logged here regardless of event type.)
   2. Is Keap's hook subscription for subscription.add/edit/delete actually registered
      and Verified against this app's URL right now? (live GET /v1/hooks call.) */
route('GET', /^\/api\/admin\/keap-events$/, ['admin'], (req, res) => {
  send(res, 200, db.prepare('SELECT * FROM keap_events ORDER BY id DESC LIMIT 100').all());
});
route('POST', /^\/api\/admin\/keap-events\/(\d+)\/reprocess$/, ['admin'], async (req, res, m, body, user) => {
  const row = db.prepare('SELECT * FROM keap_events WHERE id=?').get(+m[1]);
  if(!row) return err(res, 404, 'not found');
  let evt; try{ evt = JSON.parse(row.raw || '{}'); }catch(e){ return err(res, 400, 'stored event is not valid JSON'); }
  const eventKey = evt.event_key || evt.eventKey || row.event_key;
  const objectId = extractKeapObjectId(evt);
  if(!objectId) return err(res, 400, 'could not extract an object id from this event’s raw payload');
  try{
    let result = null;
    if(eventKey === 'subscription.add') result = await onSubscriptionAdd(objectId, { force: true });
    else if(eventKey === 'subscription.edit' || eventKey === 'subscription.delete') result = await onSubscriptionChange(objectId, eventKey, { source: 'admin.reprocess' });
    else return err(res, 400, `don't know how to reprocess event type "${eventKey}"`);
    db.prepare('UPDATE keap_events SET object_id=? WHERE id=?').run(String(objectId), row.id);
    recordKeapEventOutcome(row.id, result);
    log(user.email, 'keap_event.reprocess', { id: row.id, eventKey, objectId, result });
    send(res, 200, { ok: true, result });
  }catch(e){ err(res, 500, String(e && e.message || e)); }
});
route('GET', /^\/api\/admin\/keap-hooks-status$/, ['admin'], async (req, res) => {
  if(!KEAP_TOKEN) return err(res, 400, 'KEAP_TOKEN is not configured on this server — cannot check hook status.');
  try{
    const r = await keapGet('/v1/hooks');
    if(!r.ok) return err(res, 502, `Keap returned status ${r.status} for GET /v1/hooks`);
    const hooks = (r.json && (r.json.hooks || r.json)) || [];
    send(res, 200, { hooks: Array.isArray(hooks) ? hooks : [] });
  }catch(e){ err(res, 500, String(e && e.message || e)); }
});

/* ----- revenue history ----- */
route('GET', /^\/api\/revenue-history$/, ['admin','lead'], (req, res) => {
  send(res, 200, db.prepare('SELECT * FROM revenue_snapshots ORDER BY date DESC LIMIT 180').all());
});

/* ----- backups + nightly maintenance (admin can also trigger by hand) ----- */
const ADMIN_EMAILS = () => ['mike@chriscollinsinc.com'];

/* Consistent, WAL-safe snapshot of the live database.
   The old approach read coach.db straight off disk — but in WAL mode every committed
   write sits in coach.db-wal until SQLite checkpoints (~4 MB of WAL by default), so
   on a low-traffic app that raw copy could lag the real data by days. VACUUM INTO
   writes a complete standalone copy that includes everything in the WAL, and we open
   that copy read-only and run integrity_check before trusting it. Returns the gzipped
   bytes plus the check result; throws on any failure so callers report it instead of
   shipping a bad file. */
function snapshotDatabase(){
  const { DatabaseSync } = require('node:sqlite');
  const tmp = path.join(path.dirname(DB_PATH), `.backup-${process.pid}-${Date.now()}.db`);
  try{
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const check = new DatabaseSync(tmp, { readOnly: true });
    let integrity, rows;
    try{
      integrity = check.prepare('PRAGMA integrity_check').get();
      rows = {
        visits: check.prepare('SELECT COUNT(*) c FROM visits').get().c,
        clients: check.prepare('SELECT COUNT(*) c FROM clients').get().c,
        audit_latest: (check.prepare('SELECT MAX(ts) t FROM audit').get() || {}).t || null,
      };
    } finally { check.close(); }
    const verdict = integrity && (integrity.integrity_check || Object.values(integrity)[0]);
    if(verdict !== 'ok') throw new Error('integrity_check failed on snapshot: ' + verdict);
    const raw = fs.readFileSync(tmp);
    return { gz: zlib.gzipSync(raw), rawBytes: raw.length, integrity: 'ok', rows };
  } finally {
    try{ fs.unlinkSync(tmp); }catch(_){}
  }
}

async function takeBackupAndEmail(actorEmail){
  const admins = ADMIN_EMAILS();
  if(!admins.length) return { ok: false, error: 'No active admin users to send the backup to.' };
  let snap;
  try{ snap = snapshotDatabase(); }
  catch(e){ log(actorEmail, 'backup.failed', { error: e.message }); return { ok: false, error: 'Could not snapshot database: ' + e.message }; }
  const gz = snap.gz;
  const dateStr = new Date().toISOString().slice(0, 10);
  const results = [];
  for(const to of admins){
    try{
      await sendMail({
        to, subject: `Coach Fulfillment System — DB backup (${dateStr})`,
        text: `Attached is a full, verified backup of the Coach Fulfillment System database as of ${new Date().toISOString()}.\n\nIntegrity check: ok · ${snap.rows.clients} clients · ${snap.rows.visits} visits · latest audit entry ${snap.rows.audit_latest || 'n/a'}\n\nTo restore: gunzip the attachment, replace the running server's database file (see README for the exact path), delete any leftover .db-wal / .db-shm files beside it, then restart the app.\n\nTriggered by: ${actorEmail}`,
        attachments: [{ filename: `coach-fulfillment-backup-${dateStr}.db.gz`, content: gz, contentType: 'application/gzip' }],
      });
      results.push({ to, ok: true });
    }catch(e){ results.push({ to, ok: false, error: e.message }); }
  }
  const anyOk = results.some(r => r.ok);
  if(anyOk) setMeta('last_backup_at', new Date().toISOString());
  log(actorEmail, 'backup.sent', { sizeBytes: gz.length, rawBytes: snap.rawBytes, integrity: snap.integrity, rows: snap.rows, results });
  return { ok: anyOk, sizeBytes: gz.length, integrity: snap.integrity, rows: snap.rows, results };
}
route('POST', /^\/api\/admin\/backup-now$/, ['admin'], (req, res, m, body, user) => {
  takeBackupAndEmail(user.email)
    .then(r => send(res, 200, r))
    .catch(e => err(res, 500, 'Backup failed: ' + e.message));
});
/* Direct download — a second, independent recovery path that doesn't depend on
   email deliverability (spam filters, a wrong/missing GMAIL_APP_PASSWORD, etc).
   Same verified VACUUM INTO snapshot the emailed backup uses, gzipped, streamed straight down. */
route('GET', /^\/api\/admin\/backup-download$/, ['admin'], (req, res, m, body, user) => {
  let snap;
  try{ snap = snapshotDatabase(); }
  catch(e){ log(user.email, 'backup.failed', { error: e.message, via: 'download' }); return err(res, 500, 'Could not snapshot database: ' + e.message); }
  const gz = snap.gz;
  const dateStr = new Date().toISOString().slice(0, 10);
  log(user.email, 'backup.downloaded', { sizeBytes: gz.length, rawBytes: snap.rawBytes, integrity: snap.integrity, rows: snap.rows });
  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="coach-fulfillment-backup-${dateStr}.db.gz"`,
    'Content-Length': gz.length,
  });
  res.end(gz);
});
route('GET', /^\/api\/admin\/backup-status$/, ['admin'], (req, res, m, body, user) => {
  send(res, 200, { lastBackupAt: getMeta('last_backup_at') || null, dbPath: DB_PATH });
});

/* Soft-deleted clients older than this are purged for real — cascades through
   their notes/visits/contracts/snapshots. Runs nightly; never runs on-demand
   from a route, since there's no undo past this point. */
function purgeOldSoftDeletes(){
  const cutoff = new Date(Date.now() - 30*24*60*60*1000).toISOString();
  const rows = db.prepare('SELECT id, name FROM clients WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(cutoff);
  for(const r of rows){
    db.prepare('UPDATE pending_clients SET resolved_client_id=NULL WHERE resolved_client_id=?').run(r.id);
    db.prepare('DELETE FROM client_notes WHERE client_id=?').run(r.id);
    db.prepare('DELETE FROM visits WHERE client_id=?').run(r.id);
    db.prepare('DELETE FROM contracts WHERE client_id=?').run(r.id);
    db.prepare('DELETE FROM client_month_snapshots WHERE client_id=?').run(r.id);
    db.prepare('DELETE FROM clients WHERE id=?').run(r.id);
    log('system', 'client.purge', { clientId: r.id, name: r.name });
  }
  return { purged: rows.length };
}

function recordRevenueSnapshot(){
  const today = new Date().toISOString().slice(0, 10);
  const totalRevenue = db.prepare("SELECT COALESCE(SUM(price),0) t FROM contracts WHERE status='active'").get().t;
  const activeClients = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active' AND deleted_at IS NULL").get().c;
  const keapLinked = db.prepare("SELECT COUNT(*) c FROM contracts WHERE status='active' AND keap_subscription_id IS NOT NULL AND keap_subscription_id != ''").get().c;
  db.prepare(`INSERT INTO revenue_snapshots(date,total_revenue,active_clients,keap_linked_contracts,created) VALUES(?,?,?,?,?)
    ON CONFLICT(date) DO UPDATE SET total_revenue=excluded.total_revenue, active_clients=excluded.active_clients, keap_linked_contracts=excluded.keap_linked_contracts`)
    .run(today, totalRevenue, activeClients, keapLinked, new Date().toISOString());
  return { totalRevenue, activeClients, keapLinked };
}

/* Record today's health per client and report movement against the previous
   snapshot — "who dropped a tier" is the digest line leads actually act on. */
const HEALTH_RANK = { on_track: 0, behind: 1, at_risk: 2, inactive: -1 };
function snapshotClientHealth(){
  const today = new Date().toISOString().slice(0,10);
  const map = computeHealthMap();
  const prevDate = db.prepare('SELECT MAX(date) d FROM client_health_log WHERE date < ?').get(today).d;
  const prev = prevDate ? Object.fromEntries(db.prepare('SELECT client_id, level FROM client_health_log WHERE date=?').all(prevDate).map(r=>[r.client_id, r.level])) : {};
  const names = Object.fromEntries(db.prepare('SELECT id, name FROM clients WHERE deleted_at IS NULL').all().map(r=>[r.id, r.name]));
  const dropped = [], improved = [];
  for(const [id, level] of Object.entries(map)){
    const was = prev[id];
    if(!was || was === level || level === 'inactive' || was === 'inactive') continue;
    if(HEALTH_RANK[level] > HEALTH_RANK[was]) dropped.push(`${names[id] || id}: ${was.replace('_',' ')} → ${level.replace('_',' ')}`);
    else improved.push(`${names[id] || id}: ${was.replace('_',' ')} → ${level.replace('_',' ')}`);
  }
  const ins = db.prepare('INSERT INTO client_health_log(date, client_id, level) VALUES(?,?,?) ON CONFLICT(date, client_id) DO UPDATE SET level=excluded.level');
  for(const [id, level] of Object.entries(map)) ins.run(today, +id, level);
  // Keep 90 days of history — enough for trend questions without unbounded growth
  db.prepare('DELETE FROM client_health_log WHERE date < ?').run(new Date(Date.now()-90*24*60*60*1000).toISOString().slice(0,10));
  const counts = {};
  for(const level of Object.values(map)) counts[level] = (counts[level] || 0) + 1;
  return { counts, dropped, improved, comparedTo: prevDate || null };
}

/* ---------- rolling schedule generator ----------
 * Confirmed with Mike 2026-08-21 (against the Coach Master File — Bowman
 * Chevrolet of Clinton was the case that surfaced this): a contract's "k of n"
 * cycle is not a one-time batch — it repeats forever at the program's cadence,
 * wrapping back to "1 of n" every n visits, until the client cancels or the
 * program changes. Nothing in the app was keeping that repetition going once the
 * most recently generated batch ran out, so a long-lived contract's visits would
 * just silently stop appearing (Bowman Chevrolet had nothing past Dec 2025).
 * This keeps a rolling rollingHorizon()-out window of future visits populated for
 * every active, fixed-cadence contract — "visits for a calendar year should be
 * visible from today's date," per Mike's own framing. Purely additive: it reads
 * whatever the contract's own most recent visit already is (completed or not)
 * and only ever adds visits past that point, at the program's interval, wrapping
 * the cycle counter — never deletes or edits an existing row, so it's safe to run
 * unattended every night. It intentionally doesn't know or care about program
 * CHANGE history — once the reanchor-on-Keap-cadence-change feature exists (the
 * next phase), this will just keep counting forward from whatever fresh anchor
 * that produces, the same as it does today from a plain completed visit. */
/* Horizon: every active contract always has visits through Dec 31 of NEXT calendar
 * year (per Mike, 2026-09-14): in 2026 the whole of 2027 is visible; on Jan 1 2027
 * the nightly run extends everyone through 2028. */
const rollingHorizon = () => `${new Date().getFullYear() + 1}-12-31`;
/* dryRun:true computes the exact same list without writing anything — used both
 * by the preview endpoint (so this can be reviewed before it ever touches real
 * data or a coach's in-progress manual audit) and by the nightly job itself,
 * which currently runs in dry-run/report-only mode until Mike has reviewed a
 * real preview and explicitly turns on auto-apply — see runNightlyMaintenance. */
function extendRollingSchedule(contract, opts = {}){
  const dryRun = !!opts.dryRun;
  const n = +contract.visits;
  const iv = INTERVAL[contract.program] ?? 0;
  // Coaching Only (visits=0), LID (Purchase) (iv=0, genuinely one-and-done), or
  // any contract with an unrecognized/blank program — nothing to repeat.
  if(!Number.isFinite(n) || n <= 0 || !iv) return { created: 0, visits: [] };

  // The blueprint is the LATEST visit on the contract by due date (completed or not):
  // the next visit is one interval later and the next number in the cycle, wrapping
  // "n of n" → "1 of n". If the latest label doesn't parse ("Carryover", blank, or a
  // different n), we still extend from its date but restart at 1 and flag it so the
  // nightly summary lists the client for a human look.
  const last = getLastVisitForContract(contract.id);
  let nextK = 1, nextDue, team = null, irregular = null;
  if(last && last.due){
    const parsed = parseCycleLabel(last.cycle);
    if(parsed && parsed.n === n) nextK = (parsed.k % n) + 1;
    else irregular = `latest visit "${last.cycle || '(blank)'}" due ${last.due} doesn't fit a ${n}-visit cycle — restarted at 1 of ${n}`;
    const d = new Date(last.due + 'T12:00:00'); d.setMonth(d.getMonth() + iv);
    nextDue = d.toISOString().slice(0, 10);
    team = last.team || null;
  } else {
    nextDue = contract.start_date || new Date().toISOString().slice(0, 10);
    irregular = 'no visits on this contract yet — seeded from the contract start date';
  }
  // Team comes from the coach who will actually do these visits — the client's assigned
  // coach's CURRENT team — not from whatever label the last visit carried. Inheriting the
  // label meant one stale team on one visit reproduced itself onto every future visit
  // generated for the contract. Fall back to the last label only when there is no coach.
  const ownerTeam = db.prepare('SELECT co.team FROM clients cl JOIN coaches co ON co.id=cl.assigned_coach_id WHERE cl.id=?').get(contract.client_id);
  if(ownerTeam && ownerTeam.team) team = ownerTeam.team;
  if(!team){
    const teamRow = db.prepare('SELECT team FROM visits WHERE contract_id=? AND team IS NOT NULL AND team<>\'\' ORDER BY id DESC LIMIT 1').get(contract.id);
    team = (teamRow && teamRow.team) || null;
  }

  // Run to the horizon, then keep going until the cycle closes on "n of n" — an
  // extension that stops at "2 of 4" reads as unfinished (Mike, 2026-09-14).
  const horizonStr = rollingHorizon();
  const visits = [];
  let guard = 0; // safety valve, not a real cap
  while((nextDue <= horizonStr || nextK !== 1) && guard < 60){
    const cycle = `${nextK} of ${n}`;
    if(dryRun){
      visits.push({ due: nextDue, cycle });
    } else {
      // Belt and braces: never create a row that already exists for this client at the
      // same program/cycle/due, whichever contract (or none) it's attached to.
      const clash = db.prepare('SELECT id FROM visits WHERE client_id=? AND program=? AND cycle=? AND abs(julianday(due) - julianday(?)) <= 7 LIMIT 1').get(contract.client_id, contract.program, cycle, nextDue);
      if(clash){ visits.push({ id: clash.id, due: nextDue, cycle, skipped: 'already_exists' }); nextK = (nextK % n) + 1; const d0 = new Date(nextDue + 'T12:00:00'); d0.setMonth(d0.getMonth() + iv); nextDue = d0.toISOString().slice(0, 10); guard++; continue; }
      const result = findOrCreateVisit({
        contractId: contract.id, dueDate: nextDue, cycleLabel: cycle, program: contract.program, team,
        client: contract.client_name, client_id: contract.client_id, source: 'rolling', completed: 0,
        skipSequenceCheck: true
      });
      if(result.created) visits.push({ id: result.id, due: nextDue, cycle });
      else if(result.reason === 'existing_visit_found') visits.push({ id: result.id, due: nextDue, cycle, skipped: 'already_exists' });
      else { console.error(`extendRollingSchedule: contract ${contract.id} ${cycle} ${nextDue}: ${result.error}`); irregular = irregular || `create failed: ${result.error}`; break; }
    }
    nextK = (nextK % n) + 1;
    const d = new Date(nextDue + 'T12:00:00'); d.setMonth(d.getMonth() + iv);
    nextDue = d.toISOString().slice(0, 10);
    guard++;
  }
  const created = visits.filter(v => !v.skipped).length;
  return { created, visits, irregular, cappedAt60: guard >= 60 };
}

/* Repair steps that run before/after each sweep so the generator sees the whole picture:
 *  1. adoptOrphanVisits — the retired "Generate next cycle" button created visits with
 *     no contract_id (found 2026-09-15: 24 rows, e.g. Easterns 2–12 of 12). The rolling
 *     generator only reads a contract's own visits, so it re-created those cycles.
 *     Link each orphan to the client's single active contract for the same program.
 *  2. removeRollingDuplicates — delete rolling-created, still-unscheduled, not-completed
 *     visits that collide with a non-rolling visit on the same client/program/cycle/due.
 * Both are safe to run every night: adoption only fires when exactly one active contract
 * matches, and deletion only ever touches rows this generator itself created. */
function adoptOrphanVisits(){
  const rows = db.prepare(`SELECT id, client_id, program, completed, due FROM visits WHERE contract_id IS NULL AND client_id IS NOT NULL`).all();
  const findC = db.prepare(`SELECT id, start_date FROM contracts WHERE client_id=? AND program=? AND status='active'`);
  const upd = db.prepare('UPDATE visits SET contract_id=? WHERE id=?');
  let linked = 0;
  for(const r of rows){
    const cs = findC.all(r.client_id, r.program);
    if(cs.length !== 1) continue;
    // Completed history from before this contract started stays where it is.
    if(r.completed && cs[0].start_date && r.due && r.due < cs[0].start_date) continue;
    upd.run(cs[0].id, r.id); linked++;
  }
  return linked;
}
function removeRollingDuplicates(){
  const dups = db.prepare(`
    SELECT r.id, r.client, r.cycle, r.due FROM visits r
    JOIN visits o ON o.client_id=r.client_id AND o.program=r.program AND o.cycle=r.cycle
      AND abs(julianday(o.due) - julianday(r.due)) <= 7 AND o.id<>r.id AND o.source<>'rolling'
    WHERE r.source='rolling' AND r.completed=0 AND r.cal_week IS NULL`).all();
  const del = db.prepare('DELETE FROM visits WHERE id=?');
  for(const d of dups) del.run(d.id);
  return dups;
}
route('POST', /^\/api\/admin\/rolling-schedule\/repair$/, ['admin'], (req, res, m, body, user) => {
  const linked = adoptOrphanVisits();
  const removed = removeRollingDuplicates();
  log(user.email, 'admin.rolling_schedule_repair', { linked, removed: removed.length });
  send(res, 200, { ok: true, linked, removed: removed.length, removedRows: removed });
});

function sweepRollingSchedule(opts = {}){
  const repaired = opts.dryRun ? null : { linked: adoptOrphanVisits() };
  // notice_given_date IS NULL: a client who has given notice is on their way out —
  // entering notice deliberately deletes their open future visits (see the notice
  // endpoint), so rolling them forward would resurrect a full year of visits for a
  // departing client. Found 2026-08-24 auditing the first real preview: 5 notice
  // clients (Coleman Nissan Streetsboro, Mills, Tinney, both Riversides) accounted
  // for 48 phantom future visits, incl. a 29-visit backfill for Mills (which also
  // had zero history, so it fell back to its 2025 start date). Excluding notice
  // clients is the same intent as the existing cancelled filter, one step earlier.
  const contracts = db.prepare(`
    SELECT c.*, cl.name AS client_name FROM contracts c
    JOIN clients cl ON cl.id = c.client_id
    WHERE c.status='active' AND cl.deleted_at IS NULL AND cl.status != 'cancelled'
      AND cl.archived_at IS NULL AND cl.notice_given_date IS NULL
  `).all();
  let totalCreated = 0;
  const perClient = [];
  const capped = [];
  const irregular = [];
  for(const c of contracts){
    const r = extendRollingSchedule(c, opts);
    if(r.created){ totalCreated += r.created; perClient.push({ client: c.client_name, clientId: c.client_id, contractId: c.id, program: c.program, created: r.created, visits: r.visits }); }
    if(r.cappedAt60) capped.push(`${c.client_name} (contract #${c.id})`);
    if(r.irregular) irregular.push(`${c.client_name} [${c.program}]: ${r.irregular}`);
  }
  if(repaired) repaired.removedDuplicates = removeRollingDuplicates().length;
  return { dryRun: !!opts.dryRun, contractsChecked: contracts.length, totalCreated, perClient, capped, irregular, repaired };
}
// Preview: computes the full list without writing anything — review this before
// ever applying it, and before relying on it to judge whether a coach's manual
// audit still needs to happen.
route('GET', /^\/api\/admin\/rolling-schedule\/preview$/, ['admin'], (req, res) => {
  send(res, 200, sweepRollingSchedule({ dryRun: true }));
});
// Apply: the only route that actually writes. Deliberately separate from preview
// and from the nightly job (which stays dry-run-only — see runNightlyMaintenance)
// so nothing gets created without an explicit, reviewed action.
route('POST', /^\/api\/admin\/rolling-schedule\/run-now$/, ['admin'], (req, res, m, body, user) => {
  const r = sweepRollingSchedule({ dryRun: false });
  log(user.email, 'admin.rolling_schedule_run', { contractsChecked: r.contractsChecked, totalCreated: r.totalCreated, capped: r.capped });
  send(res, 200, r);
});

async function runNightlyMaintenance(actorEmail){
  const summary = { startedAt: new Date().toISOString() };
  try{ summary.sync = await keapSyncAllLinkedContracts(actorEmail); }
  catch(e){ summary.sync = { error: String(e && e.message || e) }; }
  try{ summary.backfill = await runKeapBackfill(actorEmail); }
  catch(e){ summary.backfill = { ok:false, error: String(e && e.message || e) }; }
  try{ summary.started = activateStartedWindups(actorEmail); }
  catch(e){ summary.started = { error: String(e && e.message || e) }; }
  // Detect-only (never rewrites a program or schedule) — flags contracts whose Keap
  // subscription now implies a different cadence than the stored program, for a human
  // to review + re-anchor via "Regenerate schedule". Runs right after the sync so it
  // reuses the warm 60s subscription-list cache.
  try{ summary.cadence = await detectCadenceChanges(); }
  catch(e){ summary.cadence = { error: String(e && e.message || e) }; }
  // LIVE since 2026-09-14: Mike reviewed the preview (47 visits / 23 clients, all
  // clean) and turned auto-apply on. Purely additive — see extendRollingSchedule.
  try{ summary.rollingSchedule = sweepRollingSchedule({ dryRun: false }); }
  catch(e){ summary.rollingSchedule = { error: String(e && e.message || e) }; }
  try{ summary.revenue = recordRevenueSnapshot(); }
  catch(e){ summary.revenue = { error: String(e && e.message || e) }; }
  try{ summary.purge = purgeOldSoftDeletes(); }
  catch(e){ summary.purge = { error: String(e && e.message || e) }; }
  try{ summary.holds = sweepProspectHolds(); }
  catch(e){ summary.holds = { error: String(e && e.message || e) }; }
  try{ summary.archive = archiveCancelledClients(); }
  catch(e){ summary.archive = { error: String(e && e.message || e) }; }
  try{ summary.outOfOrder = outOfOrderPlacements(); }
  catch(e){ summary.outOfOrder = { error: String(e && e.message || e) }; }
  try{ summary.health = snapshotClientHealth(); }
  catch(e){ summary.health = { error: String(e && e.message || e) }; }
  try{ summary.tdu = await runTduSync(actorEmail); }
  catch(e){ summary.tdu = { ok:false, error: String(e && e.message || e) }; }
  try{ summary.backup = await takeBackupAndEmail(actorEmail); }
  catch(e){ summary.backup = { error: String(e && e.message || e) }; }

  // Digest: overdue visits + stale pending queue, alongside the above — one email,
  // not four, so admins get one thing to skim instead of a flood.
  try{
    const overdue = db.prepare("SELECT COUNT(*) c FROM visits WHERE completed=0 AND due IS NOT NULL AND due < ?").get(new Date().toISOString().slice(0,10)).c;
    const stalePending = db.prepare("SELECT COUNT(*) c FROM pending_clients WHERE status='pending' AND created < ?").get(new Date(Date.now()-7*24*60*60*1000).toISOString()).c;
    const syncErrors = (summary.sync && summary.sync.errors) ? summary.sync.errors.length : 0;
    // Someone gave notice 30+ days ago and Keap still hasn't reported the subscription
    // cancelled — either a billing/follow-up gap worth chasing, or they changed their
    // mind and the notice marker should be cleared so this stops nagging.
    const noticeOverdue = db.prepare(`
      SELECT name, notice_given_date FROM clients
      WHERE deleted_at IS NULL AND status!='cancelled' AND notice_given_date IS NOT NULL
        AND date(notice_given_date,'+30 days') <= date('now')
      ORDER BY notice_given_date`).all();
    const lines = [
      `Coach Fulfillment System — nightly summary for ${new Date().toISOString().slice(0,10)}`,
      '',
      `Keap sync: ${summary.sync.error ? 'FAILED — ' + summary.sync.error : `checked ${summary.sync.checked}, price updated ${summary.sync.priceChanged}, status changed ${summary.sync.statusChanged}, errors ${syncErrors}`}`,
      `Cadence changes vs Keap (flagged, not applied — each client's profile shows a "Review schedule change" banner): ${summary.cadence.error ? 'FAILED — ' + summary.cadence.error : `${summary.cadence.changes.length} of ${summary.cadence.checked} linked contract(s) flagged`}`,
      ...(summary.cadence && summary.cadence.changes && summary.cadence.changes.length
        ? summary.cadence.changes.slice(0,15).map(ch => `  - ${ch.client}: ${ch.currentProgram} → ${ch.suggestedProgram} (per ${ch.basis})`)
          .concat(summary.cadence.changes.length > 15 ? [`  …and ${summary.cadence.changes.length - 15} more`] : [])
        : []),
      `Rolling schedule: ${summary.rollingSchedule.error ? 'FAILED — ' + summary.rollingSchedule.error : `${summary.rollingSchedule.repaired && (summary.rollingSchedule.repaired.linked || summary.rollingSchedule.repaired.removedDuplicates) ? `repaired ${summary.rollingSchedule.repaired.linked} orphan visit(s) / removed ${summary.rollingSchedule.repaired.removedDuplicates} duplicate(s); ` : ''}added ${summary.rollingSchedule.totalCreated} visit(s) across ${summary.rollingSchedule.perClient.length} contract(s) so every active client has visits through ${rollingHorizon().slice(0,4)} (${summary.rollingSchedule.contractsChecked} active contract(s) checked)`}`,
      ...(summary.rollingSchedule.irregular && summary.rollingSchedule.irregular.length
        ? [`  ⚠ Irregular history (review by hand): `].concat(summary.rollingSchedule.irregular.slice(0,15).map(x => `  - ${x}`))
        : []),
      ...(summary.rollingSchedule.perClient && summary.rollingSchedule.perClient.length
        ? summary.rollingSchedule.perClient.slice(0,15).map(p => `  - ${p.client} [${p.program}]: +${p.created} (${p.visits[0].cycle} due ${p.visits[0].due}${p.created>1 ? ` … ${p.visits[p.visits.length-1].cycle} due ${p.visits[p.visits.length-1].due}` : ''})`)
          .concat(summary.rollingSchedule.perClient.length > 15 ? [`  …and ${summary.rollingSchedule.perClient.length - 15} more`] : [])
        : []),
      `Out-of-order placements: ${!summary.outOfOrder ? 'n/a' : summary.outOfOrder.error ? 'FAILED — ' + summary.outOfOrder.error : summary.outOfOrder.length ? `${summary.outOfOrder.length} on the calendar (review at Admin → Data → Cycle order): ${summary.outOfOrder.slice(0,8).map(o => `${o.client} ${o.cycle}`).join(', ')}${summary.outOfOrder.length>8?'…':''}` : 'none'}`,
      `Archived: ${!summary.archive ? 'n/a' : summary.archive.error ? 'FAILED — ' + summary.archive.error : summary.archive.archived ? `${summary.archive.archived} cancelled client(s) moved to the archive: ${summary.archive.clients.map(c => `${c.client} — ${c.why}${c.visitsDeleted ? `, ${c.visitsDeleted} open visit${c.visitsDeleted===1?'':'s'} removed` : ''}`).join('; ')}` : 'nothing new'}${summary.archive.held && summary.archive.held.length ? ` | held back: ${summary.archive.held.map(h => `${h.client} (${h.why})`).join('; ')}` : ''}`,
      `Archived in app, Keap still billing: ${(() => { try{ const n = db.prepare("SELECT COUNT(*) n FROM contracts WHERE cancel_source='manual-archive' AND keap_billing_seen_at IS NOT NULL").get().n; return n ? `${n} — cancel those subscriptions in Keap (Admin › Data)` : 'none'; }catch(e){ return 'n/a'; } })()}`,
      `Revenue snapshot: ${summary.revenue.error ? 'FAILED — ' + summary.revenue.error : `$${Math.round(summary.revenue.totalRevenue).toLocaleString()} across ${summary.revenue.activeClients} active client(s)`}`,
      `Soft-delete purge: ${summary.purge.error ? 'FAILED — ' + summary.purge.error : `${summary.purge.purged} client(s) purged (past the 30-day recovery window)`}`,
      `Database backup: ${summary.backup.ok ? `sent (${Math.round((summary.backup.sizeBytes||0)/1024)} KB)` : 'FAILED — ' + (summary.backup.error || 'see results')}`,
      '',
      `Overdue visits (not yet completed, past due): ${overdue}`,
      `Pending Clients queue items older than 7 days: ${stalePending}`,
    ];
    if(noticeOverdue.length){
      lines.push(`Clients past their 30-day notice, Keap still hasn't confirmed cancelled: ${noticeOverdue.length}`);
      noticeOverdue.slice(0,15).forEach(c => lines.push(`  - ${c.name} (notice given ${c.notice_given_date})`));
      if(noticeOverdue.length > 15) lines.push(`  …and ${noticeOverdue.length - 15} more`);
    }
    if(summary.holds && !summary.holds.error){
      if(summary.holds.expired.length) lines.push(`Prospect holds auto-released (expired): ${summary.holds.expired.join(', ')}`);
      if(summary.holds.expiring.length) lines.push(`Prospect holds expiring within 7 days: ${summary.holds.expiring.join(', ')}`);
    }
    if(summary.rollingSchedule && !summary.rollingSchedule.error && summary.rollingSchedule.capped.length){
      lines.push(`Rolling schedule hit its per-run safety cap (over a decade stale) for: ${summary.rollingSchedule.capped.join(', ')} — needs a manual look, not fully caught up yet.`);
    }
    if(summary.health && !summary.health.error){
      const h = summary.health;
      lines.push('', `Client health: ${h.counts.on_track||0} on track · ${h.counts.behind||0} behind · ${h.counts.at_risk||0} at risk`);
      if(h.dropped.length){ lines.push(`Dropped a tier since ${h.comparedTo}:`); h.dropped.slice(0,15).forEach(x => lines.push('  - ' + x)); if(h.dropped.length>15) lines.push(`  …and ${h.dropped.length-15} more`); }
      if(h.improved.length) lines.push(`Improved: ${h.improved.length} client(s).`);
    }
    // Data integrity: things that are wrong in the data itself, not just late.
    try{
      const noTeam = db.prepare("SELECT COUNT(*) c FROM visits WHERE completed=0 AND (team IS NULL OR team='' OR team='?')").get().c;
      const orphanVisits = db.prepare('SELECT COUNT(*) c FROM visits WHERE completed=0 AND client_id IS NULL').get().c;
      const noPriceContracts = db.prepare("SELECT COUNT(*) c FROM contracts WHERE status='active' AND (price IS NULL OR price=0)").get().c;
      const noKeapClients = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active' AND deleted_at IS NULL AND (keap_id IS NULL OR keap_id='')").get().c;
      // Phantom duplicates: an open visit sitting on the same contract as an already-
      // completed visit with the identical cycle label, within 45 days of it (the exact
      // Bowman-of-Clinton pattern from the Aug regenerate). Same finder the Duplicate
      // visits panel and its one-click cleanup use, so the digest can't drift from the UI.
      const dupPhantoms = findDuplicateVisits().length;
      const integrity = [];
      if(dupPhantoms) integrity.push(`${dupPhantoms} phantom duplicate visit(s) — an open visit duplicating an already-completed cycle (review + one-click fix at Admin → Data → Duplicate visits)`);
      if(noTeam) integrity.push(`${noTeam} open visit(s) with no team assigned`);
      if(orphanVisits) integrity.push(`${orphanVisits} open visit(s) not linked to any client record`);
      if(noPriceContracts) integrity.push(`${noPriceContracts} active contract(s) with no price (excluding intentional $0 revenue-owner setups, review these)`);
      if(noKeapClients) integrity.push(`${noKeapClients} active client(s) with no Keap company id linked`);
      if(integrity.length){ lines.push('', 'Data integrity — worth a cleanup pass:'); integrity.forEach(x => lines.push('  - ' + x)); }
    }catch(e){ lines.push('Data integrity check failed: ' + e.message); }
    try{ for(const l of tduDigestLines(summary.tdu)) lines.push(l); }catch(e){ lines.push('Top Dog sync summary failed: ' + e.message); }
    try{
      const today = new Date().toISOString().slice(0,10);
      const bf = summary.backfill;
      if(bf) lines.push('', bf.ok ? `Keap scan: ${bf.checked} subscription(s) checked — ${bf.queued.length} new in Unassigned Clients${bf.queued.length ? ': ' + bf.queued.map(q => (q.companyName || q.contactName || q.subId) + (q.startDate && String(q.startDate).slice(0,10) > today ? ` (starts ${String(q.startDate).slice(0,10)})` : '')).join(', ') : ''}${bf.errors && bf.errors.length ? ` · ${bf.errors.length} error(s)` : ''}` : `Keap scan FAILED — ${bf.error}`);
      if(summary.started && summary.started.started && summary.started.started.length) lines.push(`Started today (wind-up → active): ${summary.started.started.join(', ')}`);
      const wu = windupRows(); const late = wu.filter(w => !w.keap_subscription_id && w.start_date && w.start_date < today);
      if(wu.length){ lines.push('', `Starting soon: ${wu.length} client(s) assigned ahead of their start date${late.length ? ` — ${late.length} hand-made wind-up(s) past their planned start, still not in Keap:` : ''}`);
        late.slice(0, 20).forEach(w => lines.push(`  - ${w.client}: planned ${w.start_date}${w.coach ? ' · ' + w.coach : ''}`)); }
    }catch(e){}
    if(overdue > 0 || stalePending > 0 || syncErrors > 0 || noticeOverdue.length > 0 || !summary.backup.ok) lines.push('', 'One or more of the above needs a look.');
    const admins = ADMIN_EMAILS();
    let digestSent = 0;
    for(const to of admins){
      try{ await sendMail({ to, subject: 'Coach Fulfillment System — nightly summary', text: lines.join('\n') }); digestSent++; }
      catch(e){ console.error('digest email failed:', e.message); }
    }
    summary.digestSentTo = digestSent;
    summary.digestAttempted = admins.length;
  }catch(e){ summary.digestError = String(e && e.message || e); }

  log(actorEmail, 'nightly.maintenance', summary);
  return summary;
}
route('POST', /^\/api\/admin\/run-nightly-now$/, ['admin'], (req, res, m, body, user) => {
  runNightlyMaintenance(user.email)
    .then(r => send(res, 200, r))
    .catch(e => err(res, 500, 'Nightly run failed: ' + e.message));
});

/* ----- audit ----- */
route('GET', /^\/api\/audit$/, ['admin'], (req, res) => {
  send(res, 200, db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 300').all());
});

/* ----- client roster history (monthly archive) ----- */
route('GET', /^\/api\/client-history\/periods$/, ['admin','lead'], (req, res) => {
  const rows = db.prepare('SELECT DISTINCT period FROM client_month_snapshots ORDER BY period DESC').all();
  send(res, 200, rows.map(r => r.period));
});
route('GET', /^\/api\/client-history\/(\d{4}-\d{2})$/, ['admin','lead'], (req, res, m) => {
  const rows = db.prepare('SELECT * FROM client_month_snapshots WHERE period=? ORDER BY name').all(m[1]);
  send(res, 200, rows);
});
route('POST', /^\/api\/client-history\/snapshot-now$/, ['admin'], (req, res, m, body, user) => {
  const result = snapshotClientMonth();
  log(user.email, 'client_history.manual_snapshot', result);
  send(res, 200, { ok: true, ...result });
});

/* ----- client profiles ----- */
route('GET', /^\/api\/clients\/export\.csv$/, ['admin','lead'], (req, res) => {
  const rows = db.prepare(`
    SELECT cl.*,
      (SELECT COUNT(*) FROM contracts co WHERE co.client_id=cl.id AND co.status='active' AND co.archived_at IS NULL) AS active_contracts,
      co.name AS assigned_coach_name
    FROM clients cl
    LEFT JOIN coaches co ON co.id = cl.assigned_coach_id
    WHERE cl.deleted_at IS NULL
    ORDER BY cl.archived_at IS NULL DESC, cl.status='active' DESC, cl.name`).all();
  const activeContracts = db.prepare("SELECT client_id, program, price FROM contracts WHERE status='active' AND archived_at IS NULL").all();
  const byClient = {};
  for(const c of activeContracts) (byClient[c.client_id] ||= []).push(c);
  const esc = s => `"${String(s == null ? '' : s).replace(/"/g, '""')}"`;
  const header = ['Client','Status','Program(s)','Monthly Revenue','Active Contracts','Assigned Coach','Keap ID'];
  const lines = [header.join(',')];
  for(const r of rows){
    const cs = byClient[r.id] || [];
    const programs = [...new Set(cs.map(c => c.program).filter(Boolean))].join(', ');
    const revenue = cs.reduce((sum, c) => sum + (Number(c.price) || 0), 0);
    lines.push([esc(r.name), esc(r.status), esc(programs), revenue.toFixed(2), r.active_contracts, esc(r.assigned_coach_name||''), esc(r.keap_id||'')].join(','));
  }
  res.writeHead(200, {
    'Content-Type': 'text/csv',
    'Content-Disposition': `attachment; filename="clients-${new Date().toISOString().slice(0,10)}.csv"`,
  });
  res.end(lines.join('\r\n'));
});
route('GET', /^\/api\/clients\/deleted$/, ['admin'], (req, res) => {
  send(res, 200, db.prepare("SELECT id, name, deleted_at FROM clients WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC").all());
});
route('POST', /^\/api\/clients\/(\d+)\/restore$/, ['admin'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  if(!cl.deleted_at) return err(res, 400, 'not deleted');
  db.prepare('UPDATE clients SET deleted_at=NULL WHERE id=?').run(cl.id);
  log(user.email, 'client.restore', { clientId: cl.id, name: cl.name });
  send(res, 200, { ok: true });
});
route('GET', /^\/api\/clients$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const rows = db.prepare(`
    SELECT cl.*,
      (SELECT COUNT(*) FROM contracts co WHERE co.client_id=cl.id AND co.status='active' AND co.archived_at IS NULL) AS active_contracts,
      co.name AS assigned_coach_name
    FROM clients cl
    LEFT JOIN coaches co ON co.id = cl.assigned_coach_id
    WHERE cl.deleted_at IS NULL
    ORDER BY cl.status='active' DESC, cl.name`).all();
  const activeContracts = db.prepare("SELECT client_id, program, price FROM contracts WHERE status='active' AND archived_at IS NULL").all();
  const byClient = {};
  for(const c of activeContracts) (byClient[c.client_id] ||= []).push(c);
  const healthMap = computeHealthMap();
  const upcomingStart = Object.fromEntries(db.prepare("SELECT client_id, MIN(start_date) s FROM contracts WHERE status='upcoming' AND archived_at IS NULL GROUP BY client_id").all().map(x => [x.client_id, x.s]));
  for(const r of rows){
    const cs = byClient[r.id] || [];
    r.programs = [...new Set(cs.map(c => c.program).filter(Boolean))].join(', ');
    r.revenue = cs.reduce((sum, c) => sum + (Number(c.price) || 0), 0);
    r.health = healthMap[r.id] || 'inactive';
    if(r.health === 'upcoming') r.upcoming_start = (upcomingStart[r.id] || null);
  }
  send(res, 200, rows);
});
/* Set-based health for EVERY non-deleted client in four grouped queries — same
   tiers as the per-client clientHealth() banner, so no surface ever disagrees.
   Used by the Clients list, /api/state (board tinting), and the nightly digest. */
function computeHealthMap(){
  const today = new Date().toISOString().slice(0,10);
  const cut60 = new Date(Date.now()-60*24*60*60*1000).toISOString().slice(0,10);
  const plus30 = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,10);
  const toMap = (sql, ...args) => Object.fromEntries(db.prepare(sql).all(...args).map(r => [r.client_id, r.v]));
  const mOverdueNoPlan = toMap(`SELECT client_id, COUNT(*) v FROM visits WHERE completed=0 AND cal_week IS NULL AND due<? AND client_id IS NOT NULL GROUP BY client_id`, today);
  const mBehind = toMap(`SELECT client_id, COUNT(*) v FROM visits WHERE completed=0 AND client_id IS NOT NULL AND ((cal_week IS NOT NULL AND due<?) OR (cal_week IS NULL AND due>=? AND due<=?)) GROUP BY client_id`, today, today, plus30);
  const mScheduled = toMap(`SELECT client_id, COUNT(*) v FROM visits WHERE completed=0 AND cal_week>=? AND client_id IS NOT NULL GROUP BY client_id`, today);
  const mLastDone = toMap(`SELECT client_id, MAX(COALESCE(scheduled_week,due)) v FROM visits WHERE completed=1 AND client_id IS NOT NULL GROUP BY client_id`);
  const cs = db.prepare("SELECT client_id, program FROM contracts WHERE status='active'").all();
  const progs = {};
  for(const c of cs) (progs[c.client_id] ||= []).push(c.program);
  const upcoming = new Set(db.prepare("SELECT DISTINCT client_id FROM contracts WHERE status='upcoming' AND archived_at IS NULL").all().map(r => r.client_id));
  const out = {};
  for(const r of db.prepare('SELECT id, status, assigned_coach_id, notice_given_date FROM clients WHERE deleted_at IS NULL').all()){
    if(r.status !== 'active' || r.notice_given_date){ out[r.id] = 'inactive'; continue; }
    // Wind-up: signed, starting soon, no live contract yet — not judged on visits or calls.
    if(!progs[r.id] && upcoming.has(r.id)){ out[r.id] = 'upcoming'; continue; }
    const p = progs[r.id] || [];
    if(p.length && p.every(x => x === 'Coaching Only')){ out[r.id] = r.assigned_coach_id ? 'on_track' : 'behind'; continue; }
    const stale = (!mLastDone[r.id] || mLastDone[r.id] < cut60) && !mScheduled[r.id];
    out[r.id] = (mOverdueNoPlan[r.id] || stale) ? 'at_risk' : mBehind[r.id] ? 'behind' : 'on_track';
  }
  return out;
}
route('GET', /^\/api\/clients\/(\d+)$/, ['admin','lead','sales','coach'], (req, res, m) => {
  try {
    const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
    if(!cl) return err(res, 404, 'not found');
    const contracts = db.prepare('SELECT * FROM contracts WHERE client_id=? ORDER BY created DESC').all(cl.id);
    const flagQ = db.prepare('SELECT suggested_program, basis, detected_at FROM cadence_flags WHERE contract_id=?');
    const histQ = db.prepare('SELECT * FROM contract_program_changes WHERE contract_id=? ORDER BY effective_date DESC, id DESC');
    for(const c of contracts){ c.cadence_flag = flagQ.get(c.id) || null; c.program_changes = histQ.all(c.id); }
    const visits = db.prepare('SELECT * FROM visits WHERE client_id=? ORDER BY due').all(cl.id);
    const year = new Date().getUTCFullYear();
    const visitsThisYear = visits.filter(v => v.due && +v.due.slice(0,4) === year);
    const completedThisYear = visitsThisYear.filter(v => v.completed).length;
    const assignedCoach = cl.assigned_coach_id ? getCoach(cl.assigned_coach_id) : null;
    const notes = db.prepare(`SELECT id, note_date, for_month, note_type, author_name, body, wins, issues, focus, visit_id, source, store
      FROM client_notes WHERE client_id=? ORDER BY note_date DESC, id DESC`).all(cl.id);
    const cm = clientCommitments(cl.id);
    const openCommitments = cm.open, doneCommitments = cm.done, droppedCommitments = cm.dropped;
    const lidStats = db.prepare(`SELECT ${LID_COLS} FROM lid_stats WHERE client_id=? ORDER BY COALESCE(visit_date,'') DESC, id DESC`).all(cl.id);
    send(res, 200, {
      client: cl,
      assignedCoach,
      contracts, visits, notes, openCommitments, doneCommitments, droppedCommitments, lidStats,
      visitProgress: { year, total: visitsThisYear.length, completed: completedThisYear },
      health: clientHealth(cl, contracts, visits, assignedCoach),
    });
  } catch(e) {
    console.error('ERROR in /api/clients/:id:', e.message, e.stack);
    err(res, 500, 'database error: ' + e.message);
  }
});
/* ---------- Top Dog Underground (TDU) read-only integration ----------
   Server-side only: the bearer token never reaches the browser. A client is linked to TDU teams
   either by an admin-set manual link (needed for multi-rooftop groups: one client, several teams)
   or by EXACT normalized name (normName). No fuzzy matching: a wrong match would show another
   dealership's numbers. A nightly sync (runTduSync, called from runNightlyMaintenance) records the
   match state of every active client and reports changes in the admin digest email. */
const TDU_BASE = (process.env.TDU_BASE || 'https://topdogunderground.com').replace(/\/+$/, '');
const TDU_TOKEN = (process.env.TDU_API_TOKEN || '').trim();
db.exec(`CREATE TABLE IF NOT EXISTS tdu_links(
  id INTEGER PRIMARY KEY AUTOINCREMENT, client_id INTEGER NOT NULL, tdu_team_id INTEGER NOT NULL,
  tdu_team_name TEXT, created TEXT, created_by TEXT, UNIQUE(client_id, tdu_team_id));
CREATE TABLE IF NOT EXISTS tdu_sync_state(
  client_id INTEGER PRIMARY KEY, state TEXT, detail TEXT, team_ids TEXT,
  first_seen TEXT, state_since TEXT, last_checked TEXT);`);
let tduListCache = { at: 0, data: null };
let tduLastError = '';
async function tduFetch(p){
  if(!TDU_TOKEN) return { ok:false, status:0, error:'TDU_API_TOKEN is not set' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout after 15s')), 15000);
  try{
    const r = await fetch(TDU_BASE + p, { headers: { Authorization: 'Bearer ' + TDU_TOKEN, Accept: 'application/json' }, signal: ctrl.signal });
    const t = await r.text(); let j = null; try{ j = JSON.parse(t); }catch(e){}
    return { ok: r.ok, status: r.status, json: j };
  }catch(e){ return { ok:false, status:0, error:String(e && e.message || e) }; }
  finally{ clearTimeout(timer); }
}
async function tduClientList(force){
  if(!force && tduListCache.data && Date.now() - tduListCache.at < 5*60*1000) return tduListCache.data;
  const r = await tduFetch('/api/v1/clients');
  if(!r.ok || !r.json || !Array.isArray(r.json.clients)){
    tduLastError = !TDU_TOKEN ? 'TDU_API_TOKEN is not set on this server' : r.status ? ('Top Dog answered HTTP ' + r.status + (r.status===401 ? ' (token rejected)' : '')) : ('could not connect: ' + (r.error || 'unknown'));
    console.error('[TDU] list failed:', tduLastError);
    return null;
  }
  tduListCache = { at: Date.now(), data: r.json.clients };
  return tduListCache.data;
}
/* Same words, ignoring filler: "Blackstone Cadillac and Chevrolet" = "Blackstone Cadillac
   Chevrolet", "Lamborghini Newport Beach" = "Lamborghini of Newport Beach". Every
   meaningful word must be on both sides, so this never pairs two different dealerships. */
const TDU_FILLER = new Set(['and','of','the','inc','llc','co','dealership','dealerships']);
const TDU_ALIAS = { vw:'volkswagen', chevy:'chevrolet', chev:'chevrolet', cad:'cadillac', dt:'downtown', mb:'mercedes' };
const tduWords = s => normName(String(s||'').replace(/&/g,' and ')).split(' ').map(w => TDU_ALIAS[w] || w).filter(w => w && !TDU_FILLER.has(w));
const tduWordKey = s => tduWords(s).sort().join(' ');
function tduMatch(clientName, list){
  const key = normName(clientName);
  let hits = list.filter(t => normName(t.name) === key);
  if(!hits.length){ const wk = tduWordKey(clientName); if(wk) hits = list.filter(t => tduWordKey(t.name) === wk); }
  if(!hits.length) return { match: null, reason: 'no TDU team with this exact name' };
  const act = hits.filter(t => (t.status || 'active') === 'active');
  if(act.length === 1) return { match: act[0] };
  if(act.length > 1) return { match: null, reason: 'ambiguous (more than one active TDU team has this name)' };
  if(hits.length === 1) return { match: hits[0] };
  return { match: null, reason: 'ambiguous (several TDU teams share this name, none active)' };
}
/* Teams linked to a client: manual links win; otherwise a single exact-name match. */
function tduResolveTeams(cl, list){
  const byId = new Map(list.map(t => [t.id, t]));
  const manual = db.prepare('SELECT tdu_team_id, tdu_team_name FROM tdu_links WHERE client_id=? ORDER BY tdu_team_name').all(cl.id);
  if(manual.length){
    return { teams: manual.map(l => {
      const t = byId.get(l.tdu_team_id);
      return t ? { id:t.id, name:t.name, status:t.status || 'active', source:'manual', league:t.league || '' }
               : { id:l.tdu_team_id, name:l.tdu_team_name || ('Team ' + l.tdu_team_id), status:'missing', source:'manual', league:'' };
    }) };
  }
  // Multi-store contracts list their rooftops (contracts.stores); each store name that matches a
  // Top Dog team is linked automatically — Steven Auto Group, Speck Family, Easterns, etc.
  const storeNames = tduContractStores(cl.id);
  if(storeNames.length > 1){
    const teams = [], missing = [];
    for(const sn of storeNames){
      const { match } = tduMatch(sn, list);
      if(match){ if(!teams.some(t => t.id === match.id)) teams.push({ id:match.id, name:match.name, status:match.status || 'active', source:'stores', league:match.league || '' }); }
      else missing.push(sn);
    }
    if(teams.length) return { teams, missingStores: missing };
  }
  const { match, reason } = tduMatch(cl.name, list);
  if(match) return { teams: [{ id:match.id, name:match.name, status:match.status || 'active', source:'name', league:match.league || '' }] };
  return { teams: [], reason };
}
function tduContractStores(clientId){
  const out = [];
  for(const c of db.prepare("SELECT stores FROM contracts WHERE client_id=? AND status='active' AND archived_at IS NULL AND stores IS NOT NULL AND stores<>''").all(clientId)){
    try{ for(const sn of JSON.parse(c.stores) || []) if(sn && !out.includes(String(sn))) out.push(String(sn)); }catch(e){}
  }
  return out;
}
/* Ranked guesses for the admin review screen — never applied without a click. */
function tduSuggest(name, list, n = 5){
  const words = s => tduWords(s).filter(w => !['motors','motor','auto','automotive','group','family'].includes(w));
  const cw = words(name); if(!cw.length) return [];
  // Either the dealer family name (first meaningful word) is shared — "Castle", "Speck",
  // "Ressler" — or most of the words are (a store listed under its group, e.g. "Murgado:").
  return list.map(t => { const tw = words(t.name); const hit = cw.filter(w => tw.includes(w)).length; return { t, tw, hit, score: hit / Math.max(cw.length, tw.length, 1) }; })
    .filter(x => x.hit > 0 && (x.tw.includes(cw[0]) || (x.score >= 0.6 && x.hit >= 3)))
    .sort((a,b) => b.score - a.score || b.hit - a.hit).slice(0, n)
    .map(x => ({ id:x.t.id, name:x.t.name, score: Math.round(x.score*100)/100 }));
}
function tduClassify(cl, resolved){
  const names = resolved.teams.map(t => t.name).join(' + ');
  if(cl.notice_given_date) return { state:'on_notice', detail: resolved.teams.length ? names : (resolved.reason || '') };
  if(!resolved.teams.length) return { state:'unmatched', detail: resolved.reason || '' };
  const bad = resolved.teams.filter(t => t.status !== 'active');
  if(bad.length) return { state:'status_mismatch', detail: bad.map(t => t.name + ': ' + t.status.replace('_',' ')).join('; ') };
  return { state:'matched', detail: names };
}
const tduActiveClients = () => db.prepare(`SELECT id, name, status, archived_at, notice_given_date FROM clients cl
  WHERE deleted_at IS NULL AND status='active' AND archived_at IS NULL
    AND EXISTS (SELECT 1 FROM contracts c WHERE c.client_id=cl.id AND c.status='active' AND c.archived_at IS NULL)
  ORDER BY name`).all();

/* Nightly: record each active client's Top Dog match state; report what changed since last night. */
async function runTduSync(actor){
  const list = await tduClientList(true);
  if(!list) return { ok:false, error: tduLastError || 'Top Dog Underground is not reachable' };
  const now = new Date().toISOString();
  const clients = tduActiveClients();
  const prev = new Map(db.prepare('SELECT * FROM tdu_sync_state').all().map(r => [r.client_id, r]));
  const up = db.prepare(`INSERT INTO tdu_sync_state(client_id,state,detail,team_ids,first_seen,state_since,last_checked) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(client_id) DO UPDATE SET state=excluded.state, detail=excluded.detail, team_ids=excluded.team_ids, state_since=excluded.state_since, last_checked=excluded.last_checked`);
  const counts = { matched:0, unmatched:0, status_mismatch:0, on_notice:0 };
  const newlyMatched = [], regressed = [], unmatched = [], mismatch = [];
  for(const c of clients){
    const resolved = tduResolveTeams(c, list);
    const { state, detail } = tduClassify(c, resolved);
    const p = prev.get(c.id);
    const since = p && p.state === state ? p.state_since : now;
    up.run(c.id, state, detail, JSON.stringify(resolved.teams.map(t => t.id)), p ? p.first_seen : now, since, now);
    counts[state]++;
    if(p && p.state !== 'matched' && state === 'matched') newlyMatched.push(`${c.name} → ${detail}`);
    if(p && p.state === 'matched' && (state === 'unmatched' || state === 'status_mismatch')) regressed.push(`${c.name}: ${state === 'unmatched' ? 'no longer matches a Top Dog team' : detail}`);
    if(state === 'unmatched') unmatched.push({ name:c.name, since: since.slice(0,10), detail });
    if(state === 'status_mismatch') mismatch.push({ name:c.name, since: since.slice(0,10), detail });
  }
  const ids = clients.map(c => c.id);
  if(ids.length) db.prepare(`DELETE FROM tdu_sync_state WHERE client_id NOT IN (${ids.map(() => '?').join(',')})`).run(...ids);
  const activeNow = list.filter(t => (t.status || 'active') === 'active');
  let newTduTeams = [];
  try{
    const known = JSON.parse(getMeta('tdu_known_active_ids') || 'null');
    if(Array.isArray(known)){ const ks = new Set(known); newTduTeams = activeNow.filter(t => !ks.has(t.id)).map(t => t.name); }
  }catch(e){}
  setMeta('tdu_known_active_ids', JSON.stringify(activeNow.map(t => t.id)));
  const summary = { ok:true, at: now, checked: clients.length, counts, newlyMatched, regressed, unmatched, mismatch, newTduTeams, tduActive: activeNow.length };
  setMeta('tdu_last_sync_at', now);
  setMeta('tdu_last_sync_summary', JSON.stringify(summary));
  return summary;
}
function tduDigestLines(s){
  if(!s) return [];
  if(!s.ok) return ['', 'Top Dog link: sync FAILED — ' + (s.error || 'unknown')];
  const L = ['', `Top Dog link: ${s.checked} active client(s) checked — ${s.counts.matched} matched, ${s.counts.unmatched} with no Top Dog team, ${s.counts.status_mismatch} status mismatch, ${s.counts.on_notice} on notice (${s.tduActive} active teams in Top Dog)`];
  const add = (title, arr, fmt) => { if(arr && arr.length){ L.push('  ' + title); arr.slice(0,20).forEach(x => L.push('    - ' + fmt(x))); if(arr.length > 20) L.push(`    …and ${arr.length - 20} more`); } };
  add('Newly matched since last night:', s.newlyMatched, x => x);
  add('No longer matching since last night:', s.regressed, x => x);
  add('Still no Top Dog team (since):', s.unmatched, x => `${x.name} (since ${x.since})`);
  add('Status mismatch — Top Dog does not list them as active (since):', s.mismatch, x => `${x.name}: ${x.detail} (since ${x.since})`);
  add('New active teams in Top Dog since last night:', s.newTduTeams, x => x);
  return L;
}
/* Calendar-year dashboard (2026-11-19). Stores report a month behind, so "last month" is often
   still empty; the profile shows every month of the year instead. Top Dog's API is asked, in
   order: ?year=YYYY (returns dashboards:[{month, dashboard}]), else ?month=YYYY-MM per month
   (honoured only if the reply's prior_month echoes the month asked for), else the single
   month it sends by default. Which of these Top Dog supports is probed and remembered for an
   hour, so turning the parameter on in Top Dog lights this up with no change here. */
const tduYearCache = new Map();
const tduParam = { year: null, yearAt: 0, month: null, monthAt: 0 };
async function tduTeamYear(teamId, year, base){
  const key = teamId + '|' + year;
  const hit = tduYearCache.get(key);
  if(hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
  const stale = at => Date.now() - at > 60 * 60 * 1000;
  let months = null, mode = 'single';
  // The main call already asked for ?year=; if Top Dog answered with the year, use it as-is.
  if(base && Array.isArray(base.dashboards) && (!base.year || +base.year === +year)){
    tduParam.year = true; tduParam.yearAt = Date.now(); mode = 'year';
    months = base.dashboards.filter(d => d && /^\d{4}-\d{2}$/.test(d.month || '') && d.month.startsWith(year + '-')).map(d => ({ month: d.month, dashboard: d.dashboard || d.fields || [] }));
  }
  if(!months && (tduParam.year !== false || stale(tduParam.yearAt))){
    const r = await tduFetch(`/api/v1/clients/${teamId}?year=${year}`);
    tduParam.yearAt = Date.now();
    if(r.ok && r.json && Array.isArray(r.json.dashboards)){
      tduParam.year = true; mode = 'year';
      months = r.json.dashboards.filter(d => d && /^\d{4}-\d{2}$/.test(d.month || '')).map(d => ({ month: d.month, dashboard: d.dashboard || d.fields || [] }));
    } else if(r.ok) tduParam.year = false;
  }
  if(!months && (tduParam.month !== false || stale(tduParam.monthAt))){
    const last = base && base.prior_month && base.prior_month.startsWith(year + '-') ? base.prior_month : null;
    const want = [];
    for(let mo = 1; mo <= 12; mo++){ const k = `${year}-${String(mo).padStart(2,'0')}`; if(last && k > last) break; want.push(k); }
    const probe = want.find(k => k !== last);
    if(probe){
      const pr = await tduFetch(`/api/v1/clients/${teamId}?month=${probe}`);
      tduParam.monthAt = Date.now();
      if(pr.ok && pr.json && pr.json.prior_month === probe){
        tduParam.month = true; mode = 'month';
        const rs = await Promise.all(want.map(k => k === probe ? pr : k === last ? { ok:true, json:base } : tduFetch(`/api/v1/clients/${teamId}?month=${k}`)));
        months = want.map((k, i) => ({ month: k, dashboard: rs[i].ok && rs[i].json && rs[i].json.prior_month === k ? (rs[i].json.dashboard || []) : [] }));
      } else if(pr.ok) tduParam.month = false;
    }
  }
  if(!months) months = base && base.prior_month && base.prior_month.startsWith(year + '-') ? [{ month: base.prior_month, dashboard: base.dashboard || [] }] : [];
  const data = { year, mode, months };
  tduYearCache.set(key, { at: Date.now(), data });
  return data;
}
route('GET', /^\/api\/clients\/(\d+)\/topdog$/, ['admin','lead','sales','coach'], async (req, res, m) => {
  try{
    const qYear = parseInt(new URL(req.url, 'http://x').searchParams.get('year') || '', 10);
    const cl = db.prepare('SELECT id, name, notice_given_date FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
    if(!cl) return err(res, 404, 'not found');
    const list = await tduClientList();
    if(!list) return send(res, 200, { available:false, reason:'Top Dog Underground is not reachable right now' + (tduLastError ? ' (' + tduLastError + ')' : '') });
    const resolved = tduResolveTeams(cl, list);
    if(!resolved.teams.length) return send(res, 200, { available:true, matched:false, reason: resolved.reason });
    const teams = await Promise.all(resolved.teams.map(async t => {
      if(t.status === 'missing') return { ...t, tdu:null, error:'This team is no longer in the Top Dog list (archived or hidden)' };
      const askYear = qYear >= 2015 && qYear <= new Date().getFullYear() + 1 ? qYear : new Date().getFullYear();
      const r = await tduFetch('/api/v1/clients/' + t.id + '?year=' + askYear);
      if(!r.ok || !r.json) return { ...t, tdu:null, error:'Top Dog returned an error (' + (r.status || r.error) + ')' };
      const year = qYear >= 2015 && qYear <= 2100 ? qYear : (Array.isArray(r.json.dashboards) ? askYear : +String(r.json.prior_month || new Date().toISOString()).slice(0, 4));
      let yearData = null;
      try{ yearData = await tduTeamYear(t.id, year, r.json); }catch(e){ console.error('[TDU] year', e.message); }
      // The year before, for coloring January (vs December) and same-month-last-year.
      // Only when Top Dog answers whole years in one call, so this stays a single extra request.
      let prevYear = null;
      if(yearData && yearData.mode === 'year'){
        try{ prevYear = await tduTeamYear(t.id, year - 1, null); }catch(e){ console.error('[TDU] prev year', e.message); }
        if(prevYear && prevYear.mode !== 'year') prevYear = null;
      }
      return { ...t, tdu: r.json, year: yearData, prev_year: prevYear };
    }));
    return send(res, 200, { available:true, matched:true, teams });
  }catch(e){
    console.error('[/api/clients/:id/topdog]', e.message);
    return err(res, 500, 'Top Dog lookup failed');
  }
});
/* Manual links (admin): one ccicoach client -> one or more Top Dog teams. */
route('GET', /^\/api\/admin\/topdog-teams$/, ['admin'], async (req, res) => {
  const list = await tduClientList();
  if(!list) return err(res, 502, 'Top Dog Underground is not reachable' + (tduLastError ? ' (' + tduLastError + ')' : ''));
  return send(res, 200, list.filter(t => t.status !== 'unassigned' || true).map(t => ({ id:t.id, name:t.name, status:t.status || 'active', league:t.league || '' })).sort((a,b) => a.name.localeCompare(b.name)));
});
route('GET', /^\/api\/clients\/(\d+)\/topdog-links$/, ['admin'], (req, res, m) => {
  const rows = db.prepare('SELECT tdu_team_id FROM tdu_links WHERE client_id=? ORDER BY tdu_team_name').all(+m[1]);
  return send(res, 200, { team_ids: rows.map(r => r.tdu_team_id) });
});
route('PUT', /^\/api\/clients\/(\d+)\/topdog-links$/, ['admin'], async (req, res, m, body, user) => {
  try{
    const cl = db.prepare('SELECT id, name FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
    if(!cl) return err(res, 404, 'not found');
    const idsIn = Array.isArray(body && body.team_ids) ? body.team_ids.map(x => parseInt(x, 10)).filter(Number.isInteger) : null;
    if(!idsIn || idsIn.length > 25) return err(res, 400, 'team_ids (up to 25) required');
    const list = await tduClientList();
    if(!list) return err(res, 502, 'Top Dog Underground is not reachable');
    const byId = new Map(list.map(t => [t.id, t]));
    const ids = [...new Set(idsIn)].filter(id => byId.has(id));
    db.exec('BEGIN');
    try{
      db.prepare('DELETE FROM tdu_links WHERE client_id=?').run(cl.id);
      const ins = db.prepare('INSERT INTO tdu_links(client_id, tdu_team_id, tdu_team_name, created, created_by) VALUES(?,?,?,?,?)');
      for(const id of ids) ins.run(cl.id, id, byId.get(id).name, new Date().toISOString(), user.email);
      db.exec('COMMIT');
    }catch(e){ db.exec('ROLLBACK'); throw e; }
    log(user.email, 'tdu.links', { clientId: cl.id, name: cl.name, teamIds: ids });
    return send(res, 200, { ok:true, team_ids: ids });
  }catch(e){ console.error('[tdu links]', e.message); return err(res, 500, 'Server error'); }
});
/* Monthly-review helper (live) and manual "run the sync now". */
route('GET', /^\/api\/admin\/topdog-unmatched$/, ['admin'], async (req, res) => {
  try{
    const list = await tduClientList(true);
    if(!list) return err(res, 502, 'Top Dog Underground is not reachable' + (tduLastError ? ' (' + tduLastError + ')' : ''));
    const clients = tduActiveClients();
    const out = { checked_active: clients.length, last_sync_at: getMeta('tdu_last_sync_at'), unmatched: [], status_mismatch: [], on_notice: [], tdu_only: [], partial: [], matched_by: { manual:0, stores:0, name:0 } };
    const linked = new Set();
    for(const c of clients){
      const resolved = tduResolveTeams(c, list);
      resolved.teams.forEach(t => linked.add(t.id));
      if(resolved.teams.length) out.matched_by[resolved.teams[0].source] = (out.matched_by[resolved.teams[0].source] || 0) + 1;
      if(resolved.missingStores && resolved.missingStores.length) out.partial.push({ id:c.id, name:c.name, linked: resolved.teams.map(t => t.name), missing: resolved.missingStores });
      const { state, detail } = tduClassify(c, resolved);
      if(state === 'unmatched'){
        const sug = [];
        for(const sn of [c.name, ...tduContractStores(c.id)]) for(const x of tduSuggest(sn, list)) if(!sug.some(y => y.id === x.id)) sug.push(x);
        out.unmatched.push({ id:c.id, name:c.name, reason:detail, start: (db.prepare("SELECT MIN(start_date) d FROM contracts WHERE client_id=? AND status='active'").get(c.id) || {}).d || null, suggestions: sug.slice(0, 6) });
      }
      else if(state === 'status_mismatch') out.status_mismatch.push({ id:c.id, name:c.name, detail });
      else if(state === 'on_notice') out.on_notice.push({ id:c.id, name:c.name });
    }
    const allNames = new Set(db.prepare('SELECT name FROM clients WHERE deleted_at IS NULL').all().map(c => normName(c.name)));
    // Internal Top Dog teams (tests, strategy sessions, comp sheets) aren't dealerships.
    const internal = /\btest\b|strategy session|coaches comp|sales team|projection/i;
    out.tdu_only = list.filter(t => (t.status || 'active') === 'active' && !internal.test(t.name) && !linked.has(t.id) && !allNames.has(normName(t.name))).map(t => ({ tdu_id:t.id, name:t.name, league:t.league || '' }));
    return send(res, 200, out);
  }catch(e){ console.error('[TDU] report', e.message); return err(res, 500, 'Server error'); }
});
route('POST', /^\/api\/admin\/topdog-sync$/, ['admin'], async (req, res, m, body, user) => {
  try{ const s = await runTduSync(user.email); return send(res, s.ok ? 200 : 502, s); }
  catch(e){ console.error('[TDU] manual sync', e.message); return err(res, 500, 'Server error'); }
});
/* One computed answer to "is this client okay?" — shown as the banner at the top
   of every client profile. level: on_track | behind | at_risk | inactive.
   reasons[] explains WHY in plain language; fixes[] hints at the next action. */
function clientHealth(cl, contracts, visits, assignedCoach){
  const today = new Date().toISOString().slice(0,10);
  const cut60 = new Date(Date.now()-60*24*60*60*1000).toISOString().slice(0,10);
  const plus30 = new Date(Date.now()+30*24*60*60*1000).toISOString().slice(0,10);
  const reasons = [], warnings = [];
  if(cl.status === 'active' && cl.notice_given_date){
    const pt = cl.paid_through_date || addDays(cl.notice_given_date, 30);
    return { level:'inactive', label:'Winding down',
      reasons: [`Cancelling — notice given ${cl.notice_given_date}, paid through ${pt}.`,
        cl.final_optout === 0
          ? `Taking their final visit / calls: anything due through ${pt} stays on; nothing is scheduled after that. Their revenue keeps counting until then.`
          : 'Opted out of the final visit / calls: off the calendar, nothing owed. Their revenue keeps counting until then.',
        `Archived automatically after ${pt}, or sooner if Keap cancels the subscription.`], warnings: [] };
  }
  if(cl.status !== 'active'){
    return { level:'inactive', label: cl.status === 'cancelled' ? 'Cancelled' : 'Inactive',
      reasons: ['No active contracts — history is preserved below.'], warnings: [] };
  }
  const activeCs = contracts.filter(c => c.status === 'active');
  const upcomingCs = contracts.filter(c => c.status === 'upcoming' && !c.archived_at);
  if(!activeCs.length && upcomingCs.length){
    const start = upcomingCs.map(c => c.start_date).filter(Boolean).sort()[0];
    const w = [];
    if(!assignedCoach) w.push('No coach assigned yet — assign one so they can plan the visits.');
    const linked = upcomingCs.some(c => c.keap_subscription_id);
    return { level:'upcoming', label: !linked && start && start < today ? 'Wind-up — start date passed, waiting on Keap' : 'Starting soon',
      reasons: linked
        ? [`Starts ${start || '—'} (the start date on the Keap contract). Visits can be scheduled now so the coach can plan ahead.`,
           'Revenue, coaching calls and health checks begin automatically on the start date.']
        : [`Planned start ${start || '—'}. Visits can be scheduled now so the coach can plan ahead.`,
           "Revenue, coaching calls and health checks start once Keap's contract is attached (Unassigned Clients → Attach to wind-up)."],
      warnings: w };
  }
  const coachingOnly = activeCs.length > 0 && activeCs.every(c => c.program === 'Coaching Only');
  if(!assignedCoach) warnings.push('No coach assigned — nobody owns this relationship.');
  if(!cl.keap_id) warnings.push('No Keap company linked — billing can\'t be reconciled automatically.');
  if(coachingOnly){
    return { level: assignedCoach ? 'on_track' : 'behind', label: assignedCoach ? 'On track — Coaching Only' : 'Needs attention',
      reasons: assignedCoach ? [`Remote coaching with ${assignedCoach.name}; no LID visits owed.`] : ['Coaching Only client with no coach assigned.'], warnings };
  }
  const open = visits.filter(v => !v.completed);
  const overdueNoPlan = open.filter(v => v.due && v.due < today && !v.cal_week);
  const lateOnCal = open.filter(v => v.due && v.due < today && v.cal_week);
  const dueSoonUnsched = open.filter(v => v.due && v.due >= today && v.due <= plus30 && !v.cal_week);
  const nextScheduled = open.filter(v => v.cal_week && v.cal_week >= today).sort((a,b)=>a.cal_week.localeCompare(b.cal_week))[0] || null;
  const completed = visits.filter(v => v.completed);
  const lastDone = completed.map(v => v.scheduled_week || v.due).filter(Boolean).sort().pop() || null;
  const staleRelationship = (!lastDone || lastDone < cut60) && !nextScheduled;

  if(overdueNoPlan.length){
    const oldest = overdueNoPlan[0];
    const days = Math.floor((new Date(today) - new Date(oldest.due)) / 864e5);
    reasons.push(`${overdueNoPlan.length} overdue visit${overdueNoPlan.length>1?'s':''} with no calendar slot — oldest is ${days} days late (${oldest.cycle} ${oldest.program}).`);
  }
  if(staleRelationship) reasons.push(lastDone ? `No completed visit since ${lastDone} and nothing on the calendar.` : 'No visit has ever been completed and nothing is on the calendar.');
  if(lateOnCal.length) reasons.push(`${lateOnCal.length} visit${lateOnCal.length>1?'s are':' is'} past due but already scheduled — late, not lost.`);
  if(dueSoonUnsched.length) reasons.push(`${dueSoonUnsched.length} visit${dueSoonUnsched.length>1?'s':''} due within 30 days, not yet scheduled.`);
  if(nextScheduled) reasons.push(`Next visit: week of ${nextScheduled.cal_week} (${nextScheduled.cycle} ${nextScheduled.program}).`);
  if(lastDone) reasons.push(`Last completed visit: ${lastDone}.`);

  const level = (overdueNoPlan.length || staleRelationship) ? 'at_risk'
    : (lateOnCal.length || dueSoonUnsched.length) ? 'behind'
    : 'on_track';
  const label = level === 'at_risk' ? 'At risk' : level === 'behind' ? 'Behind — recoverable' : 'On track';
  return { level, label, reasons, warnings };
}
/* The one write path for "this client now belongs to coach X" (or to nobody). Used by
   the client profile and by coach offboarding, so both behave identically:
   - unscheduled open visits move to the new coach's team (they surface in that team's
     to-schedule list)
   - scheduled open visits move to the new coach's calendar IF the same week is free on
     it (the planned date survives); otherwise they're unscheduled into the new team's
     list rather than left on the old coach — nothing is lost, it just needs re-placing
   - unassigning (dest = null) leaves open visits alone, unless opts.vacateCoachId says
     whose calendar they must come off (offboarding)
   Completed visits are never touched: history keeps who really did the work. */
function reassignClientCoach(cl, dest, actorEmail, opts = {}){
  db.prepare('UPDATE clients SET assigned_coach_id=? WHERE id=?').run(dest ? dest.id : null, cl.id);
  if(!dest){
    const vacated = opts.vacateCoachId
      ? db.prepare('UPDATE visits SET cal_coach=NULL, cal_week=NULL WHERE client_id=? AND completed=0 AND cal_coach=?').run(cl.id, opts.vacateCoachId).changes
      : 0;
    log(actorEmail, 'client.assign_coach', { clientId: cl.id, name: cl.name, coachId: null, vacated,
      note: vacated ? 'unassigned — booked visits taken off the departing coach\'s calendar' : 'unassigned — open visits left untouched' });
    return { cascade: null, vacated };
  }
  const cascade = { teamMoved: 0, keptWeek: 0, needsReplacing: 0 };
  const open = db.prepare('SELECT * FROM visits WHERE client_id=? AND completed=0').all(cl.id);
  for(const v of open){
    if(!v.cal_week){
      db.prepare('UPDATE visits SET team=? WHERE id=?').run(dest.team, v.id);
      cascade.teamMoved++;
    } else if(v.cal_coach === dest.id){
      db.prepare('UPDATE visits SET team=? WHERE id=?').run(dest.team, v.id);
      cascade.keptWeek++;
    } else if(cellFree(dest.id, v.cal_week, v.id)){
      db.prepare('UPDATE visits SET team=?, cal_coach=? WHERE id=?').run(dest.team, dest.id, v.id);
      cascade.keptWeek++;
    } else {
      db.prepare('UPDATE visits SET team=?, cal_coach=NULL, cal_week=NULL WHERE id=?').run(dest.team, v.id);
      cascade.needsReplacing++;
    }
  }
  log(actorEmail, 'client.assign_coach', { clientId: cl.id, name: cl.name, coachId: dest.id, ...cascade });
  return { cascade };
}
route('PATCH', /^\/api\/clients\/(\d+)$/, ['admin','lead'], async (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  const result = { ok: true };
  if(body.assigned_coach_id !== undefined){
    const coachId = body.assigned_coach_id || null;
    const dest = coachId ? getCoach(coachId) : null;
    if(coachId && !dest) return err(res, 400, 'unknown coach');
    const r = reassignClientCoach(cl, dest, user.email);
    if(r.cascade){ result.cascade = r.cascade; result.newTeam = dest.team; }
  }
  if(body.name !== undefined && String(body.name).trim()){
    db.prepare('UPDATE clients SET name=? WHERE id=?').run(String(body.name).trim(), cl.id);
    log(user.email, 'client.rename', { clientId: cl.id, name: body.name });
  }
  if(body.company_id !== undefined){
    const cid = String(body.company_id || '').trim();
    db.prepare('UPDATE clients SET company_id=? WHERE id=?').run(cid || null, cl.id);
    result.syncedName = null;
    // If setting a new company_id (not clearing), fetch company name from Keap and sync it
    if(cid && KEAP_TOKEN){
      try {
        const companyRes = await keapGet(`/v1/companies/${encodeURIComponent(cid)}`);
        if(companyRes.ok && companyRes.json && companyRes.json.company_name){
          const syncedName = companyRes.json.company_name;
          db.prepare('UPDATE clients SET name=? WHERE id=?').run(syncedName, cl.id);
          result.syncedName = syncedName;
          log(user.email, 'client.company_id_attach_synced', { clientId: cl.id, company_id: cid, syncedName });
        } else {
          log(user.email, 'client.company_id_attach', { clientId: cl.id, name: cl.name, company_id: cid, keapFetchFailed: true });
        }
      } catch(e) {
        log(user.email, 'client.company_id_attach', { clientId: cl.id, name: cl.name, company_id: cid, keapError: e.message });
      }
    } else {
      log(user.email, 'client.company_id_attach', { clientId: cl.id, name: cl.name, company_id: cid });
    }
  }
  send(res, 200, result);
});
/* ----- archive / reactivate -----
 * Archiving hides a departed client from every working surface while keeping all of
 * their history: completed visits, visit notes, coaching calls, general notes,
 * contracts and Keap links stay untouched. Not-completed visits are deleted (a future
 * visit for a client who left isn't data worth keeping — Mike, 2026-09-15); Reactivate
 * flips them back and the schedule is rebuilt with Extend visits. Triggered by the Keap
 * sync when the last contract cancels, by the nightly backfill for anyone already
 * cancelled, or by hand from the profile. */
/* opts.closeContracts (hand archive): the client's active contracts are closed here too,
   stamped cancel_source='manual-archive'. Without this the next Keap sync saw a live
   contract and un-archived the client — the "archived clients keep coming back" bug
   (2026-10-16). Reactivate reopens exactly those contracts. */
function archiveClient(cl, reason, actor, opts = {}){
  if(cl.archived_at) return { alreadyArchived: true, visitsDeleted: 0, contractsClosed: 0, keapLinked: 0, blocksRemoved: 0 };
  const now = new Date().toISOString();
  db.exec('BEGIN');
  let visitsDeleted = 0, contractsClosed = 0, keapLinked = 0;
  try{
    visitsDeleted = db.prepare('DELETE FROM visits WHERE client_id=? AND completed=0').run(cl.id).changes;
    if(opts.closeContracts){
      keapLinked = db.prepare("SELECT COUNT(*) n FROM contracts WHERE client_id=? AND status='active' AND COALESCE(keap_subscription_id,'')<>''").get(cl.id).n;
      contractsClosed = db.prepare("UPDATE contracts SET status='cancelled', cancelled_at=?, cancel_source='manual-archive' WHERE client_id=? AND status='active'").run(now, cl.id).changes;
    }
    db.prepare("UPDATE clients SET archived_at=?, archive_reason=?, archived_by=?, status=CASE WHEN status='active' THEN 'cancelled' ELSE status END WHERE id=?")
      .run(now, String(reason || '').slice(0, 200), actor || 'system', cl.id);
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); throw e; }
  // Future visit cards imported from the 2026 sheet are calendar blocks, not visits, so the
  // DELETE above never caught them and the client's name stayed on the board.
  const blocksRemoved = removeFutureSheetBlocks(cl.id);
  log(actor || 'system', 'client.archive', { clientId: cl.id, name: cl.name, reason, visitsDeleted, contractsClosed, keapLinked, blocksRemoved });
  return { alreadyArchived: false, visitsDeleted, contractsClosed, keapLinked, blocksRemoved };
}
function removeFutureSheetBlocks(clientId, afterDate){
  let removed = 0;
  try{
    const match = buildSheetLabelMatcher();
    let thisMon = snapMonday(new Date().toISOString().slice(0, 10));
    if(afterDate && afterDate >= thisMon) thisMon = addDays(afterDate, 1);
    const del = db.prepare('DELETE FROM blocks WHERE coach_id=? AND week=?');
    for(const b of db.prepare("SELECT coach_id, week, label FROM blocks WHERE kind IN ('visit','visit_legacy') AND week>=?").all(thisMon)){
      const hit = match(b.label);
      if(hit && hit.id === clientId) removed += del.run(b.coach_id, b.week).changes;
    }
  }catch(e){ console.warn('sheet-block cleanup failed', e.message); }
  return removed;
}
/* Wind-down (2026-11-05): the client has cancelled but is still paying out their notice.
   They stay ACTIVE — contract open, revenue counted — through paid_through_date, but come
   off the calendar today: open visits deleted, future sheet cards cleared, no new visits
   generated (rolling schedule and Extend skip them), no coaching calls owed (they decline
   the final month — Mike). The nightly job archives them after paid_through_date, or once
   Keap cancels, whichever comes first. A client already archived (e.g. "Archive" was used
   instead) is brought back first so their revenue counts again for the notice period. */
function windDownClient(cl, noticeDate, paidThrough, actor, optOut = true){
  let unarchived = 0;
  if(cl.archived_at){ reactivateClient(cl, actor, { reopenContracts: true }); unarchived = 1; }
  const pt = paidThrough || addDays(noticeDate, 30);
  db.prepare('UPDATE clients SET notice_given_date=?, paid_through_date=?, final_optout=? WHERE id=?').run(noticeDate, pt, optOut ? 1 : 0, cl.id);
  // Opted out: every open visit goes. Taking the final visit: keep what's due or booked
  // on/before the paid-through date, drop everything after it.
  const visitsDeleted = optOut
    ? db.prepare('DELETE FROM visits WHERE client_id=? AND completed=0').run(cl.id).changes
    : db.prepare("DELETE FROM visits WHERE client_id=? AND completed=0 AND COALESCE(cal_week, due, '9999-12-31') > ?").run(cl.id, pt).changes;
  const visitsKept = optOut ? 0 : db.prepare('SELECT COUNT(*) n FROM visits WHERE client_id=? AND completed=0').get(cl.id).n;
  const blocksRemoved = removeFutureSheetBlocks(cl.id, optOut ? null : pt);
  log(actor || 'system', 'client.wind_down', { clientId: cl.id, name: cl.name, noticeDate, paidThrough: pt, optedOut: !!optOut, visitsDeleted, visitsKept, blocksRemoved, unarchived });
  return { clientId: cl.id, name: cl.name, visitsDeleted, visitsKept, blocksRemoved, unarchived, paidThrough: pt, optedOut: !!optOut };
}
function reactivateClient(cl, actor, opts = {}){
  db.prepare("UPDATE clients SET archived_at=NULL, archive_reason=NULL, archived_by=NULL, status='active' WHERE id=?").run(cl.id);
  // A hand reactivation means they're staying after all — drop any wind-down marker.
  if(opts.reopenContracts) db.prepare('UPDATE clients SET notice_given_date=NULL, paid_through_date=NULL WHERE id=?').run(cl.id);
  // Undo a hand archive exactly: the contracts it closed come back. Contracts Keap itself
  // cancelled are left alone — Keap is still the source of truth for those.
  const contractsReopened = opts.reopenContracts
    ? db.prepare("UPDATE contracts SET status='active', cancelled_at=NULL, cancel_source=NULL, keap_billing_seen_at=NULL WHERE client_id=? AND cancel_source='manual-archive'").run(cl.id).changes
    : 0;
  // If Keap still shows no active contract this will flip back on the next sync — that's
  // the point: reactivation is for "Keap was wrong" or "they came back and the new
  // contract is on its way".
  log(actor || 'system', 'client.reactivate', { clientId: cl.id, name: cl.name, wasArchivedAt: cl.archived_at, wasReason: cl.archive_reason, contractsReopened });
  return { contractsReopened };
}
/* Nightly: anyone whose status is already cancelled but who was never archived (clients
 * that churned before this feature existed) gets archived, so they leave the working
 * surfaces without someone having to find them one by one. Reported in the summary. */
/* Rule (Mike, 2026-09-15): the CONTRACT decides. A client with no active contract is
 * archived when any of these also hold — status cancelled, status inactive, or a
 * 30-day notice that has lapsed. Visit counts play no part (a Coaching Only client has
 * no visits by design and must never be archived for that). A client with an active
 * contract is never touched here, whatever their status field says. */
const ARCHIVE_GRACE_DAYS = 3; // a program change is same-day; this covers a missed webhook too
function archiveCancelledClients(){
  const cutoff = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const rows = db.prepare(`
    SELECT cl.* FROM clients cl
    WHERE cl.deleted_at IS NULL AND cl.archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM contracts c WHERE c.client_id=cl.id AND c.status='active')
      AND (cl.status IN ('cancelled','inactive') OR (cl.notice_given_date IS NOT NULL AND cl.notice_given_date <= ?))`).all(cutoff);
  // A replacement subscription sitting unassigned means this dealership is mid program
  // change, not gone — never archive them out from under it.
  const pending = db.prepare("SELECT keap_company_id, company_name FROM pending_clients WHERE status='pending'").all();
  const pendingCompanies = new Set(pending.map(p => String(p.keap_company_id || '')).filter(Boolean));
  const pendingNames = new Set(pending.map(p => normName(p.company_name || '')).filter(Boolean));
  const graceIso = new Date(Date.now() - ARCHIVE_GRACE_DAYS * 864e5).toISOString();
  const done = [], held = [];
  for(const cl of rows){
    if((cl.keap_id && pendingCompanies.has(String(cl.keap_id))) || pendingNames.has(cl.norm)){
      held.push({ client: cl.name, why: 'a replacement subscription is waiting in Unassigned Clients' });
      continue;
    }
    // Only ever hold back a FRESH cancellation — a NULL cancelled_at is old data and
    // must not keep the backlog alive forever.
    const recent = db.prepare(`SELECT 1 FROM contracts WHERE client_id=? AND status='cancelled'
      AND cancelled_at IS NOT NULL AND cancelled_at > ? LIMIT 1`).get(cl.id, graceIso);
    if(recent){
      held.push({ client: cl.name, why: `cancelled in the last ${ARCHIVE_GRACE_DAYS} days — waiting to see if a replacement arrives` });
      continue;
    }
    const why = cl.status === 'cancelled' ? 'client cancelled' : cl.status === 'inactive' ? 'client inactive' : `30-day notice given ${cl.notice_given_date} has lapsed`;
    const r = archiveClient(cl, `Nightly: ${why}, no active contract`, 'system.nightly');
    done.push({ client: cl.name, why, visitsDeleted: r.visitsDeleted });
  }
  // Wind-downs past their paid-through date finish even if Keap still shows the
  // subscription active: the contract is closed in the app (revenue stops) and, if Keap
  // keeps billing, the client lands on "Archived, still billing in Keap" for a human.
  const today = new Date().toISOString().slice(0, 10);
  const finished = db.prepare(`
    SELECT cl.* FROM clients cl
    WHERE cl.deleted_at IS NULL AND cl.archived_at IS NULL AND cl.notice_given_date IS NOT NULL
      AND COALESCE(cl.paid_through_date, date(cl.notice_given_date, '+30 days')) < ?
      AND EXISTS (SELECT 1 FROM contracts c WHERE c.client_id=cl.id AND c.status='active')`).all(today);
  for(const cl of finished){
    if((cl.keap_id && pendingCompanies.has(String(cl.keap_id))) || pendingNames.has(cl.norm)){
      held.push({ client: cl.name, why: 'wind-down finished, but a replacement subscription is waiting in Unassigned Clients' });
      continue;
    }
    const pt = cl.paid_through_date || addDays(cl.notice_given_date, 30);
    const why = `wind-down finished — paid through ${pt}`;
    const r = archiveClient(cl, `Nightly: ${why}`, 'system.nightly', { closeContracts: true });
    done.push({ client: cl.name, why, visitsDeleted: r.visitsDeleted });
  }
  return { archived: done.length, clients: done, held };
}
route('POST', /^\/api\/clients\/(\d+)\/archive$/, ['admin','lead'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  if(cl.archived_at) return err(res, 400, 'Already archived');
  const r = archiveClient(cl, body && body.reason ? body.reason : 'Archived by hand', user.email, { closeContracts: true });
  send(res, 200, { ok: true, visitsDeleted: r.visitsDeleted, contractsClosed: r.contractsClosed, keapLinked: r.keapLinked, blocksRemoved: r.blocksRemoved });
});
route('POST', /^\/api\/clients\/(\d+)\/reactivate$/, ['admin','lead'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  if(!cl.archived_at) return err(res, 400, 'Not archived');
  const r = reactivateClient(cl, user.email, { reopenContracts: true });
  send(res, 200, { ok: true, contractsReopened: r.contractsReopened });
});
route('GET', /^\/api\/admin\/archived-still-billing$/, ['admin'], (req, res) => {
  send(res, 200, db.prepare(`SELECT c.id AS contract_id, c.program, c.price, c.keap_subscription_id, c.cancelled_at, c.keap_billing_seen_at,
      cl.id AS client_id, cl.name, cl.archived_at, cl.archive_reason
    FROM contracts c JOIN clients cl ON cl.id=c.client_id
    WHERE c.cancel_source='manual-archive' AND c.keap_billing_seen_at IS NOT NULL AND cl.deleted_at IS NULL
    ORDER BY c.keap_billing_seen_at`).all());
});
route('GET', /^\/api\/clients\/archived$/, ['admin','lead'], (req, res) => {
  send(res, 200, db.prepare(`SELECT cl.id, cl.name, cl.status, cl.archived_at, cl.archive_reason, cl.archived_by, co.name AS assigned_coach_name,
      (SELECT COUNT(*) FROM visits v WHERE v.client_id=cl.id AND v.completed=1) AS completed_visits,
      (SELECT MAX(COALESCE(scheduled_week,due)) FROM visits v WHERE v.client_id=cl.id AND v.completed=1) AS last_visit
    FROM clients cl LEFT JOIN coaches co ON co.id=cl.assigned_coach_id
    WHERE cl.deleted_at IS NULL AND cl.archived_at IS NOT NULL ORDER BY cl.archived_at DESC`).all());
});

/* ----- 30-day cancellation notice -----
   Purely a manual marker: someone read an email saying a dealership is quitting, with
   a 30-day notice — Keap itself keeps showing the subscription as active until the
   final invoice actually lapses, which can be well past when coaching should stop.
   This does NOT touch client/contract status (they're still a real active client
   through their last paid month) — it only stops scheduling work for them by clearing
   out their open visits. Deliberately a hard delete, not the usual soft-delete pattern,
   per how this was scoped: if a client rescinds notice, those visits get recreated by
   hand rather than restored. */
route('POST', /^\/api\/clients\/notice$/, ['admin','lead'], (req, res, m, body, user) => {
  const ids = Array.isArray(body.clientIds) ? [...new Set(body.clientIds.map(Number).filter(Boolean))] : [];
  if(!ids.length) return err(res, 400, 'clientIds required');
  const noticeDate = /^\d{4}-\d{2}-\d{2}$/.test(body.noticeDate || '') ? body.noticeDate : new Date().toISOString().slice(0,10);
  const paidThrough = /^\d{4}-\d{2}-\d{2}$/.test(body.paidThroughDate || '') ? body.paidThroughDate : null;
  let clientsUpdated = 0, visitsDeleted = 0;
  const results = [];
  for(const id of ids){
    const cl = db.prepare('SELECT * FROM clients WHERE id=? AND deleted_at IS NULL').get(id);
    if(!cl) continue;
    const r = windDownClient(cl, noticeDate, paidThrough, user.email, body.optedOut !== false);
    clientsUpdated++;
    visitsDeleted += r.visitsDeleted;
    results.push(r);
  }
  log(user.email, 'client.give_notice', { noticeDate, clientsUpdated, visitsDeleted, clients: results.map(r => r.name) });
  send(res, 200, { ok: true, clientsUpdated, visitsDeleted, results });
});
route('POST', /^\/api\/clients\/(\d+)\/wind-down$/, ['admin','lead'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  body = body || {};
  const noticeDate = /^\d{4}-\d{2}-\d{2}$/.test(body.notice_date || '') ? body.notice_date : new Date().toISOString().slice(0,10);
  const paidThrough = /^\d{4}-\d{2}-\d{2}$/.test(body.paid_through_date || '') ? body.paid_through_date : null;
  if(paidThrough && paidThrough < noticeDate) return err(res, 400, 'Paid-through date is before the notice date');
  const r = windDownClient(cl, noticeDate, paidThrough, user.email, body.opted_out !== false);
  send(res, 200, { ok: true, ...r });
});
route('POST', /^\/api\/clients\/(\d+)\/notice\/clear$/, ['admin','lead'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  // Clears the marker only — does not recreate any visits that were removed when
  // notice was given. Use this when notice was entered on the wrong client, or a
  // client rescinds and coaching resumes (schedule their next visits normally after).
  db.prepare('UPDATE clients SET notice_given_date=NULL, paid_through_date=NULL WHERE id=?').run(cl.id);
  log(user.email, 'client.notice_clear', { clientId: cl.id, name: cl.name });
  send(res, 200, { ok: true });
});
route('DELETE', /^\/api\/clients\/(\d+)$/, ['admin'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  // Soft delete — hides the client from every normal listing immediately, but keeps
  // all its data intact for 30 days in case this was a mis-click. A nightly job purges
  // it for real after that window (see purgeOldSoftDeletes). Restore via Admin ->
  // Recently deleted any time before the purge runs.
  db.prepare('UPDATE clients SET deleted_at=? WHERE id=?').run(new Date().toISOString(), cl.id);
  log(user.email, 'client.delete', { clientId: cl.id, name: cl.name, note: 'soft delete — recoverable for 30 days' });
  send(res, 200, { ok: true });
});
route('GET', /^\/api\/clients\/(\d+)\/notes$/, ['admin','lead','sales','coach'], (req, res, m) => {
  send(res, 200, db.prepare(`
    SELECT n.*, v.due AS visit_due, v.program AS visit_program
    FROM client_notes n LEFT JOIN visits v ON v.id = n.visit_id
    WHERE n.client_id=? ORDER BY n.id DESC`).all(+m[1]));
});

// Helper to format date as "MMM DD, YYYY"
function formatCycleDate(dateStr) {
  const d = new Date(dateStr);
  const month = d.toLocaleDateString('en-US', { month: 'short' });
  const day = d.getDate();
  const year = d.getFullYear();
  return `${month} ${day}, ${year}`;
}
route('GET', /^\/api\/clients\/(\d+)\/notes-by-cycle$/, ['admin','lead','sales','coach'], (req, res, m) => {
  try {
    const clientId = +m[1];

    // Query notes from completed visits (where notes are stored on visits table)
    // Use COALESCE to fallback: completed_date → due → today (for historical visits with missing dates)
    const notes = db.prepare(`
      SELECT
        v.id, COALESCE(v.completed_date, v.due, CURRENT_DATE) as note_date, 'Visit Note' as note_type,
        v.notes_wins as wins, v.notes_issues as issues, v.notes_focus as focus,
        v.completed_by_email as author_email, v.completed_by_coach_id as author_name,
        COALESCE(v.completed_date, v.due, CURRENT_DATE) as created, v.cal_week as scheduled_on, v.cycle, v.program, v.contract_id,
        c.start_date, c.status
      FROM visits v
      LEFT JOIN contracts c ON v.contract_id = c.id
      WHERE v.client_id = ? AND v.completed = 1
        AND (v.notes_wins IS NOT NULL OR v.notes_issues IS NOT NULL OR v.notes_focus IS NOT NULL OR v.notes_commitments IS NOT NULL)
      ORDER BY c.start_date DESC, v.cycle DESC, COALESCE(v.completed_date, v.due, CURRENT_DATE) DESC
    `).all(clientId);

    console.log(`[notes-by-cycle] Client ${clientId}: Found ${notes.length} notes. First note date:`, notes.length > 0 ? notes[0].note_date : 'N/A');

    if (!notes.length) return send(res, 200, { cycles: [] });

    // Group notes by CONTRACT (each tab = one contract/cycle period)
    const contractMap = {};
    for (const note of notes) {
      const contractId = note.contract_id || 'standalone';
      const cycleLabel = note.cycle || 'Unassigned';
      const startDate = note.start_date ? formatCycleDate(new Date(note.start_date)) : 'Unknown date';

      const tabLabel = `${startDate} • ${note.program || 'Program'}`;

      if (!contractMap[contractId]) {
        contractMap[contractId] = {
          contract_id: contractId,
          cycle_label: tabLabel,
          program: note.program || null,
          start_date: note.start_date,
          notes: []
        };
      }

      contractMap[contractId].notes.push({
        id: note.id,
        date: note.note_date,
        type: note.note_type,
        cycle: cycleLabel,
        wins: note.wins,
        issues: note.issues,
        focus: note.focus,
        author: note.author_name || note.author_email,
        created: note.created,
        scheduled_on: note.scheduled_on
      });
    }

    // Convert to array, sort by start_date DESC (newest first)
    const cycles = Object.values(contractMap).sort((a, b) => {
      const dateA = new Date(a.start_date || 0);
      const dateB = new Date(b.start_date || 0);
      return dateB - dateA;
    });
    send(res, 200, { cycles });
  } catch (e) {
    console.error('[/api/clients/:id/notes-by-cycle error]', e.message);
    err(res, 500, 'Failed to load notes: ' + e.message);
  }
});
/* ---------- Final LID Stats (2026-11-03) ----------
   The post-visit scorecard: six measures for a baseline period ("Before") against the
   visit week ("After"). Difference = After − Before, computed by whoever displays it.
   Anyone who can complete a visit can add one; admins/leads or the person who entered it
   can edit; only admins delete (same trust rule as notes). History imported from the
   Coach Master File arrives via importLidStatsSeed() below. */
const LID_METRICS = ['elr', 'align', 'fuel', 'brake', 'marks', 'cp_day'];
const LID_COLS = `id, client_id, visit_id, store_label, location, coach_id, coach_name, visit_label, visit_date, baseline_label,
  ${LID_METRICS.map(k => `before_${k}, after_${k}`).join(', ')}, notes, source, source_line, created, created_by, updated, updated_by`;
function lidNum(v){
  if(v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function lidFields(body, cl){
  const f = {};
  for(const k of LID_METRICS){
    if(body['before_' + k] !== undefined) f['before_' + k] = lidNum(body['before_' + k]);
    if(body['after_' + k] !== undefined) f['after_' + k] = lidNum(body['after_' + k]);
  }
  for(const k of ['visit_label', 'baseline_label', 'notes', 'location']) if(body[k] !== undefined) f[k] = String(body[k] || '').trim().slice(0, k === 'notes' ? 2000 : 120);
  if(body.visit_date !== undefined) f.visit_date = /^\d{4}-\d{2}-\d{2}$/.test(body.visit_date || '') ? body.visit_date : null;
  if(body.visit_id !== undefined){
    const vid = body.visit_id ? +body.visit_id : null;
    if(vid){
      const v = db.prepare('SELECT id, client_id FROM visits WHERE id=?').get(vid);
      if(!v || v.client_id !== cl.id) return { error: 'That visit does not belong to this client' };
    }
    f.visit_id = vid;
  }
  if(body.coach_id !== undefined){
    const co = body.coach_id ? getCoach(String(body.coach_id)) : null;
    if(body.coach_id && !co) return { error: 'unknown coach' };
    f.coach_id = co ? co.id : null;
    f.coach_name = co ? co.name : String(body.coach_name || '').trim().slice(0, 80);
  }
  return { f };
}
route('POST', /^\/api\/clients\/(\d+)\/lid-stats$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=? AND deleted_at IS NULL').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  const r = lidFields(body || {}, cl); if(r.error) return err(res, 400, r.error);
  const f = r.f;
  if(!LID_METRICS.some(k => f['before_' + k] != null || f['after_' + k] != null)) return err(res, 400, 'Enter at least one number');
  if(f.coach_id === undefined && user.coach_id){ const co = getCoach(user.coach_id); if(co){ f.coach_id = co.id; f.coach_name = co.name; } }
  const now = new Date().toISOString();
  Object.assign(f, { client_id: cl.id, store_label: cl.name, source: 'app', created: now, created_by: user.email });
  const cols = Object.keys(f);
  const out = db.prepare(`INSERT INTO lid_stats(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`).run(...cols.map(k => f[k]));
  log(user.email, 'lid_stats.add', { clientId: cl.id, name: cl.name, id: Number(out.lastInsertRowid), visitLabel: f.visit_label || null });
  send(res, 200, { ok: true, id: Number(out.lastInsertRowid) });
});
route('PATCH', /^\/api\/lid-stats\/(\d+)$/, ['admin','lead','coach'], (req, res, m, body, user) => {
  const row = db.prepare('SELECT * FROM lid_stats WHERE id=?').get(+m[1]);
  if(!row) return err(res, 404, 'not found');
  if(!(user.role === 'admin' || user.role === 'lead' || row.created_by === user.email)) return err(res, 403, 'Only an admin, a lead, or the person who entered these stats can edit them');
  body = body || {};
  // Admin only: move an imported row to a different client, or unlink it (back to Admin › Data).
  let clientId = row.client_id;
  if(body.client_id !== undefined){
    if(user.role !== 'admin') return err(res, 403, 'Only an admin can move stats to another client');
    if(body.client_id){ const c2 = db.prepare('SELECT id FROM clients WHERE id=? AND deleted_at IS NULL').get(+body.client_id); if(!c2) return err(res, 400, 'unknown client'); clientId = c2.id; }
    else clientId = null;
  }
  const cl = clientId ? db.prepare('SELECT * FROM clients WHERE id=?').get(clientId) : { id: null };
  const r = lidFields(body, cl); if(r.error) return err(res, 400, r.error);
  const f = r.f;
  if(clientId !== row.client_id){ f.client_id = clientId; if(clientId === null) f.unmatched_hidden = 0; if(row.visit_id) f.visit_id = null; }
  f.updated = new Date().toISOString(); f.updated_by = user.email;
  const cols = Object.keys(f);
  db.prepare(`UPDATE lid_stats SET ${cols.map(k => k + '=?').join(', ')} WHERE id=?`).run(...cols.map(k => f[k]), row.id);
  log(user.email, 'lid_stats.edit', { id: row.id, clientId: row.client_id, movedTo: clientId !== row.client_id ? clientId : undefined, fields: cols });
  send(res, 200, { ok: true });
});
route('DELETE', /^\/api\/lid-stats\/(\d+)$/, ['admin'], (req, res, m, body, user) => {
  const row = db.prepare('SELECT * FROM lid_stats WHERE id=?').get(+m[1]);
  if(!row) return err(res, 404, 'not found');
  db.prepare('DELETE FROM lid_stats WHERE id=?').run(row.id);
  log(user.email, 'lid_stats.delete', { id: row.id, clientId: row.client_id, row });
  send(res, 200, { ok: true });
});
// Imported history whose store didn't match a client, grouped by how the store was written.
route('GET', /^\/api\/admin\/lid-stats\/unmatched$/, ['admin'], (req, res) => {
  const groups = db.prepare(`SELECT store_label, COUNT(*) n, MIN(visit_date) first_date, MAX(visit_date) last_date,
      GROUP_CONCAT(DISTINCT NULLIF(coach_name,'')) coaches, MAX(unmatched_hidden) hidden
    FROM lid_stats WHERE client_id IS NULL GROUP BY store_label ORDER BY MAX(COALESCE(visit_date,'')) DESC`).all();
  const totals = db.prepare(`SELECT COUNT(*) total, SUM(CASE WHEN client_id IS NOT NULL THEN 1 ELSE 0 END) linked FROM lid_stats`).get();
  send(res, 200, { groups, totals });
});
route('POST', /^\/api\/admin\/lid-stats\/link$/, ['admin'], (req, res, m, body, user) => {
  const label = String((body && body.store_label) || '');
  const cl = body && body.client_id ? db.prepare('SELECT id, name FROM clients WHERE id=? AND deleted_at IS NULL').get(+body.client_id) : null;
  if(!cl) return err(res, 400, 'Pick a client');
  const n = db.prepare('UPDATE lid_stats SET client_id=?, unmatched_hidden=0, updated=?, updated_by=? WHERE client_id IS NULL AND store_label=?')
    .run(cl.id, new Date().toISOString(), user.email, label).changes;
  log(user.email, 'lid_stats.link', { storeLabel: label, clientId: cl.id, client: cl.name, rows: n });
  send(res, 200, { ok: true, linked: n });
});
route('POST', /^\/api\/admin\/lid-stats\/hide$/, ['admin'], (req, res, m, body, user) => {
  const label = String((body && body.store_label) || '');
  const n = db.prepare('UPDATE lid_stats SET unmatched_hidden=? WHERE client_id IS NULL AND store_label=?').run(body && body.hidden === false ? 0 : 1, label).changes;
  send(res, 200, { ok: true, rows: n });
});
/* One-time import of the Coach Master File "Final LID Stats" tab (seed/final_lid_stats.json,
   parsed from the sheet on 2026-11-03: 1,345 visits, 2019 → 2026, exact duplicate blocks
   dropped). Each store is matched to a client with the same matcher Sheet Recon uses; rows
   that don't match are kept with no client for Admin › Data. Guarded by a meta flag. */
function importLidStatsSeed(){
  if(getMeta('lid_stats_imported_v1')) return;
  const file = path.join(__dirname, 'seed', 'final_lid_stats.json');
  if(!fs.existsSync(file)) return;
  let seed;
  try{ seed = JSON.parse(fs.readFileSync(file, 'utf8')); }catch(e){ console.error('LID stats seed unreadable:', e.message); return; }
  const recs = (seed && seed.records) || [];
  const sheetMatch = buildSheetLabelMatcher();
  // A one-word client name ("Mills -") would swallow every store that contains the word,
  // so a match on a single-token name only counts when it is exact.
  const match = label => { const h = sheetMatch(label); return h && (h.t.length >= 2 || h.n === reconNorm(label)) ? h : null; };
  const cols = ['client_id','store_label','location','coach_name','visit_label','visit_date','baseline_label',
    ...LID_METRICS.flatMap(k => ['before_' + k, 'after_' + k]), 'notes','source','source_line','raw','created','created_by'];
  const ins = db.prepare(`INSERT INTO lid_stats(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`);
  const now = new Date().toISOString();
  let matched = 0;
  db.exec('BEGIN');
  try{
    for(const r of recs){
      const hit = match(r.store_raw || r.store) || (r.store && r.store !== r.store_raw ? match(r.store) : null);
      if(hit) matched++;
      const v = { client_id: hit ? hit.id : null, store_label: r.store || r.store_raw || '', location: r.location || '', coach_name: r.coach || '',
        visit_label: r.visit_label || '', visit_date: r.visit_date || null, baseline_label: r.baseline || '', notes: r.notes || '',
        source: 'sheet', source_line: r.line || null, raw: JSON.stringify(r.raw || null), created: now, created_by: 'import:coach-master-file' };
      LID_METRICS.forEach((k, i) => { v['before_' + k] = r.before ? r.before[i] : null; v['after_' + k] = r.after ? r.after[i] : null; });
      ins.run(...cols.map(c => v[c] === undefined ? null : v[c]));
    }
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); console.error('LID stats import failed:', e.message); return; }
  setMeta('lid_stats_imported_v1', now);
  log('system', 'lid_stats.import', { records: recs.length, matched, unmatched: recs.length - matched });
  console.log(`✅ Final LID Stats imported: ${recs.length} visits, ${matched} matched to a client, ${recs.length - matched} waiting in Admin › Data`);
}
const NOTE_TYPES = ['Coaching Call', 'LID', 'General']; // LID is legacy: readable, no longer created by the UI
/* A note's store must be one the client's contracts actually cover — the UI only offers
 * those, and anything else (a stale dropdown, a hand-rolled request) is dropped rather
 * than saved, so the store field stays a reliable filter. */
function clientStoreList(clientId){
  const out = [];
  const add = raw => { const t = String(raw || '').trim(); if(t && !out.some(x => x.toLowerCase() === t.toLowerCase())) out.push(t); };
  for(const row of db.prepare('SELECT stores FROM contracts WHERE client_id=?').all(clientId)){
    try{ const a = JSON.parse(row.stores || '[]'); if(Array.isArray(a)) a.forEach(add); }catch(_){}
  }
  // Plenty of multi-rooftop clients never had contracts.stores filled in, but their visits
  // already carry a store from the sheet import. Those count too, so the picker shows up
  // wherever the history proves there is more than one rooftop.
  for(const row of db.prepare("SELECT DISTINCT store FROM visits WHERE client_id=? AND store IS NOT NULL AND store<>''").all(clientId)) add(row.store);
  return out;
}
function noteStore(clientId, raw){
  const want = String(raw || '').trim();
  if(!want) return null;
  return clientStoreList(clientId).find(s => s.toLowerCase() === want.toLowerCase()) || null;
}
route('POST', /^\/api\/clients\/(\d+)\/notes$/, ['admin','lead','sales','coach'], (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  const text = String(body.body || '').trim();
  if(!text) return err(res, 400, 'note text required');
  const noteDate = /^\d{4}-\d{2}-\d{2}$/.test(body.note_date || '') ? body.note_date : new Date().toISOString().slice(0,10);
  const noteType = NOTE_TYPES.includes(body.note_type) ? body.note_type : 'Coaching Call';
  // A manually-logged LID note carries the same structured shape as a completed visit.
  const wins = body.wins ? String(body.wins).trim() : null;
  const issues = body.issues ? String(body.issues).trim() : null;
  const focus = body.focus ? String(body.focus).trim() : null;
  const store = noteStore(cl.id, body.store);
  let forMonth = null;
  if(noteType === 'Coaching Call'){
    forMonth = /^\d{4}-\d{2}$/.test(body.for_month || '') ? body.for_month : noteDate.slice(0,7);
    if(forMonth > noteDate.slice(0,7)) return err(res, 400, `A call made on ${noteDate} can't count toward ${forMonth} — that month hadn't started yet`);
  }
  const r = db.prepare('INSERT INTO client_notes(client_id,note_date,for_month,note_type,author_email,author_name,body,wins,issues,focus,store,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(cl.id, noteDate, forMonth, noteType, user.email, user.name, text, wins, issues, focus, store, new Date().toISOString());
  log(user.email, 'client.note_add', { clientId: cl.id, name: cl.name, noteDate, forMonth, noteType, store });
  send(res, 200, { ok: true, id: Number(r.lastInsertRowid) });
});
route('PATCH', /^\/api\/clients\/(\d+)\/notes\/(\d+)$/, ['admin'], (req, res, m, body, user) => {
  const note = db.prepare('SELECT * FROM client_notes WHERE id=? AND client_id=?').get(+m[2], +m[1]);
  if(!note) return err(res, 404, 'not found');
  const f = {};
  if(body.body !== undefined){ const t = String(body.body).trim(); if(!t) return err(res, 400, 'note text required'); f.body = t; }
  if(body.note_date !== undefined){ if(!/^\d{4}-\d{2}-\d{2}$/.test(body.note_date)) return err(res, 400, 'bad date'); f.note_date = body.note_date; }
  if(body.note_type !== undefined){ if(!NOTE_TYPES.includes(body.note_type)) return err(res, 400, 'bad type'); f.note_type = body.note_type; }
  if(body.store !== undefined) f.store = noteStore(note.client_id, body.store);
  if(body.for_month !== undefined){
    const fm = String(body.for_month || '').trim();
    if(fm && !/^\d{4}-\d{2}$/.test(fm)) return err(res, 400, 'bad month');
    f.for_month = fm || null;
  }
  {
    const type = f.note_type || note.note_type, date = f.note_date || note.note_date;
    const fm = f.for_month !== undefined ? f.for_month : note.for_month;
    if(type === 'Coaching Call' && fm && fm > date.slice(0,7)) return err(res, 400, `A call made on ${date} can't count toward ${fm} — that month hadn't started yet`);
  }
  if(Object.keys(f).length){
    f.edited = new Date().toISOString();
    db.prepare(`UPDATE client_notes SET ${Object.keys(f).map(k=>k+'=?').join(',')} WHERE id=?`)
      .run(...Object.values(f), note.id);
    log(user.email, 'client.note_edit', { clientId: note.client_id, noteId: note.id, ...f });
  }
  send(res, 200, { ok: true });
});
route('DELETE', /^\/api\/clients\/(\d+)\/notes\/(\d+)$/, ['admin'], (req, res, m, body, user) => {
  const note = db.prepare('SELECT * FROM client_notes WHERE id=? AND client_id=?').get(+m[2], +m[1]);
  if(!note) return err(res, 404, 'not found');
  db.prepare('DELETE FROM client_notes WHERE id=?').run(note.id);
  log(user.email, 'client.note_delete', { clientId: note.client_id, noteId: note.id });
  send(res, 200, { ok: true });
});

/* ---------- Keap notes import (preview-then-approve) ----------
 * Keap's /v1/notes endpoint mixes real human coaching notes in with a much
 * larger volume of sales/system noise (webform logs, dedupe entries, "no
 * contact made" call logs) that all carry user_id:0. We treat "a real,
 * non-zero user_id" as the signal for "a person actually typed this" rather
 * than matching on title text, since real coaching content sometimes has a
 * vague/unrelated-looking title. Nothing gets written to client_notes until
 * an admin reviews the exact list and picks which notes to bring in. */
async function fetchKeapNoteCandidates(cl){
  if(!KEAP_TOKEN) return { ok:false, error:'KEAP_TOKEN is not configured on this server.' };
  if(!cl.keap_id) return { ok:false, error:'This client has no linked Keap company id yet.' };
  const already = new Set(db.prepare('SELECT keap_note_id FROM client_notes WHERE keap_note_id IS NOT NULL').all().map(r => r.keap_note_id));
  const all = [];
  let offset = 0;
  const PAGE = 200, MAX_PAGES = 15; // 3000 notes ceiling per client — generous for any single dealer
  for(let page = 0; page < MAX_PAGES; page++){
    const r = await keapGet(`/v1/notes?company_id=${encodeURIComponent(cl.keap_id)}&limit=${PAGE}&offset=${offset}`);
    if(!r.ok) return { ok:false, error: `Keap returned an error (HTTP ${r.status || 'network'}) while fetching notes.` };
    const batch = (r.json && r.json.notes) || [];
    all.push(...batch);
    if(batch.length < PAGE) break;
    offset += PAGE;
  }
  const excluded = [];
  const candidates = [];
  for(const n of all){
    const keapId = String(n.id);
    const isReal = n.user_id && Number(n.user_id) !== 0;
    if(!isReal){ excluded.push({ keap_note_id: keapId, title: n.title || '', reason: 'system/no author (user_id 0)' }); continue; }
    if(already.has(keapId)){ excluded.push({ keap_note_id: keapId, title: n.title || '', reason: 'already imported' }); continue; }
    const when = n.date_created || n.last_updated || '';
    candidates.push({
      keap_note_id: keapId,
      title: n.title || '',
      body: n.body || '',
      author_name: n.user_name || (n.created_by && n.created_by.name) || '',
      note_date: /^\d{4}-\d{2}-\d{2}/.test(when) ? when.slice(0,10) : new Date().toISOString().slice(0,10),
    });
  }
  return { ok:true, candidates, excludedCount: excluded.length, totalFetched: all.length };
}
route('GET', /^\/api\/clients\/(\d+)\/keap-notes-preview$/, ['admin','lead'], async (req, res, m) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  fetchKeapNoteCandidates(cl).then(r => {
    if(!r.ok) return err(res, 400, r.error);
    send(res, 200, { candidates: r.candidates, excludedCount: r.excludedCount, totalFetched: r.totalFetched });
  }).catch(e => err(res, 500, String(e && e.message || e)));
});
route('POST', /^\/api\/clients\/(\d+)\/keap-notes-import$/, ['admin','lead'], async (req, res, m, body, user) => {
  const cl = db.prepare('SELECT * FROM clients WHERE id=?').get(+m[1]);
  if(!cl) return err(res, 404, 'not found');
  const wantIds = new Set((body.noteIds || []).map(String));
  if(!wantIds.size) return err(res, 400, 'no notes selected');
  fetchKeapNoteCandidates(cl).then(r => {
    if(!r.ok) return err(res, 400, r.error);
    let imported = 0;
    const now = new Date().toISOString();
    const ins = db.prepare(`INSERT INTO client_notes(client_id,note_date,note_type,author_email,author_name,body,created,source,keap_note_id)
      VALUES(?,?,?,?,?,?,?,'keap',?)`);
    for(const c of r.candidates){
      if(!wantIds.has(c.keap_note_id)) continue;
      // keap_note_id has a unique index — a re-import of an already-picked note is a
      // silent no-op here rather than a duplicate row or a thrown error.
      try{ ins.run(cl.id, c.note_date, 'Coaching Call', 'keap-import', c.author_name, c.title ? `${c.title}\n\n${c.body}` : c.body, now, c.keap_note_id); imported++; }
      catch(e){ /* unique constraint — already imported, skip */ }
    }
    log(user.email, 'client.keap_notes_import', { clientId: cl.id, name: cl.name, imported, requested: wantIds.size });
    send(res, 200, { ok:true, imported });
  }).catch(e => err(res, 500, String(e && e.message || e)));
});

/* ================= Keap webhook receiver ================= */
/* Keap Classic verification is handled entirely at the HTTP layer below (the
 * X-Hook-Secret echo) per RESTHooks.org's Immediate Confirmation pattern —
 * nothing here needs to deal with verification anymore. This function only
 * ever sees real subscription events. */
async function handleKeapWebhook(req, res, rawBody){
  let events;
  try{ events = JSON.parse(rawBody || '[]'); }catch(e){ events = []; }
  if(!Array.isArray(events)) events = [events];

  for(const evt of events){
    const eventKey = evt.event_key || evt.eventKey || '';
    const objectId = extractKeapObjectId(evt);

    const eventRow = db.prepare('INSERT INTO keap_events(ts,event_key,object_id,raw) VALUES(?,?,?,?)')
      .run(new Date().toISOString(), eventKey || '(unknown)', objectId != null ? String(objectId) : '', JSON.stringify(evt).slice(0, 4000));

    try{
      let result = null;
      if(eventKey === 'subscription.add' && objectId){
        result = await onSubscriptionAdd(objectId);
      } else if((eventKey === 'subscription.edit' || eventKey === 'subscription.delete') && objectId){
        result = await onSubscriptionChange(objectId, eventKey);
      }
      // other event keys (contact.*, order.*, invoice.*) are logged to keap_events but not
      // acted on yet — safe to extend here later.
      recordKeapEventOutcome(eventRow.lastInsertRowid, result);
    }catch(e){
      // Never let one bad event take down the batch (or silently vanish) — the raw
      // payload is already saved above, so it's always reprocessable once the bug's fixed.
      console.error('keap webhook: failed to handle event', eventKey, objectId, e);
      db.prepare('UPDATE keap_events SET handled=? WHERE id=?').run('error: ' + String(e && e.message || e).slice(0, 200), eventRow.lastInsertRowid);
    }
  }
  send(res, 200, { ok: true });
}
/* Turns whatever onSubscriptionAdd/onSubscriptionChange returned into the two
 * columns the Admin diagnostics table shows: a plain-English handled status, and
 * a resolved company/client name (blank if nothing could be resolved — itself a
 * useful signal that the Keap lookup failed rather than that nothing happened). */
function recordKeapEventOutcome(eventId, result){
  const handled = !result ? 'ok — no action needed for this event type'
    : result.error ? 'error: ' + result.error
    : result.skipped ? 'skipped — ' + (result.reason || 'already handled')
    : result.found === false ? 'no matching contract found (still pending, or unrelated)'
    : 'ok';
  const companyName = (result && (result.companyName || result.clientName)) || '';
  db.prepare('UPDATE keap_events SET handled=?, company_name=? WHERE id=?').run(handled, companyName, eventId);
}
/* Keap's REST hooks send object_keys as an array of OBJECTS (e.g. {id, apiUrl}),
 * not bare IDs — a payload-shape assumption we got wrong on first build, which
 * silently swallowed every subscription.add/edit event (object_id stored as the
 * literal string "[object Object]", and the downstream Keap API call built from it
 * always 404'd). Unwrap whatever shape shows up rather than assuming one. */
function extractKeapObjectId(evt){
  const raw = (evt.object_keys && evt.object_keys[0]) ?? (evt.objectKeys && evt.objectKeys[0]) ?? evt.object_key ?? evt.id ?? evt.subscription_id ?? null;
  if(raw != null && typeof raw === 'object') return raw.id ?? raw.objectId ?? raw.object_id ?? raw.key ?? null;
  return raw;
}

/* Shared by the webhook path (which has only a subscription ID and must fetch it)
 * and the backfill sweep below (which already has the full subscription object from
 * a list call, so it skips the redundant single-subscription fetch). Both funnel
 * through here so "what counts as already tracked" and "how we enrich company/contact
 * name" only ever lives in one place. */
/* Not every subscription in the Keap account is one of ours — only the real
 * "Sub - Chris Collins' Signature Coaching" product should ever land in Unassigned
 * Clients. Matched loosely (lowercased, punctuation-tolerant substring check) rather
 * than an exact string, so a stray apostrophe/quote-character difference in Keap
 * doesn't silently break the filter. */
function isCoachingSubscriptionProduct(name){
  const n = String(name || '').toLowerCase();
  return n.includes('chris collins') && n.includes('signature coaching');
}
async function keapGetProductName(s){
  const pid = s.product_id || s.subscription_plan_id;
  if(!pid) return '';
  // Resolved through the cached list-based lookup (keapFindProductById, defined
  // below) rather than a direct /v1/products/{id} fetch — see the comment on that
  // function for why: the single-item GET pattern is already proven broken for
  // subscriptions on this account, so this never trusts it for products either.
  const r = await keapFindProductById(pid);
  if(!r.ok) return '';
  const pj = r.json || {};
  return pj.product_name || pj.name || '';
}
async function queueSubscriptionAsPending(s, opts = {}){
  const subId = String(s.id);
  const existingContract = db.prepare('SELECT id FROM contracts WHERE keap_subscription_id=?').get(subId);
  if(existingContract) return { subId, skipped: true, reason: 'already has a real contract' };
  const already = db.prepare('SELECT id, status FROM pending_clients WHERE keap_subscription_id=?').get(subId);
  // Normal webhook/backfill delivery: a pending item already queued (even a blank/
  // placeholder one from a past failed lookup) is left alone — don't silently re-run
  // enrichment on every retry. opts.force (used by the admin "Reprocess" button)
  // overrides this on purpose: a human explicitly asked to re-fetch and refresh it.
  // An ignored row blocks re-queueing on purpose, but say so distinctly — "nothing
  // happened" is the single most confusing outcome of a manual backfill.
  // Ignored by the app (not a person) and active again in Keap: put it back in the queue.
  if(already && !opts.force && already.status === 'ignored' && s.active){
    const row = db.prepare('SELECT ignored_by, resolved_client_id FROM pending_clients WHERE id=?').get(already.id);
    const live = row && row.resolved_client_id && db.prepare("SELECT 1 FROM contracts WHERE client_id=? AND status IN ('active','upcoming') AND archived_at IS NULL").get(row.resolved_client_id);
    if(row && (row.ignored_by === 'keap-inactive' || (row.ignored_by === 'auto-match' && !live))){
      db.prepare("UPDATE pending_clients SET status='pending', ignored_by=NULL WHERE id=?").run(already.id);
      log('keap.backfill', 'pendingclient.requeued', { pendingId: already.id, subId, why: row.ignored_by });
      return { subId, requeued: true, companyName: '', startDate: s.start_date || null, active: true };
    }
  }
  if(already && !opts.force) return { subId, skipped: true, reason: already.status === 'ignored' ? 'previously ignored' : 'already queued' };

  // Only real, currently-active Signature Coaching subscriptions belong in Unassigned
  // Clients — anything cancelled, or any other Keap product entirely, is skipped here
  // (not an error — most subscriptions in the account are expected to not match).
  if(!s.active) return { subId, skipped: true, reason: 'subscription is cancelled/inactive' };
  const productName = await keapGetProductName(s);
  if(!isCoachingSubscriptionProduct(productName)){
    return { subId, skipped: true, reason: `product "${productName || '(unknown product)'}" is not Chris Collins' Signature Coaching` };
  }

  let companyName = '', contactName = '';
  if(s.contact_id){
    const c = await keapGet(`/v1/contacts/${s.contact_id}?optional_properties=company`);
    if(c.ok){
      const cj = c.json || {};
      companyName = cj.company?.company_name || '';
      contactName = [cj.given_name, cj.family_name].filter(Boolean).join(' ');
    }
    // If we didn't get a company name from the person lookup, try the same id as a company
    // (Keap subscriptions on company records have contact_id = company id)
    if(!companyName){
      const co = await keapGet(`/v1/companies/${s.contact_id}`);
      if(co.ok && co.json && co.json.company_name){
        companyName = co.json.company_name;
      }
    }
  }
  const resolvedCompanyId = await keapResolveCompanyId(s.contact_id);
  db.prepare(`INSERT INTO pending_clients
    (keap_subscription_id,keap_contact_id,keap_company_id,company_name,contact_name,product_desc,billing_amount,billing_cycle,billing_frequency,start_date,status,created)
    VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?)
    ON CONFLICT(keap_subscription_id) DO UPDATE SET
      keap_contact_id=excluded.keap_contact_id, keap_company_id=excluded.keap_company_id,
      company_name=excluded.company_name, contact_name=excluded.contact_name,
      product_desc=excluded.product_desc, billing_amount=excluded.billing_amount,
      billing_cycle=excluded.billing_cycle, billing_frequency=excluded.billing_frequency,
      start_date=excluded.start_date, status='pending'
    WHERE pending_clients.status != 'assigned'`)
    .run(subId, s.contact_id ? String(s.contact_id) : null, resolvedCompanyId || '', companyName, contactName,
      productName || (s.subscription_plan_id ? String(s.subscription_plan_id) : (s.product_id ? String(s.product_id) : '')),
      Number(s.billing_amount) || null, s.billing_cycle || '', s.billing_frequency || null, s.start_date || null,
      new Date().toISOString());
  log('keap.webhook', 'pendingclient.queued', { subId, companyName, contactName, productName, forced: !!opts.force });
  return { subId, companyName, contactName, startDate: s.start_date || null, active: !!s.active, productName };
}
/* Keap's REST v1 "get one subscription by id" endpoint (GET /v1/subscriptions/{id})
 * does not work against this account — confirmed directly: it 404s even for an id
 * the LIST endpoint just proved exists, with or without a trailing slash, and an
 * `?id=` query filter is silently ignored (Keap just returns its default full list).
 * The list endpoint itself works fine and returns every field we need (contact_id,
 * billing_amount, billing_cycle, product_id, start_date, active), so every lookup
 * that used to be a single-item fetch now finds its record in a cached full listing
 * instead. Cache is short-lived (60s) so a burst of webhook events for the same
 * moment in time shares one Keap round-trip instead of re-listing per event.
 */
let _subsCache = { at: 0, subs: null };
async function keapFindSubscriptionById(subId, opts = {}){
  const now = Date.now();
  if(opts.force || !_subsCache.subs || (now - _subsCache.at) > 60000){
    const listing = await keapListAllSubscriptions();
    if(!listing.ok) return { ok:false, error: listing.error };
    _subsCache = { at: now, subs: listing.subs };
  }
  const match = _subsCache.subs.find(s => String(s.id) === String(subId));
  if(!match){
    // One retry with a forced fresh list — covers the case where this is a
    // brand-new subscription created after our cache snapshot.
    if(!opts._retried){
      return keapFindSubscriptionById(subId, { force: true, _retried: true });
    }
    return { ok:false, status: 404, error: 'not found in Keap subscriptions list' };
  }
  return { ok:true, status: 200, json: match };
}
async function onSubscriptionAdd(subId, opts = {}){
  const sub = await keapFindSubscriptionById(subId);
  if(!sub.ok) return { subId, error: `keap lookup failed (${sub.error || sub.status}) — nothing was queued or changed` };
  return queueSubscriptionAsPending({ ...(sub.json || {}), id: subId }, opts);
}
/* Resolve company ID from Keap subscription data.
 * The subscription's contact_id may be either a person contact or the company itself.
 * Try fetching as a person first (get their company), then try as a company directly. */
async function keapResolveCompanyId(contactId){
  if(!KEAP_TOKEN || !contactId) return null;
  try {
    // Try as a person contact first
    const contactRes = await keapGet(`/v1/contacts/${encodeURIComponent(contactId)}?optional_properties=company`);
    if(contactRes.ok && contactRes.json && contactRes.json.company && contactRes.json.company.id){
      return String(contactRes.json.company.id);
    }
    // Try as a company directly
    const companyRes = await keapGet(`/v1/companies/${encodeURIComponent(contactId)}`);
    if(companyRes.ok && companyRes.json && companyRes.json.id){
      return String(companyRes.json.id);
    }
  } catch(e) {
    console.error('Company ID resolution failed:', e.message);
  }
  return null;
}
/* Same list-based fix as keapFindSubscriptionById above, applied to products — Keap's
 * single-item "get one product by id" may have the same broken-GET-by-id shape we
 * already proved for subscriptions, so keapGetProductName below never trusts a direct
 * /v1/products/{id} fetch; it always resolves through this cached full listing. */
let _productsCache = { at: 0, products: null };
async function keapListAllProducts(){
  const PAGE = 200, MAX_PAGES = 25;
  const all = [];
  let offset = 0, hitCap = false;
  for(let page = 0; page < MAX_PAGES; page++){
    const r = await keapGet(`/v1/products?limit=${PAGE}&offset=${offset}`);
    if(!r.ok) return { ok:false, error: `Keap returned an error (HTTP ${r.status || 'network'}) while listing products.` };
    const batch = (r.json && (r.json.products || r.json.results)) || (Array.isArray(r.json) ? r.json : []);
    all.push(...batch);
    if(batch.length < PAGE) break;
    offset += PAGE;
    if(page === MAX_PAGES - 1) hitCap = true;
  }
  return { ok:true, products: all, hitCap };
}
async function keapFindProductById(productId, opts = {}){
  if(!productId) return { ok:false, status:400, error:'no product id' };
  const now = Date.now();
  if(opts.force || !_productsCache.products || (now - _productsCache.at) > 60000){
    const listing = await keapListAllProducts();
    if(!listing.ok) return { ok:false, error: listing.error };
    _productsCache = { at: now, products: listing.products };
  }
  const match = _productsCache.products.find(p => String(p.id) === String(productId));
  if(!match){
    if(!opts._retried) return keapFindProductById(productId, { force: true, _retried: true });
    return { ok:false, status: 404, error: 'not found in Keap products list' };
  }
  return { ok:true, status: 200, json: match };
}
/* Product names encode the real visit cadence in words (e.g. "...and Quarterly
 * Live-in-Drive") — that's the authoritative source, since a subscription can be
 * BILLED monthly for a program that's actually visited quarterly (billing_cycle
 * reflects payment frequency, not visit frequency). Only falls back to the
 * billing-cycle guess when the product name has no cadence keyword at all. */
function programFromProductName(name){
  const n = String(name || '').toLowerCase();
  if(n.includes('bi-annual') || n.includes('biannual') || n.includes('semi-annual')) return 'Bi-Annual';
  if(n.includes('semi-monthly') || n.includes('semimonthly')) return 'Semi-Monthly';
  if(n.includes('quarterly')) return 'Quarterly';
  if(n.includes('monthly')) return 'Monthly';
  return null;
}
async function suggestProgramForSubscription(sub){
  const name = await keapGetProductName(sub);
  const fromName = programFromProductName(name);
  if(fromName) return { guessed: fromName, basis: `the product name ("${name}")` };
  return { guessed: guessProgramFromCycle(sub.billing_cycle, sub.billing_frequency), basis: 'the billing cycle (no cadence keyword found in the product name)' };
}

/* ---------- cadence-change detector ----------
 * For every active Keap-linked contract, compare the program Keap now implies for its
 * subscription (product name first, then billing cycle — same logic as resync/relink)
 * against the contract's stored program. A mismatch means the client's subscription
 * frequency likely changed in Keap (e.g. Monthly -> Quarterly). This DETECTS and FLAGS
 * only — it never rewrites a program or a schedule (same rule as guessProgramFromCycle:
 * a wrong auto-apply would silently mutate a client's whole calendar). A human reviews
 * each flag and re-anchors with the existing per-contract "Regenerate schedule" action
 * (which re-spaces the remaining visits from the change date — the "day they change
 * frequency is the day we recalculate the cycle" rule). Reuses the 60s subscription
 * list cache, so when the nightly Keap sync ran just before it, this adds no real cost. */
async function detectCadenceChanges(){
  const out = { checked: 0, changes: [], errors: [] };
  if(!KEAP_TOKEN){ out.errors.push('KEAP_TOKEN is not configured on this server — cadence check skipped.'); return out; }
  // Exclude 'Coaching Only' contracts: that's a product type, not a visit cadence, and
  // it's billed monthly in Keap — so guessProgramFromCycle would always "suggest Monthly"
  // and falsely flag every Coaching-Only client. A genuine Coaching-Only → LID conversion
  // is a different, rarer event handled through the Unassigned/pending flow, not here.
  const rows = db.prepare("SELECT id, client_id, program, keap_subscription_id FROM contracts WHERE status='active' AND keap_subscription_id IS NOT NULL AND keap_subscription_id != '' AND program != 'Coaching Only'").all();
  for(const c of rows){
    out.checked++;
    try{
      const sub = await keapFindSubscriptionById(c.keap_subscription_id);
      if(!sub.ok){ out.errors.push(`contract ${c.id}: Keap lookup failed (${sub.error || sub.status})`); continue; }
      const sug = await suggestProgramForSubscription(sub.json);
      if(sug.guessed && sug.guessed !== c.program){
        const cl = db.prepare('SELECT name FROM clients WHERE id=?').get(c.client_id);
        out.changes.push({
          contractId: c.id, clientId: c.client_id, client: cl ? cl.name : '(unknown)',
          currentProgram: c.program, suggestedProgram: sug.guessed, basis: sug.basis,
          subId: c.keap_subscription_id,
        });
      }
      await new Promise(r => setTimeout(r, 120)); // stay well under Keap's rate limit
    }catch(e){ out.errors.push(`contract ${c.id}: ${String(e && e.message || e)}`); }
  }
  // Persist for the client-profile banner: replace the flag set wholesale (only when the
  // run wasn't a total failure), so a contract that came back into line drops its flag.
  if(out.checked > 0){
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try{
      db.exec('DELETE FROM cadence_flags');
      const ins = db.prepare('INSERT INTO cadence_flags(contract_id, suggested_program, basis, detected_at) VALUES(?,?,?,?)');
      for(const ch of out.changes) ins.run(ch.contractId, ch.suggestedProgram, ch.basis || '', now);
      db.exec('COMMIT');
    }catch(e){ db.exec('ROLLBACK'); }
  }
  return out;
}
route('GET', /^\/api\/admin\/cadence-change-audit$/, ['admin'], async (req, res) => {
  try{ send(res, 200, await detectCadenceChanges()); }
  catch(e){ err(res, 500, String(e && e.message || e)); }
});

/* ---------- backfill sweep: catch anything the webhook ever missed ----------
   Keap's list endpoints don't reliably support a "since" filter we could trust, so
   rather than guess at query params, this pulls every subscription in the account
   (paginated) and diffs it against what the app already knows. Anything with no
   matching contract AND no matching pending_clients row — whether it's a few weeks
   old (a webhook that silently failed) or start-dated in the future (added ahead of
   time) — gets queued exactly like a live webhook would. Nothing here overwrites an
   already-tracked item; that's what the per-event Reprocess button is for. */
async function keapListAllSubscriptions(){
  const PAGE = 200, MAX_PAGES = 25; // 5,000-subscription ceiling — generous for this account size
  const all = [];
  let offset = 0, hitCap = false;
  for(let page = 0; page < MAX_PAGES; page++){
    const r = await keapGet(`/v1/subscriptions?limit=${PAGE}&offset=${offset}`);
    if(!r.ok) return { ok:false, error: `Keap returned an error (HTTP ${r.status || 'network'}) while listing subscriptions.` };
    const batch = (r.json && (r.json.subscriptions || r.json.results)) || (Array.isArray(r.json) ? r.json : []);
    all.push(...batch);
    if(batch.length < PAGE) break;
    offset += PAGE;
    if(page === MAX_PAGES - 1) hitCap = true;
  }
  return { ok:true, subs: all, hitCap };
}
/* Pull every Keap subscription and queue any active Signature Coaching one the app isn't
   tracking yet — including ones start-dated in the future (signed ahead of time). Runs
   nightly (2026-12-01) so new clients never depend on a webhook arriving, and on demand
   from Admin. */
async function runKeapBackfill(actor){
  if(!KEAP_TOKEN) return { ok:false, error:'KEAP_TOKEN is not configured on this server.' };
  const listing = await keapListAllSubscriptions();
  if(!listing.ok) return { ok:false, error: listing.error };
  const summary = { ok:true, checked: listing.subs.length, queued: [], alreadyTracked: 0, previouslyIgnored: 0, notCoachingProduct: 0, cancelled: 0, errors: [], hitPageCap: !!listing.hitCap };
  for(const s of listing.subs){
    try{
      const r = await queueSubscriptionAsPending(s, { force: false });
      if(r.error) summary.errors.push(`sub ${r.subId}: ${r.error}`);
      else if(r.skipped){
        if(r.reason === 'subscription is cancelled/inactive') summary.cancelled++;
        else if(r.reason === 'previously ignored') summary.previouslyIgnored++;
        else if(r.reason && r.reason.startsWith('product ')) summary.notCoachingProduct++;
        else summary.alreadyTracked++;
      } else summary.queued.push({ subId: r.subId, companyName: r.companyName, contactName: r.contactName, startDate: r.startDate, active: r.active, productName: r.productName });
    }catch(e){ summary.errors.push(`sub ${s.id}: ${String(e && e.message || e)}`); }
    await new Promise(r => setTimeout(r, 100)); // stay well under Keap's rate limit — contact lookups add up across a full sweep
  }
  log(actor, 'keap.backfill_subscriptions', { checked: summary.checked, queuedCount: summary.queued.length, alreadyTracked: summary.alreadyTracked, notCoachingProduct: summary.notCoachingProduct, cancelled: summary.cancelled, errorCount: summary.errors.length });
  return summary;
}
route('POST', /^\/api\/admin\/keap-backfill-subscriptions$/, ['admin'], async (req, res, m, body, user) => {
  const summary = await runKeapBackfill(user.email);
  if(!summary.ok) return err(res, /not configured/.test(summary.error) ? 400 : 502, summary.error);
  send(res, 200, summary);
});

async function onSubscriptionChange(subId, eventKey, opts = {}){
  const source = opts.source || 'keap.webhook';
  const isDelete = eventKey === 'subscription.delete';
  const sub = await keapFindSubscriptionById(subId);
  // For a delete event, Keap already told us via the event itself — the subscription
  // may legitimately be gone from the list once deleted, so we don't need a successful
  // lookup to act on it. For anything else (edit events, or a manual sync poll), a
  // failed lookup — timeout, network blip, genuinely not found — must NOT be read as
  // "inactive". Report it and touch nothing.
  if(!isDelete && !sub.ok){
    return { subId, found: false, error: `keap lookup failed (${sub.error || sub.status})` };
  }
  const s = sub.json || {};
  const contract = db.prepare('SELECT * FROM contracts WHERE keap_subscription_id=?').get(String(subId));
  const stillActive = isDelete ? false : !!s.active;

  if(!contract){
    // Might be a subscription that's still in the pending queue (never assigned yet) — ignore/remove it if cancelled.
    const pc = db.prepare('SELECT id, company_name, status, ignored_by FROM pending_clients WHERE keap_subscription_id=?').get(String(subId));
    if(pc && !stillActive && pc.status === 'pending'){
      db.prepare("UPDATE pending_clients SET status='ignored', ignored_by='keap-inactive' WHERE id=?").run(pc.id);
      log(source, 'pendingclient.auto_ignored', { pendingId: pc.id, company: pc.company_name, subId, why: 'Keap reports the subscription inactive' });
    } else if(pc && stillActive && pc.status === 'ignored' && pc.ignored_by === 'keap-inactive'){
      // Ignored only because Keap briefly showed it inactive — it's active again, so back in the queue.
      db.prepare("UPDATE pending_clients SET status='pending', ignored_by=NULL WHERE id=?").run(pc.id);
      log(source, 'pendingclient.requeued', { pendingId: pc.id, company: pc.company_name, subId, why: 'Keap reports it active again' });
    }
    return { subId, found: false, companyName: pc && pc.company_name || '' };
  }
  let statusChanged = false, priceChanged = false, dateChanged = false;
  // Closed by hand when the client was archived in the app: Keap still billing must NOT
  // reopen it (that's what kept resurrecting archived clients). Flag it for the admin
  // review list instead; the flag clears itself once Keap stops billing too.
  const closedByArchive = contract.cancel_source === 'manual-archive';
  if(closedByArchive){
    if(stillActive && !contract.keap_billing_seen_at){
      db.prepare('UPDATE contracts SET keap_billing_seen_at=? WHERE id=?').run(new Date().toISOString(), contract.id);
      log(source, 'contract.keap_still_billing', { contractId: contract.id, subId });
    } else if(!stillActive && contract.keap_billing_seen_at){
      db.prepare('UPDATE contracts SET keap_billing_seen_at=NULL WHERE id=?').run(contract.id);
    }
  }
  // Active in Keap but not started yet (future start date) stays 'upcoming' — a wind-up.
  const subStart = String(s.start_date || contract.start_date || '').slice(0,10);
  const notStarted = /^\d{4}-\d{2}-\d{2}$/.test(subStart) && subStart > new Date().toISOString().slice(0,10);
  const newStatus = !stillActive ? 'cancelled' : notStarted ? 'upcoming' : 'active';
  if(!closedByArchive && contract.status !== newStatus){
    db.prepare('UPDATE contracts SET status=?, cancelled_at=? WHERE id=?')
      .run(newStatus, newStatus === 'cancelled' ? new Date().toISOString() : null, contract.id);
    log(source, 'contract.status', { contractId: contract.id, subId, status: newStatus });
    statusChanged = true;
  }
  // Only ever overwrite price on a contract we already own via keap_subscription_id —
  // never touches a contract without one (see Keap_App_Source_of_Truth_SOP.md).
  const keapAmount = Number(s.billing_amount) || null;
  if(keapAmount && Number(contract.price) !== keapAmount){
    db.prepare('UPDATE contracts SET price=? WHERE id=?').run(keapAmount, contract.id);
    log(source, 'contract.price', { contractId: contract.id, subId, oldPrice: contract.price, newPrice: keapAmount });
    priceChanged = true;
  }
  // Sync start_date from Keap — update contract if subscription date differs
  const keapStartDate = s.start_date || null;
  if(keapStartDate && contract.start_date !== keapStartDate){
    db.prepare('UPDATE contracts SET start_date=? WHERE id=?').run(keapStartDate, contract.id);
    log(source, 'contract.start_date', { contractId: contract.id, subId, oldDate: contract.start_date, newDate: keapStartDate });
    dateChanged = true;
  }
  // Roll client status up from all their contracts.
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(contract.client_id);
  if(client){
    // A client whose only live contract is still upcoming (starting soon) is active too.
    const anyActive = db.prepare("SELECT COUNT(*) c FROM contracts WHERE client_id=? AND status IN ('active','upcoming')").get(client.id).c > 0;
    const newClientStatus = anyActive ? 'active' : 'cancelled';
    if(client.status !== newClientStatus){
      db.prepare('UPDATE clients SET status=? WHERE id=?').run(newClientStatus, client.id);
      log(source, 'client.status', { clientId: client.id, name: client.name, status: newClientStatus });
    }
    // Deliberately NOT archived here (2026-09-15): a cadence change cancels the old
    // subscription and uploads a new one the same day, so at this instant a downgrade
    // and a churn look identical. Archiving is left to the nightly job, which by then
    // can see whether a replacement arrived. Going the other way is safe immediately —
    // a contract coming back to life should un-hide the client at once.
    if(anyActive && client.archived_at) reactivateClient(client, source);
  }
  // Note: we deliberately do NOT auto-delete future scheduled visits on churn — a lead
  // reviews the Inventory screen (now flagged via the client's cancelled status) and
  // removes/reassigns them by hand, so nothing gets silently wiped off the board.
  return { subId, found: true, statusChanged, priceChanged, dateChanged, clientName: client ? client.name : '' };
}
/* ---------- manual "Sync with Keap" pass ----------
   Admin-triggered refresh of every contract we already own via keap_subscription_id.
   Reuses the exact same single-subscription lookup the webhook handler uses — this
   is a bulk re-run of proven logic, not a new discovery mechanism. It never touches
   a contract that isn't already Keap-linked (that's still the manual identity-link
   review process). Runs contracts sequentially with a small delay to stay well under
   Keap's rate limits. */
async function keapSyncAllLinkedContracts(actorEmail){
  const rows = db.prepare("SELECT keap_subscription_id FROM contracts WHERE keap_subscription_id IS NOT NULL AND keap_subscription_id != ''").all();
  const summary = { checked: 0, statusChanged: 0, priceChanged: 0, notFound: 0, errors: [] };
  if(!KEAP_TOKEN){
    summary.errors.push(`KEAP_TOKEN is not configured on this server — ${rows.length} linked contract(s) were skipped, nothing was synced.`);
    return summary;
  }
  for(const row of rows){
    summary.checked++;
    try{
      const r = await onSubscriptionChange(row.keap_subscription_id, 'subscription.edit', { source: 'keap.manual_sync' });
      if(r.error) summary.errors.push(`sub ${row.keap_subscription_id}: ${r.error}`);
      else if(!r.found) summary.notFound++;
      else{
        if(r.statusChanged) summary.statusChanged++;
        if(r.priceChanged) summary.priceChanged++;
      }
    }catch(e){
      summary.errors.push(`sub ${row.keap_subscription_id}: ${String(e && e.message || e)}`);
    }
    await new Promise(r => setTimeout(r, 150)); // stay well under Keap's rate limit
  }
  const totalRevenue = db.prepare("SELECT COALESCE(SUM(price),0) t FROM contracts WHERE status='active'").get().t;
  const activeClients = db.prepare("SELECT COUNT(*) c FROM clients WHERE status='active'").get().c;
  summary.totalRevenue = totalRevenue;
  summary.activeClients = activeClients;
  log(actorEmail, 'keap.manual_sync', summary);
  return summary;
}


/* Per-contract "Extend visits" (replaces the old generate-cycle route, which used
 * 90-day math, ignored contract_id, and read "latest" by row id). Same engine as the
 * nightly rolling schedule, scoped to one contract: preview shows exactly what would
 * be added through the horizon; apply writes it. */
function contractForExtend(id){
  return db.prepare(`SELECT c.*, cl.name AS client_name FROM contracts c JOIN clients cl ON cl.id=c.client_id WHERE c.id=?`).get(+id);
}
route('GET', /^\/api\/contracts\/(\d+)\/extend\/preview$/, ['admin','lead'], (req, res, m) => {
  const c = contractForExtend(m[1]); if(!c) return err(res, 404, 'contract not found');
  const r = extendRollingSchedule(c, { dryRun: true });
  send(res, 200, { ok: true, horizon: rollingHorizon(), program: c.program, visitsPerCycle: c.visits, ...r });
});
route('POST', /^\/api\/contracts\/(\d+)\/extend$/, ['admin','lead'], (req, res, m, body, user) => {
  const c = contractForExtend(m[1]); if(!c) return err(res, 404, 'contract not found');
  if(c.status !== 'active') return err(res, 400, 'Contract is not active');
  const wd = db.prepare('SELECT notice_given_date FROM clients WHERE id=?').get(c.client_id);
  if(wd && wd.notice_given_date) return err(res, 400, 'This client is winding down (notice given) — no new visits. Use "Undo wind-down" on their profile first if they are staying.');
  const r = extendRollingSchedule(c, { dryRun: false });
  log(user.email, 'contract.extend_visits', { contractId: c.id, clientId: c.client_id, program: c.program, created: r.created });
  send(res, 200, { ok: true, horizon: rollingHorizon(), ...r });
});


/* ---------- program change (Monthly -> Semi-Monthly etc.) ----------
 * Workflow (Mike, 2026-09-15): the contract is changed in Keap FIRST; the app follows.
 * The nightly cadence detector spots the mismatch and stores a flag; the client profile
 * shows a banner that opens this flow pre-filled. The same flow is also available by
 * hand from the contract row for the rare case Keap can't express.
 *
 * Rules, in order:
 *  - Completed visits are never touched and keep their old program + cycle label.
 *  - Not-completed visits due BEFORE the effective date are left alone (still owed
 *    under the old deal), placed or not.
 *  - From the effective date: unscheduled visits under the old program are deleted;
 *    visits already PLACED on a coach's calendar keep their week and are relabelled
 *    into the first slots of the new cycle.
 *  - A fresh cycle starts at "1 of n" for the new program (a cycle is per program;
 *    progress does not carry), generated to the horizon then on to "n of n".
 *  - Coaching Only / LID (no repeating cadence): future unscheduled visits are removed,
 *    nothing is generated.
 * Everything is computed by planProgramChange (pure, no writes) so preview and apply
 * can never disagree. */
function planProgramChange(contract, toProgram, toVisits, effectiveDate){
  const n = +toVisits, iv = INTERVAL[toProgram] ?? 0;
  const eff = effectiveDate;
  const open = db.prepare('SELECT * FROM visits WHERE contract_id=? AND completed=0 ORDER BY due, id').all(contract.id);
  const keep = open.filter(v => (v.due || '') < eff);
  const after = open.filter(v => (v.due || '') >= eff);
  const placed = after.filter(v => v.cal_week).sort((a,b) => (a.cal_week||'').localeCompare(b.cal_week||''));
  const remove = after.filter(v => !v.cal_week);
  const relabel = [], create = [];
  if(n > 0 && iv > 0){
    const horizon = rollingHorizon();
    const step = iso => { const d = new Date(iso + 'T12:00:00'); d.setMonth(d.getMonth() + iv); return d.toISOString().slice(0, 10); };
    let k = 1;
    // Placed visits keep their own due date and week; they simply become 1..m of the new cycle.
    for(const p of placed){ relabel.push({ id: p.id, from: p.cycle, to: `${k} of ${n}`, due: p.due, cal_week: p.cal_week, cal_coach: p.cal_coach }); k = (k % n) + 1; }
    // New visits continue the cadence from the last kept visit (or from the effective date).
    let due = placed.length ? step(placed[placed.length - 1].due) : eff, guard = 0;
    while((due <= horizon || k !== 1) && guard < 60){
      create.push({ cycle: `${k} of ${n}`, due });
      k = (k % n) + 1; due = step(due); guard++;
    }
  } else {
    // No cadence to generate — placed future visits can't be relabelled into anything;
    // leave them for the admin to decide and just report them.
    placed.forEach(p => relabel.push({ id: p.id, from: p.cycle, to: p.cycle, due: p.due, cal_week: p.cal_week, cal_coach: p.cal_coach, untouched: true }));
  }
  return { keep, remove, relabel, create };
}
function contractForChange(id){
  return db.prepare(`SELECT c.*, cl.name AS client_name FROM contracts c JOIN clients cl ON cl.id=c.client_id WHERE c.id=?`).get(+id);
}
function parseChangeBody(body){
  const program = String(body.program || '');
  if(!PROGRAM_NAMES.includes(program)) return { error: 'unknown program' };
  const visits = body.visits != null ? +body.visits : (CYCLE_LEN[program] ?? 0);
  if(!Number.isFinite(visits) || visits < 0) return { error: 'bad visit count' };
  const effective = /^\d{4}-\d{2}-\d{2}$/.test(body.effective_date || '') ? body.effective_date : null;
  if(!effective) return { error: 'effective_date (YYYY-MM-DD) required' };
  return { program, visits, effective };
}
route('POST', /^\/api\/contracts\/(\d+)\/program-change\/preview$/, ['admin'], (req, res, m, body) => {
  const c = contractForChange(m[1]); if(!c) return err(res, 404, 'contract not found');
  const p = parseChangeBody(body || {}); if(p.error) return err(res, 400, p.error);
  const plan = planProgramChange(c, p.program, p.visits, p.effective);
  send(res, 200, { ok: true, from: { program: c.program, visits: c.visits }, to: { program: p.program, visits: p.visits }, effective_date: p.effective, horizon: rollingHorizon(),
    keep: plan.keep.length, remove: plan.remove.map(v => ({ id: v.id, cycle: v.cycle, due: v.due })), relabel: plan.relabel, create: plan.create });
});
route('POST', /^\/api\/contracts\/(\d+)\/program-change$/, ['admin'], (req, res, m, body, user) => {
  const c = contractForChange(m[1]); if(!c) return err(res, 404, 'contract not found');
  if(c.status !== 'active') return err(res, 400, 'Contract is not active');
  const p = parseChangeBody(body || {}); if(p.error) return err(res, 400, p.error);
  const plan = planProgramChange(c, p.program, p.visits, p.effective);
  const planIsNoop = plan.remove.length === 0 && plan.create.length === 0 && plan.relabel.every(r => r.untouched || r.to === r.from);
  if(planIsNoop) return err(res, 400, 'Nothing would change for that program, visit count and effective date — pick different values');
  const team = (db.prepare('SELECT team FROM visits WHERE contract_id=? AND team IS NOT NULL AND team<>\'\' ORDER BY id DESC LIMIT 1').get(c.id) || {}).team || null;
  db.exec('BEGIN');
  try{
    db.prepare('UPDATE contracts SET program=?, visits=? WHERE id=?').run(p.program, p.visits, c.id);
    const del = db.prepare('DELETE FROM visits WHERE id=?');
    for(const v of plan.remove) del.run(v.id);
    const rel = db.prepare('UPDATE visits SET program=?, cycle=?, due=? WHERE id=?');
    for(const r of plan.relabel) if(!r.untouched) rel.run(p.program, r.to, r.due, r.id);
    const ins = db.prepare(`INSERT INTO visits(client, client_id, contract_id, program, cycle, due, completed, team, source) VALUES(?,?,?,?,?,?,0,?,'program-change')`);
    for(const v of plan.create) ins.run(c.client_name, c.client_id, c.id, p.program, v.cycle, v.due, team);
    db.prepare(`INSERT INTO contract_program_changes(contract_id, from_program, from_visits, to_program, to_visits, effective_date, changed_by, source, created)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(c.id, c.program, c.visits, p.program, p.visits, p.effective, user.email, body.source === 'keap' ? 'keap' : 'manual', new Date().toISOString());
    db.prepare('DELETE FROM cadence_flags WHERE contract_id=?').run(c.id);
    db.exec('COMMIT');
  }catch(e){ db.exec('ROLLBACK'); return err(res, 500, String(e && e.message || e)); }
  log(user.email, 'contract.program_change', { contractId: c.id, client: c.client_name, from: c.program, to: p.program, effective: p.effective, removed: plan.remove.length, relabelled: plan.relabel.filter(r=>!r.untouched).length, created: plan.create.length });
  send(res, 200, { ok: true, removed: plan.remove.length, relabelled: plan.relabel.filter(r=>!r.untouched).length, created: plan.create.length });
});
route('GET', /^\/api\/contracts\/(\d+)\/program-changes$/, ['admin','lead','sales','coach'], (req, res, m) => {
  send(res, 200, db.prepare('SELECT * FROM contract_program_changes WHERE contract_id=? ORDER BY effective_date DESC, id DESC').all(+m[1]));
});

/* ================= server ================= */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if(url.pathname === '/auth/google' && req.method === 'GET'){
    if(!GOOGLE_CLIENT_ID) { res.writeHead(404); res.end('Google SSO is not configured'); return; }
    handleGoogleStart(req, res).catch(e => { console.error(e); res.writeHead(500); res.end('SSO error'); });
    return;
  }
  if(url.pathname === '/auth/google/callback' && req.method === 'GET'){
    if(!GOOGLE_CLIENT_ID) { res.writeHead(404); res.end('Google SSO is not configured'); return; }
    handleGoogleCallback(req, res, url).catch(e => { console.error(e); res.writeHead(500); res.end('SSO error'); });
    return;
  }

  if(url.pathname === '/api/webhooks/keap' && req.method === 'POST'){
    // Keap/RESTHooks.org "Immediate Confirmation" verification: when a hook is
    // (re)created, Keap sends a POST to this URL carrying an X-Hook-Secret header.
    // We must respond 200 and echo that exact header/value back — that's the
    // entire verification handshake. No separate follow-up API call is involved.
    const hookSecret = req.headers['x-hook-secret'];
    if(hookSecret){
      db.prepare('INSERT INTO keap_events(ts,event_key,object_id,raw) VALUES(?,?,?,?)')
        .run(new Date().toISOString(), '(verify-header)', '', JSON.stringify({ hookSecret }).slice(0, 4000));
      res.writeHead(200, { 'X-Hook-Secret': hookSecret, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      req.resume(); // drain body, if any
      return;
    }
    let chunks = [];
    req.on('data', d => { chunks.push(d); if(Buffer.concat(chunks).length > 2e6) req.destroy(); });
    req.on('end', () => { handleKeapWebhook(req, res, Buffer.concat(chunks).toString()).catch(e => { console.error(e); send(res, 200, { ok:true }); }); });
    return;
  }

  // API
  if(url.pathname.startsWith('/api/')){
    let chunks = [];
    req.on('data', d => { chunks.push(d); if(Buffer.concat(chunks).length > 1e6) req.destroy(); });
    req.on('end', () => {
      let body = {};
      try{ if(chunks.length) body = JSON.parse(Buffer.concat(chunks).toString()); }catch(e){}
      for(const r of routes){
        if(r.method !== req.method) continue;
        const m = r.pattern.exec(url.pathname);
        if(!m) continue;
        let user = null;
        if(r.roles){
          user = currentUser(req);
          if(!user) return err(res, 401, 'Please sign in');
          if(!r.roles.includes(user.role)) return err(res, 403, 'Insufficient permissions');
          // Sliding idle window: refresh the cookie timestamp once it's over an hour old
          if(user._cookieAge > 60*60*1000) res.setHeader('Set-Cookie', sessionCookie(String(user.id)));
        }
        try{ return r.fn(req, res, m, body, user); }
        catch(e){ console.error(e); return err(res, 500, 'Server error'); }
      }
      return err(res, 404, 'Unknown endpoint');
    });
    return;
  }
  // static
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  p = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUB, p);
  if(!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()){
    // SPA fallback
    const idx = path.join(PUB, 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(fs.readFileSync(idx));
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
/* ---------- one-time: Castle store consolidation ---------- */
/* Keap organizes these as 5 separate companies, but fulfillment is 2 clients:
   the 4 Downers Grove brands (Genesis, Hyundai, Mazda, Volkswagen) share one
   monthly visit, and Castle Subaru of Portage gets its own. Decided directly
   with Mike on 2026-08-06; recorded here (and as a note on each client) so
   the "why" survives the next person who looks at Keap and wonders why
   there's no 1:1 match. Guarded by a meta flag — runs once, ever. */
function migrateCastleStores(){
  if(getMeta('castle_stores_migrated')) return;
  const today = new Date().toISOString().slice(0, 10);
  const COACH_ID = 'bryan_bryan_hubert'; // "Bryan's team" — defaulted to the team's namesake coach
  const stores = [
    { name: 'Castle Downers Grove', note: 'Represents Castle Genesis, Castle Hyundai, Castle Mazda, and Castle Volkswagen — all Downers Grove. Keap tracks these as 4 separate companies, but fulfillment is one monthly visit covering all four brands.' },
    { name: 'Castle Subaru of Portage', note: 'Separate Castle store (Portage, not Downers Grove) — its own monthly visit, not part of the Downers Grove consolidation.' },
  ];
  for(const s of stores){
    const clientId = resolveClient(s.name, { billing_start: today });
    db.prepare('UPDATE clients SET assigned_coach_id=? WHERE id=? AND assigned_coach_id IS NULL').run(COACH_ID, clientId);
    const already = db.prepare("SELECT id FROM contracts WHERE client_id=? AND program='Monthly'").get(clientId);
    if(!already) createContractAndVisits({ clientName: s.name, program: 'Monthly', n: 12, first: today, team: 'Bryan', source: 'manual', actorEmail: 'system' });
    db.prepare('INSERT INTO client_notes(client_id,note_date,note_type,author_email,author_name,body,created) VALUES(?,?,?,?,?,?,?)')
      .run(clientId, today, 'LID', 'system', 'System', s.note, new Date().toISOString());
  }
  setMeta('castle_stores_migrated', new Date().toISOString());
  log('system', 'migrate.castle_stores', { stores: stores.map(s => s.name) });
  console.log('Castle store consolidation: created Castle Downers Grove and Castle Subaru of Portage.');
}
migrateCastleStores();

try{ importLidStatsSeed(); }catch(e){ console.error('LID stats import error:', e.message); }
server.listen(PORT, () => console.log(`Coach Fulfillment System running → http://localhost:${PORT}`));

// Re-check daily (in addition to the check db.js already runs at startup) so a new
// calendar month gets captured automatically even if the server just runs for weeks
// without a redeploy. Cheap no-op every day except the first day of a new month.
setInterval(() => { try{ ensureCurrentMonthSnapshot(); }catch(e){ console.error('monthly snapshot check failed:', e); } }, 24 * 60 * 60 * 1000);

// Nightly: Keap sync, revenue snapshot, soft-delete purge, DB backup email, admin digest.
// Anchored to a fixed UTC hour rather than "24h after whenever the process happened to
// boot" — a plain setInterval(24h) can drift for days on a host that redeploys often,
// since it never actually fires unless the process stays up a full 24h stretch. This
// recomputes the next occurrence of NIGHTLY_HOUR_UTC on every server start, so a backup
// runs at roughly the same time daily regardless of how many times the app restarts.
// Each piece is independently try/caught inside runNightlyMaintenance so one failure
// (e.g. Keap unreachable) doesn't skip the backup or the others.
const NIGHTLY_HOUR_UTC = 8; // ~3-4am US Eastern — low traffic
function msUntilNextNightlyRun(){
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), NIGHTLY_HOUR_UTC, 0, 0));
  if(next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next - now;
}
function scheduleNightly(){
  setTimeout(() => {
    runNightlyMaintenance('system.nightly').catch(e => console.error('nightly maintenance failed:', e));
    scheduleNightly();
  }, msUntilNextNightlyRun());
}
scheduleNightly();

// Startup catch-up: if the last successful backup is missing or more than 36 hours old
// (covers a redeploy that happened to land near the scheduled time and pushed it back a
// day), send one immediately instead of silently going up to a full day without a fresh
// backup on record.
(async () => {
  const last = getMeta('last_backup_at');
  const staleMs = 36 * 60 * 60 * 1000;
  if(!last || (Date.now() - new Date(last).getTime()) > staleMs){
    try{
      const r = await takeBackupAndEmail('system.startup_catchup');
      console.log('Startup catch-up backup:', r.ok ? `sent (${Math.round((r.sizeBytes||0)/1024)} KB)` : 'FAILED — ' + (r.error||'see results'));
    }catch(e){ console.error('Startup catch-up backup failed:', e.message); }
  }
})();

/* Settings endpoints for global toggles */
route('GET', /^\/api\/settings\/handoff-mode$/, ['admin','lead'], (req, res, m, body, user) => {
  const setting = db.prepare('SELECT value FROM settings WHERE key=?').get('handoff_mode_enabled');
  const enabled = setting ? Boolean(parseInt(setting.value)) : false;
  send(res, 200, { handoff_mode_enabled: enabled });
});
route('PUT', /^\/api\/settings\/handoff-mode$/, ['admin'], (req, res, m, body, user) => {
  if(body.enabled === undefined) return err(res, 400, 'enabled required');
  const val = body.enabled ? '1' : '0';
  db.prepare(`
    INSERT INTO settings(key,value,updated)
    VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated
  `).run('handoff_mode_enabled', val, new Date().toISOString());
  log(user.email, 'settings.handoff_mode', { enabled: body.enabled });
  send(res, 200, { ok: true, handoff_mode_enabled: body.enabled });
});
