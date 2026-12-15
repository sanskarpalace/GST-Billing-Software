// Vercel serverless backend for Free GST Billing Software.
//
// This replaces the local disk-based Express server (../server.js) for online
// deployment. It speaks the EXACT same /api/* contract that src/store.js
// expects, so the entire React frontend runs unchanged — the only difference
// is that data lives in Neon Postgres (see ./db.js) instead of data/*.json.
//
// Routes that only make sense on a user's own PC (open-data-folder, launch an
// update script, on-disk auto-backups, the Saved-Invoices PDF archive) are
// stubbed to degrade gracefully: the UI keeps working, those buttons just
// no-op. Your real online backup is the built-in Export / Import (full JSON),
// which is implemented for real below.
//
// Auth: a single shared password (Basic Auth) gates every route when
// APP_PASSWORD is set. The local app had no login because it only answered
// 127.0.0.1; on a public URL a gate is mandatory. See requireAuth below.

import express from 'express';
import crypto from 'crypto';
import {
  nextCounterValue, startFor, numberSeriesFor, counterKeyFor, formatDocNumber,
  businessKeyOf, getFinancialYearLabel, INVOICE_TYPES, templateTotals, clientYearToDate, findBookingConflicts,
} from '../src/utils.js';
import {
  readAll, readOne, exists, writeOne, deleteOne, moveOne,
  readProfile, writeProfile, readMeta, writeMeta, readPrefs, writePrefs, incrementMeta,
  sql,
} from './db.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));

// ---------------------------------------------------------------------------
// Login gate + roles — cookie session with DB-backed staff accounts.
//   • Staff accounts live in the `users` collection: username + salted scrypt
//     hash + role ('admin' | 'manager') + active flag. Managed in-app (admin).
//   • Env break-glass: APP_PASSWORD (user APP_USER) always logs in as admin so
//     you can never lock yourself out / bootstrap the first accounts. A shared
//     MANAGER_PASSWORD still works too while it's set (remove it once every
//     receptionist has their own account).
// Login sets a signed HttpOnly cookie; logout clears it. No Basic Auth box, so
// "Log out" actually works. Health + the auth endpoints stay open.
// ---------------------------------------------------------------------------
const safeEq = (a, b) => !!a && !!b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// --- Password hashing (scrypt; no external dependency) ---
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, salt, hash) {
  if (!salt || !hash) return false;
  const h = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return safeEq(h, hash);
}
// Never leak the hash/salt to the client.
const sanitizeUser = (u) => u && ({ id: u.id, username: u.username, name: u.name || '', role: u.role === 'admin' ? 'admin' : 'manager', active: u.active !== false, createdAt: u.createdAt, updatedAt: u.updatedAt });

// --- Signed session cookie (HMAC-SHA256 over "role.uid.expiry") ---
const SESSION_COOKIE = 'sp_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Secret: SESSION_SECRET if set, else derived from the passwords so it needs no
// extra config (rotating a password/secret invalidates existing sessions).
function sessionSecret() {
  return process.env.SESSION_SECRET
    || `${process.env.APP_PASSWORD || ''}|${process.env.MANAGER_PASSWORD || ''}|sp-session-v1`;
}
function signSession(role, uid) {
  const payload = `${role}.${uid || ''}.${Date.now() + SESSION_TTL_MS}`;
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifySession(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 4) return null;
  const [role, uid, expStr, sig] = parts;
  const expect = crypto.createHmac('sha256', sessionSecret()).update(`${role}.${uid}.${expStr}`).digest('base64url');
  if (!safeEq(sig, expect)) return null;
  const exp = parseInt(expStr, 10);
  if (!isFinite(exp) || Date.now() > exp) return null;
  if (role !== 'admin' && role !== 'manager') return null;
  return { role, uid };
}
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function cookieAttrs(req, maxAgeSec) {
  const https = String(req.headers['x-forwarded-proto'] || '').includes('https');
  const a = ['Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (https) a.push('Secure');
  a.push(`Max-Age=${maxAgeSec}`);
  return a;
}
function setSession(req, res, role, uid) {
  res.append('Set-Cookie', [`${SESSION_COOKIE}=${signSession(role, uid)}`, ...cookieAttrs(req, Math.floor(SESSION_TTL_MS / 1000))].join('; '));
}
function clearSession(req, res) {
  res.append('Set-Cookie', [`${SESSION_COOKIE}=`, ...cookieAttrs(req, 0)].join('; '));
}

// Public auth endpoints — registered BEFORE requireAuth so they're reachable
// while logged out.
app.post('/api/login', async (req, res) => {
  try {
    const username = String((req.body && req.body.username) || '').trim();
    const password = String((req.body && req.body.password) || '');
    if (!username || !password) return res.status(400).json({ error: 'Enter your username and password', code: 'bad-request' });
    let role = null, uid = null;
    // 1) DB staff account.
    try {
      const users = await readAll('users');
      const u = users.find((x) => x && x.active !== false && String(x.username || '').toLowerCase() === username.toLowerCase());
      if (u && verifyPassword(password, u.salt, u.hash)) { role = u.role === 'admin' ? 'admin' : 'manager'; uid = u.id; }
    } catch { /* DB unreachable → fall through to env break-glass */ }
    // 2) Env break-glass (admin always; shared manager only while set).
    if (!role) {
      const adminUser = (process.env.APP_USER || 'admin').toLowerCase();
      if (process.env.APP_PASSWORD && username.toLowerCase() === adminUser && safeEq(password, process.env.APP_PASSWORD)) { role = 'admin'; uid = 'env-admin'; }
      else if (process.env.MANAGER_PASSWORD && username.toLowerCase() === 'manager' && safeEq(password, process.env.MANAGER_PASSWORD)) { role = 'manager'; uid = 'env-manager'; }
    }
    if (!role) return res.status(401).json({ error: 'Incorrect username or password', code: 'bad-credentials' });
    setSession(req, res, role, uid);
    res.json({ role });
  } catch (e) {
    res.status(500).json({ error: 'Login failed', code: 'server-error' });
  }
});
app.post('/api/logout', (req, res) => { clearSession(req, res); res.json({ ok: true }); });
// whoami is public: reports the current role (or null), whether login is
// required, and the display name. It also re-checks that a staff account is
// still active, so deactivating a user logs them out on their next page load.
app.get('/api/whoami', async (req, res) => {
  const authRequired = !!process.env.APP_PASSWORD;
  if (!authRequired) return res.json({ role: 'admin', authRequired: false, user: 'admin', name: 'Admin' });
  const sess = verifySession(readCookie(req, SESSION_COOKIE));
  if (!sess) return res.json({ role: null, authRequired: true, user: null, name: null });
  let user = sess.role, name = null;
  if (sess.uid && String(sess.uid).startsWith('usr_')) {
    try {
      const u = await readOne('users', sess.uid);
      if (!u || u.active === false) return res.json({ role: null, authRequired: true, user: null, name: null });
      user = u.username; name = u.name || u.username;
    } catch { /* DB down — still honour the signed cookie */ }
  } else if (sess.uid === 'env-admin') { user = process.env.APP_USER || 'admin'; name = 'Administrator'; }
  else if (sess.uid === 'env-manager') { user = 'manager'; name = 'Manager'; }
  res.json({ role: sess.role, authRequired: true, user, name });
});
// Liveness ping — public and DB-FREE on purpose. The app's server-up heartbeat
// hits this every few seconds while a tab is open; routing it to a DB read (it
// used to poll /api/profile, which returns the base64 logo + signature) burned
// gigabytes of Neon egress per month from one always-open front-desk tab. This
// only proves the function is reachable; /api/health still reports DB status.
app.get('/api/ping', (req, res) => { res.json({ ok: true }); });
// Notification-badge summary. Computed with SQL aggregates so the app's bell
// poll gets back only counts + a tiny preview, instead of downloading every
// bill and product from Neon each tick (that full pull was the next-biggest
// egress drain after the /api/profile heartbeat). `today` and `dueSoonEnd`
// come from the browser so the date window stays in the hotel's local time;
// `stockThreshold` mirrors the user's low-stock setting. Returns, per section:
//   { count, sig, sample[≤3] }
// sig is a stable signature of the whole matching set so the per-section
// "dismiss until something changes" logic in App.jsx keeps working.
app.get('/api/summary', h(async (req, res) => {
  const dayRe = /^\d{4}-\d{2}-\d{2}$/;
  const today = dayRe.test(req.query.today || '') ? req.query.today : localToday();
  const end = dayRe.test(req.query.dueSoonEnd || '') ? req.query.dueSoonEnd : today;
  const threshold = Math.max(0, Number(req.query.stockThreshold) || 0);

  const [billRows, prodRows] = await Promise.all([
    // countsAsSales(bill): not cancelled AND invoiceType in the sales set
    // (default 'tax-invoice'). "chase" also drops already-paid invoices, which
    // both overdue and due-soon exclude. The store column is itself `data`;
    // a bill's own nested payload lives under data->'data'.
    sql`
      WITH b AS (
        SELECT
          data->>'id'            AS id,
          data->>'invoiceNumber' AS invno,
          data->>'clientName'    AS client,
          NULLIF(data->'data'->'details'->>'dueDate','') AS due,
          (COALESCE(data->>'status','') <> 'cancelled'
            AND COALESCE(NULLIF(data->>'invoiceType',''),'tax-invoice')
                IN ('tax-invoice','bill-of-supply','composition')
            AND COALESCE(data->>'status','') <> 'paid') AS chase
        FROM store WHERE collection = 'bills'
      ),
      od AS (SELECT * FROM b WHERE chase AND due IS NOT NULL AND due < ${today}),
      ds AS (SELECT * FROM b WHERE chase AND due IS NOT NULL AND due >= ${today} AND due <= ${end})
      SELECT
        (SELECT COUNT(*) FROM od) AS overdue_count,
        (SELECT string_agg(COALESCE(invno, id), '|' ORDER BY COALESCE(invno, id)) FROM od) AS overdue_sig,
        (SELECT json_agg(invno) FROM (SELECT invno, due FROM od ORDER BY due LIMIT 3) s) AS overdue_sample,
        (SELECT COUNT(*) FROM ds) AS duesoon_count,
        (SELECT string_agg(COALESCE(invno, id), '|' ORDER BY COALESCE(invno, id)) FROM ds) AS duesoon_sig,
        (SELECT json_agg(json_build_object('invoiceNumber', invno, 'clientName', client))
           FROM (SELECT invno, client, due FROM ds ORDER BY due LIMIT 3) s) AS duesoon_sample
    `,
    // lowStock: non-service products whose numeric stock <= threshold. Missing
    // or non-numeric stock is treated as 999 (never low), matching the app's
    // `(p.stock ?? 999)`.
    sql`
      WITH p AS (
        SELECT data->>'id' AS id, data->>'name' AS name,
          CASE WHEN data->>'stock' ~ '^-?[0-9]+(\\.[0-9]+)?$'
               THEN (data->>'stock')::numeric ELSE NULL END AS stock
        FROM store
        WHERE collection = 'products' AND COALESCE(data->>'isService','') <> 'true'
      ),
      low AS (SELECT * FROM p WHERE COALESCE(stock, 999) <= ${threshold})
      SELECT
        (SELECT COUNT(*) FROM low) AS low_count,
        (SELECT string_agg(COALESCE(id, name) || ':' || COALESCE(stock::text, ''), '|'
                  ORDER BY COALESCE(id, name)) FROM low) AS low_sig,
        (SELECT json_agg(json_build_object('name', name, 'stock', stock))
           FROM (SELECT name, stock FROM low ORDER BY stock NULLS LAST LIMIT 3) s) AS low_sample
    `,
  ]);

  const br = billRows[0] || {};
  const pr = prodRows[0] || {};
  res.json({
    overdue:  { count: Number(br.overdue_count) || 0, sig: br.overdue_sig || '', sample: br.overdue_sample || [] },
    dueSoon:  { count: Number(br.duesoon_count) || 0, sig: br.duesoon_sig || '', sample: br.duesoon_sample || [] },
    lowStock: { count: Number(pr.low_count) || 0,     sig: pr.low_sig || '',     sample: pr.low_sample || [] },
  });
}));

function requireAuth(req, res, next) {
  if (!process.env.APP_PASSWORD) { req.appRole = 'admin'; req.appUserId = 'dev'; return next(); } // not configured → open (dev)
  if (req.path === '/api/health') return next();
  const sess = verifySession(readCookie(req, SESSION_COOKIE));
  if (sess) { req.appRole = sess.role; req.appUserId = sess.uid; return next(); }
  return res.status(401).json({ error: 'Not logged in', code: 'unauthorized' });
}
app.use(requireAuth);

// Which endpoints the manager role may NOT use (admin-only). The UI hides these
// sections too, but this is the real enforcement.
function managerBlocked(method, p) {
  if (/^\/api\/users(\/|$)/.test(p)) return true;                       // staff accounts (admin only, incl. reads)
  if (/^\/api\/expenses(\/|$)/.test(p)) return true;                    // Expenses hidden
  if (p === '/api/export') return true;                                // data backup/exfil
  if (method === 'DELETE' && /^\/api\/bills\//.test(p)) return true;    // deleting invoices
  if (method === 'GET') return false;                                  // other reads are fine
  if (p === '/api/import') return true;
  if (p === '/api/profile') return true;                               // business profile
  if (/^\/api\/profiles(\/|$)/.test(p)) return true;
  if (p === '/api/local-prefs') return true;
  if (p === '/api/lock/set') return true;
  if (p === '/api/number-series/rename') return true;
  if (/^\/api\/meta\//.test(p) && !p.endsWith('/increment')) return true; // settings (allow counter increment)
  return false;
}
app.use((req, res, next) => {
  if (req.appRole === 'manager' && managerBlocked(req.method, req.path)) {
    return res.status(403).json({ error: 'Admin only', code: 'forbidden' });
  }
  next();
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const DEFAULT_PROFILE = {
  businessName: '', address: '', state: '', gstin: '', pan: '',
  email: '', phone: '', bankName: '', accountNumber: '', ifsc: '',
  logo: '', signature: '', upiId: '', googleClientId: '', googleDriveFolder: 'GST Billing Invoices',
};
const LOCK_KEY = 'appLock';
const withoutLock = (meta) => { const { [LOCK_KEY]: _l, ...rest } = meta || {}; return rest; };
const withLock = (meta, lock) => (lock ? { ...withoutLock(meta), [LOCK_KEY]: lock } : withoutLock(meta));

// Wrap an async route so a thrown error becomes a clean 500 instead of a
// hung request / unhandled rejection.
// NOTE: declared as a hoisted `function` (not a `const` arrow) on purpose —
// /api/summary above calls h(...) at module-evaluation time (app.get's args
// run immediately), which with a `const` threw a TDZ "Cannot access 'h'
// before initialization" that crashed the whole function on cold start.
function h(fn) {
  return (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    console.error('[api error]', req.method, req.path, err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error', code: 'server-error' });
  });
}

// Date helpers (ported from server.js, used by recurring generate).
const isoDay = (d) => d.toISOString().split('T')[0];
const parseIsoDay = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null; };
const localToday = () => isoDay(new Date());
const addDays = (s, days) => { const d = parseIsoDay(s); if (!d) return ''; d.setUTCDate(d.getUTCDate() + days); return isoDay(d); };
function advanceDate(s, frequency, interval, anchorDay) {
  const d = parseIsoDay(s); if (!d) return s;
  const n = Math.max(1, parseInt(interval, 10) || 1);
  if (frequency === 'weekly') { d.setUTCDate(d.getUTCDate() + 7 * n); return isoDay(d); }
  const months = frequency === 'quarterly' ? 3 * n : frequency === 'yearly' ? 12 * n : n;
  const day = Math.min(31, Math.max(1, parseInt(anchorDay, 10) || d.getUTCDate()));
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return isoDay(target);
}

// ===========================================================================
// BILLS
// ===========================================================================
// Each bill embeds a profile snapshot that includes the base64 logo / signature
// / stamp. The bills LIST never needs those images (every render pulls them from
// the live business profile), and shipping a copy with every bill was the main
// driver of Neon network-transfer (egress). Strip them from the list response.
// New bills no longer store them (see InvoiceGenerator), and this also shrinks
// bills that still carry them — no data migration needed. Backups/exports read
// the store directly and keep the full documents.
function stripBillImages(bill) {
  const prof = bill?.data?.profile;
  if (!prof || !(prof.logo || prof.signature || prof.stamp)) return bill;
  return { ...bill, data: { ...bill.data, profile: { ...prof, logo: '', signature: '', stamp: '' } } };
}

// Lightweight row for list screens (Dashboard, Receipts). Keeps every top-level
// field (so KPIs, filters, status/payment display all work) but trims the heavy
// nested `data` to just what a list needs: header details, the small profile
// text (no images), the sticky note, and the currency. Line items, terms,
// notes, extra sections and invoice options are dropped — they're only needed
// to render/edit a single bill, which the client fetches full via /api/bills/:id.
// `_light: true` marks it so the client guards against saving a trimmed row.
function billListRow(bill) {
  const d = bill?.data || {};
  const prof = d.profile || {};
  return {
    ...bill,
    _light: true,
    data: {
      details: d.details || {},
      // totals is small (flat numbers) and amountDue() reads totals.tdsAmount —
      // keep it so Outstanding, payment status and receipt prefills stay exact.
      totals: d.totals || {},
      internalNote: d.internalNote || '',
      invoiceOptions: { currency: d.invoiceOptions?.currency },
      // Trimmed client (name + address) so the Receipts "Against Invoice" picker
      // can prefill without a full fetch. Full client (gstin, state, etc.) comes
      // from GET /api/bills/:id when the bill is edited.
      client: { name: d.client?.name, address: d.client?.address, phone: d.client?.phone, email: d.client?.email },
      profile: {
        businessName: prof.businessName, gstin: prof.gstin,
        address: prof.address, phone: prof.phone, email: prof.email,
      },
    },
  };
}

app.get('/api/bills', h(async (req, res) => {
  const bills = await readAll('bills');
  bills.sort((a, b) => new Date(b.invoiceDate) - new Date(a.invoiceDate));
  const light = req.query.list === '1' || req.query.list === 'true';
  res.json(light ? bills.map(billListRow) : bills.map(stripBillImages));
}));

// Full single bill — for View / Edit / Duplicate / Convert / PDF, which need the
// line items etc. the list omits.
app.get('/api/bills/:id', h(async (req, res) => {
  const bill = await readOne('bills', req.params.id);
  if (!bill) return res.status(404).json({ error: 'Bill not found' });
  res.json(bill);
}));

app.post('/api/bills', h(async (req, res) => {
  const bill = req.body;
  if (!bill || !bill.id) return res.status(400).json({ error: 'Bill must have an id' });
  const overwrite = req.query.overwrite === '1' || req.query.overwrite === 'true';
  if (!overwrite && await exists('bills', bill.id)) {
    return res.status(409).json({ error: 'A bill with this invoice number already exists', invoiceNumber: bill.id });
  }
  await writeOne('bills', bill.id, bill);
  res.json({ success: true });
}));

// A bill used as a client-credit source for another live bill can't be
// silently deleted (would dangle a "paid via credit" target). Mirrors server.js.
async function findCreditDependents(billId) {
  const dependents = [];
  for (const other of await readAll('bills')) {
    if (!other || other.id === billId) continue;
    const payments = other.payments || other.data?.payments || [];
    for (const p of payments) {
      if (p?.mode !== 'credit-applied') continue;
      if ((p?.creditSourceBillIds || []).includes(billId)) {
        dependents.push({ id: other.id, invoiceNumber: other.invoiceNumber, amount: p.amount });
        break;
      }
    }
  }
  return dependents;
}

app.delete('/api/bills/:id', h(async (req, res) => {
  const id = req.params.id;
  if (!await exists('bills', id)) return res.json({ success: true });
  const force = req.query.force === '1' || req.query.force === 'true';
  if (!force) {
    const dependents = await findCreditDependents(id);
    if (dependents.length > 0) {
      return res.status(409).json({
        error: 'client-credit-dependency',
        message: 'This bill was used as a client-credit source on another invoice. Deleting it would leave that invoice paid via credit that no longer has a real source.',
        dependents,
      });
    }
  }
  if (req.query.permanent === '1') {
    await deleteOne('bills', id);
    return res.json({ success: true, permanent: true });
  }
  await moveOne('bills', 'trash', id); // soft delete → restorable from Trash
  res.json({ success: true, trashed: true });
}));

// ===========================================================================
// PROFILE (singleton)
// ===========================================================================
app.get('/api/profile', h(async (req, res) => res.json(await readProfile(DEFAULT_PROFILE))));
app.post('/api/profile', h(async (req, res) => { await writeProfile(req.body); res.json({ success: true }); }));

// ===========================================================================
// Generic collection factory for the simple CRUD collections
// ===========================================================================
function crud(route, collection, idPrefix, sortFn) {
  app.get(`/api/${route}`, h(async (req, res) => {
    const items = await readAll(collection);
    if (sortFn) items.sort(sortFn);
    res.json(items);
  }));
  app.post(`/api/${route}`, h(async (req, res) => {
    const item = req.body || {};
    if (!item.id) item.id = `${idPrefix}_${Date.now()}`;
    await writeOne(collection, item.id, item);
    res.json({ success: true, id: item.id });
  }));
  app.delete(`/api/${route}/:id`, h(async (req, res) => {
    await deleteOne(collection, req.params.id);
    res.json({ success: true });
  }));
}
const byName    = (a, b) => (a.name || '').localeCompare(b.name || '');
const byDateDesc = (a, b) => new Date(b.date) - new Date(a.date);

crud('clients',  'clients',  'cli',  byName);
crud('products', 'products', 'prod', byName);
crud('expenses', 'expenses', 'exp',  byDateDesc);
crud('recurring','recurring','rec',  (a, b) => (a.clientName || '').localeCompare(b.clientName || ''));
crud('receipts', 'receipts', 'rcp',  byDateDesc);
crud('purchases','purchases','pur',  byDateDesc);
crud('profiles', 'profiles', 'biz',  (a, b) => (a.businessName || '').localeCompare(b.businessName || ''));
// Front Desk (hotel) collections.
crud('rooms',    'rooms',    'room', (a, b) => String(a.number || '').localeCompare(String(b.number || ''), undefined, { numeric: true }));

// Bookings: custom POST with server-side conflict validation so two devices
// can't double-book the same room. Pass ?force=1 to override deliberately
// (e.g. an event ended early and a room is genuinely free for a late walk-in).
app.get('/api/bookings', h(async (req, res) => {
  const items = await readAll('bookings');
  items.sort((a, b) => String(a.checkIn || '').localeCompare(String(b.checkIn || '')));
  res.json(items);
}));
app.post('/api/bookings', h(async (req, res) => {
  const item = req.body || {};
  if (!item.id) item.id = `bkg_${Date.now()}`;
  if (!item.checkIn || !item.checkOut || item.checkOut < item.checkIn || (item.kind !== 'block' && item.checkOut === item.checkIn)) {
    return res.status(400).json({ error: 'Invalid dates', code: 'bad-request' });
  }
  const force = req.query.force === '1' || req.query.force === 'true';
  if (!force) {
    const conflicts = findBookingConflicts(await readAll('bookings'), item);
    if (conflicts.length) {
      return res.status(409).json({
        error: 'booking-conflict', code: 'conflict',
        conflicts: conflicts.map((c) => ({ id: c.id, kind: c.kind, guestName: c.guestName || null, eventName: c.eventName || null, roomIds: c.roomIds || [], checkIn: c.checkIn, checkOut: c.checkOut })),
      });
    }
  }
  await writeOne('bookings', item.id, item);
  res.json({ success: true, id: item.id });
}));
app.delete('/api/bookings/:id', h(async (req, res) => { await deleteOne('bookings', req.params.id); res.json({ success: true }); }));

// ===========================================================================
// STAFF ACCOUNTS (admin only — managerBlocked already 403s managers; the
// handlers also assert the role defensively). Passwords are salted-scrypt
// hashed and never returned. At least one active admin must always remain.
// ===========================================================================
const USERNAME_RE = /^[A-Za-z0-9._-]{2,40}$/;
const requireAdmin = (req, res) => { if (req.appRole !== 'admin') { res.status(403).json({ error: 'Admin only', code: 'forbidden' }); return false; } return true; };
const countActiveAdmins = (users, exceptId) => users.filter((u) => u && u.id !== exceptId && u.active !== false && u.role === 'admin').length;

app.get('/api/users', h(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const users = await readAll('users');
  res.json(users.map(sanitizeUser).sort((a, b) => String(a.username).localeCompare(String(b.username))));
}));

app.post('/api/users', h(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { username, name, role, password } = req.body || {};
  const uname = String(username || '').trim();
  if (!uname || !password) return res.status(400).json({ error: 'Username and password are required', code: 'bad-request' });
  if (!USERNAME_RE.test(uname)) return res.status(400).json({ error: 'Username must be 2–40 characters: letters, numbers, dot, underscore or hyphen', code: 'bad-request' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters', code: 'bad-request' });
  const users = await readAll('users');
  if (users.some((u) => String(u.username || '').toLowerCase() === uname.toLowerCase())) return res.status(409).json({ error: 'That username already exists', code: 'conflict' });
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  const user = { id: 'usr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), username: uname, name: String(name || '').trim(), role: role === 'admin' ? 'admin' : 'manager', salt, hash, active: true, createdAt: now, updatedAt: now };
  await writeOne('users', user.id, user);
  res.json(sanitizeUser(user));
}));

app.put('/api/users/:id', h(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const user = await readOne('users', req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found', code: 'not-found' });
  const { name, role, password, active } = req.body || {};
  if (name !== undefined) user.name = String(name || '').trim();
  if (role !== undefined) user.role = role === 'admin' ? 'admin' : 'manager';
  if (active !== undefined) user.active = !!active;
  if (password) {
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters', code: 'bad-request' });
    const h2 = hashPassword(password); user.salt = h2.salt; user.hash = h2.hash;
  }
  // Never leave zero active admins.
  const users = await readAll('users');
  const stillAdmin = user.active !== false && user.role === 'admin';
  if (countActiveAdmins(users, user.id) + (stillAdmin ? 1 : 0) === 0) return res.status(400).json({ error: 'There must be at least one active admin', code: 'last-admin' });
  user.updatedAt = new Date().toISOString();
  await writeOne('users', user.id, user);
  res.json(sanitizeUser(user));
}));

app.delete('/api/users/:id', h(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const user = await readOne('users', req.params.id);
  if (!user) return res.json({ success: true });
  if (req.appUserId && req.appUserId === user.id) return res.status(400).json({ error: 'You can’t delete your own account while logged in', code: 'self-delete' });
  if (user.role === 'admin') {
    const users = await readAll('users');
    if (countActiveAdmins(users, user.id) === 0) return res.status(400).json({ error: 'Can’t delete the last admin', code: 'last-admin' });
  }
  await deleteOne('users', req.params.id);
  res.json({ success: true });
}));

// ===========================================================================
// TERMS TEMPLATES (special: seeds a default when empty)
// ===========================================================================
app.get('/api/templates', h(async (req, res) => {
  let templates = await readAll('templates');
  if (templates.length === 0) {
    const defaultTpl = {
      id: 'default', name: 'Standard Terms',
      content: '1. Payment is due within 15 days of invoice date unless otherwise agreed in writing.\n2. Interest @ 18% p.a. will be charged on overdue payments beyond the due date.\n3. The scope of work is limited to what is explicitly mentioned in the project proposal/agreement. Any additional requirements will be quoted and billed separately.\n4. All intellectual property and source code will be transferred to the client only upon receipt of full payment.\n5. We shall not be liable for any delays caused by incomplete or late submission of content, credentials, or approvals from the client\'s end.\n6. Any change requests after project approval may attract additional charges and revised timelines.\n7. This invoice is subject to the jurisdiction of courts at the service provider\'s registered location.\n8. E. & O.E.',
    };
    await writeOne('templates', 'default', defaultTpl);
    templates = [defaultTpl];
  }
  templates.sort(byName);
  res.json(templates);
}));
app.post('/api/templates', h(async (req, res) => {
  const tpl = req.body || {};
  if (!tpl.id) tpl.id = `tpl_${Date.now()}`;
  await writeOne('templates', tpl.id, tpl);
  res.json({ success: true, id: tpl.id });
}));
app.delete('/api/templates/:id', h(async (req, res) => { await deleteOne('templates', req.params.id); res.json({ success: true }); }));

// ===========================================================================
// META (counters & settings). The PIN lock hides behind /api/lock only.
// ===========================================================================
app.get('/api/meta/:key', h(async (req, res) => {
  if (req.params.key === LOCK_KEY) return res.status(403).json({ error: 'Refused', code: 'forbidden' });
  const meta = await readMeta({});
  res.json({ value: meta[req.params.key] ?? null });
}));
app.post('/api/meta/:key', h(async (req, res) => {
  if (req.params.key === LOCK_KEY) return res.status(403).json({ error: 'Refused', code: 'forbidden' });
  if (!req.body || !('value' in req.body)) return res.status(400).json({ error: 'Invalid request', code: 'bad-request' });
  const meta = await readMeta({});
  meta[req.params.key] = req.body.value;
  await writeMeta(meta);
  res.json({ success: true });
}));
// Atomic — single SQL UPSERT in db.incrementMeta, race-free across instances.
app.post('/api/meta/:key/increment', h(async (req, res) => {
  if (req.params.key === LOCK_KEY) return res.status(403).json({ error: 'Refused', code: 'forbidden' });
  // Clamp start the same way utils.nextCounterValue does (1..MAX_START_NUMBER).
  const probe = nextCounterValue(0, req.body?.start); // == clamp(start,1,MAX) since last=0 → max(1,from)
  const value = await incrementMeta(req.params.key, probe);
  res.json({ value });
}));

// ===========================================================================
// LOCAL PREFS (singleton, merge semantics)
// ===========================================================================
app.get('/api/local-prefs', h(async (req, res) => res.json({ value: await readPrefs({}) })));
app.post('/api/local-prefs', h(async (req, res) => {
  const { set = {}, remove = [] } = req.body || {};
  if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(remove)) {
    return res.status(400).json({ error: 'Invalid request', code: 'bad-request' });
  }
  const prefs = await readPrefs({});
  for (const [k, v] of Object.entries(set)) if (typeof v === 'string') prefs[k] = v;
  for (const k of remove) delete prefs[String(k)];
  await writePrefs(prefs);
  res.json({ success: true });
}));

// ===========================================================================
// PIN LOCK (optional screen lock; salted scrypt hash in meta.appLock)
// ===========================================================================
const PIN_RE = /^(\d{6}|\d{8})$/;
const pinHash = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const pinMatches = (lock, pin) => {
  if (!lock?.salt || !lock?.hash || !PIN_RE.test(String(pin ?? ''))) return false;
  const a = Buffer.from(pinHash(pin, lock.salt), 'hex');
  const b = Buffer.from(lock.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const pinTries = { wrong: 0, until: 0 };
const checkPin = (res, lock, pin) => {
  const wait = Math.ceil((pinTries.until - Date.now()) / 1000);
  if (wait > 0) { res.status(429).json({ ok: false, wait }); return false; }
  if (pinMatches(lock, pin)) { pinTries.wrong = 0; return true; }
  pinTries.wrong += 1;
  if (pinTries.wrong >= 5) { pinTries.wrong = 0; pinTries.until = Date.now() + 30000; }
  res.status(401).json({ ok: false, error: 'wrong-pin' });
  return false;
};
app.get('/api/lock', h(async (req, res) => {
  const lock = (await readMeta({}))[LOCK_KEY] || null;
  res.json({ enabled: !!lock, length: lock?.length || 0 });
}));
app.post('/api/lock/verify', h(async (req, res) => {
  const lock = (await readMeta({}))[LOCK_KEY] || null;
  if (!lock) return res.json({ ok: true });
  if (checkPin(res, lock, req.body?.pin)) res.json({ ok: true });
}));
app.post('/api/lock/set', h(async (req, res) => {
  const { pin, currentPin } = req.body || {};
  if (pin !== null && !PIN_RE.test(String(pin ?? ''))) return res.status(400).json({ error: 'Invalid request', code: 'bad-request' });
  const meta = await readMeta({});
  const lock = meta[LOCK_KEY] || null;
  if (lock && !checkPin(res, lock, currentPin)) return undefined;
  if (pin === null) delete meta[LOCK_KEY];
  else {
    const salt = crypto.randomBytes(16).toString('hex');
    meta[LOCK_KEY] = { salt, hash: pinHash(pin, salt), length: String(pin).length };
  }
  await writeMeta(meta);
  return res.json({ ok: true, enabled: pin !== null });
}));

// ===========================================================================
// EXPORT / IMPORT (the real online backup path)
// ===========================================================================
app.get('/api/export', h(async (req, res) => {
  const [bills, profile, clients, templates, products, expenses, recurring, receipts, profiles, purchases, rooms, bookings, meta] = await Promise.all([
    readAll('bills'), readProfile(DEFAULT_PROFILE), readAll('clients'), readAll('templates'),
    readAll('products'), readAll('expenses'), readAll('recurring'), readAll('receipts'),
    readAll('profiles'), readAll('purchases'), readAll('rooms'), readAll('bookings'), readMeta({}),
  ]);
  res.json({
    bills, profile, clients, termsTemplates: templates, products, expenses,
    recurring, receipts, profiles, purchases, rooms, bookings,
    meta: withoutLock(meta),
    exportedAt: new Date().toISOString(),
  });
}));

app.post('/api/import', h(async (req, res) => {
  const data = req.body || {};
  const overwrite = req.query.overwrite === '1' || req.query.overwrite === 'true';
  const counts = {
    billCount: 0, billSkipped: 0, clientCount: 0, clientSkipped: 0,
    templateCount: 0, templateSkipped: 0, productCount: 0, productSkipped: 0,
    expenseCount: 0, expenseSkipped: 0, recurringCount: 0, recurringSkipped: 0,
    receiptCount: 0, receiptSkipped: 0, profileCount: 0, profileSkipped: 0,
    purchaseCount: 0, purchaseSkipped: 0, roomCount: 0, roomSkipped: 0, bookingCount: 0, bookingSkipped: 0,
  };
  const upsertList = async (collection, list, countKey, skipKey) => {
    for (const entity of list || []) {
      if (!entity?.id) continue;
      if (!overwrite && await exists(collection, entity.id)) { counts[skipKey]++; continue; }
      await writeOne(collection, entity.id, entity);
      counts[countKey]++;
    }
  };
  if (data.profile && (overwrite || !(await readOne('singleton', 'profile')))) await writeProfile(data.profile);
  await upsertList('bills',     data.bills,          'billCount',      'billSkipped');
  await upsertList('clients',   data.clients,        'clientCount',    'clientSkipped');
  await upsertList('templates', data.termsTemplates, 'templateCount',  'templateSkipped');
  await upsertList('products',  data.products,       'productCount',   'productSkipped');
  await upsertList('expenses',  data.expenses,       'expenseCount',   'expenseSkipped');
  await upsertList('recurring', data.recurring,      'recurringCount', 'recurringSkipped');
  await upsertList('receipts',  data.receipts,       'receiptCount',   'receiptSkipped');
  await upsertList('profiles',  data.profiles,       'profileCount',   'profileSkipped');
  await upsertList('purchases', data.purchases,      'purchaseCount',  'purchaseSkipped');
  await upsertList('rooms',     data.rooms,          'roomCount',      'roomSkipped');
  await upsertList('bookings',  data.bookings,       'bookingCount',   'bookingSkipped');

  // meta merge — same gating as server.js
  if (data.meta) {
    const existing = await readMeta({});
    if (overwrite || Object.keys(existing).length === 0) {
      await writeMeta(withLock(withoutLock(data.meta), existing[LOCK_KEY]));
    } else {
      const series = { ...(data.meta.invoiceNumberSeries || {}), ...(existing.invoiceNumberSeries || {}) };
      if (Object.keys(series).length) existing.invoiceNumberSeries = series;
      for (const [k, v] of Object.entries(data.meta)) {
        if (k.startsWith('counter_') && Number(v) > (Number(existing[k]) || 0)) existing[k] = Number(v);
      }
      await writeMeta(existing);
    }
  }

  // Reconcile counters with imported bill numbers so the next reservation
  // doesn't collide (mirrors server.js Data-F12.2).
  try {
    const meta = await readMeta({});
    const maxByPrefix = {}, maxByKey = {};
    for (const bill of await readAll('bills')) {
      const num = String(bill?.invoiceNumber || bill?.id || '');
      const m = num.match(/^([A-Z]+)[\W_].*?(\d+)\s*$/i);
      if (!m) continue;
      const prefix = m[1].toUpperCase();
      const suffix = parseInt(m[2], 10);
      if (!Number.isFinite(suffix)) continue;
      if (!maxByPrefix[prefix] || suffix > maxByPrefix[prefix]) maxByPrefix[prefix] = suffix;
      const typePrefix = INVOICE_TYPES[bill.invoiceType || bill.data?.invoiceType || 'tax-invoice']?.prefix;
      if (typePrefix) {
        const biz = businessKeyOf(bill.data?.profile || { gstin: bill.ownerGstin, businessName: bill.ownerName });
        const ser = numberSeriesFor(meta.invoiceNumberSettings, meta.invoiceNumberSeries, biz);
        const head = formatDocNumber({ settings: { ...ser, format: 'sequential', showFinYear: false }, typePrefix, next: 0 }).replace(/0+$/, '');
        if (num.toUpperCase().startsWith(head.toUpperCase())) {
          const key = counterKeyFor(typePrefix, ser, biz);
          if (!maxByKey[key] || suffix > maxByKey[key]) maxByKey[key] = suffix;
        }
      }
    }
    let changed = false;
    const wanted = { ...Object.fromEntries(Object.entries(maxByPrefix).map(([p, n]) => [`counter_${p}`, n])), ...maxByKey };
    for (const [key, maxNum] of Object.entries(wanted)) {
      if (maxNum > (Number(meta[key]) || 0)) { meta[key] = maxNum; changed = true; }
    }
    if (changed) await writeMeta(meta);
  } catch (err) { console.error('Post-import counter reconciliation failed:', err); }

  res.json({ ...counts, hasProfile: !!data.profile });
}));

// ===========================================================================
// NUMBER SERIES follow a renamed business
// ===========================================================================
app.post('/api/number-series/rename', h(async (req, res) => {
  const { from, to } = req.body || {};
  if (!from || !to || typeof from !== 'string' || typeof to !== 'string' || from === to) {
    return res.status(400).json({ error: 'Invalid request', code: 'bad-request' });
  }
  const meta = await readMeta({});
  const series = meta.invoiceNumberSeries || {};
  if (!series[from] || series[to]) return res.json({ moved: false });
  series[to] = series[from];
  delete series[from];
  meta.invoiceNumberSeries = series;
  for (const key of Object.keys(meta)) {
    if (key.startsWith('counter_') && key.endsWith(`@${from}`)) {
      const target = key.slice(0, -from.length) + to;
      meta[target] = Math.max(Number(meta[target]) || 0, Number(meta[key]) || 0);
      delete meta[key];
    }
  }
  await writeMeta(meta);
  res.json({ moved: true });
}));

// ===========================================================================
// RECURRING — "Generate Now" (ported from server.js generateFromTemplate)
// ===========================================================================
const templateHasEnded = (tpl, today) =>
  (tpl.endMode === 'onDate' && tpl.endDate && today > tpl.endDate) ||
  (tpl.endMode === 'afterN' && tpl.maxOccurrences && (tpl.occurrencesCreated || 0) >= tpl.maxOccurrences);

// Async invoice-number reservation (read meta, bump counter, format). Not
// atomic across instances, but Generate-Now is a manual one-off action.
async function nextInvoiceNumber(prefix, invoiceType, businessKey) {
  const meta = await readMeta({});
  const series = numberSeriesFor(meta.invoiceNumberSettings, meta.invoiceNumberSeries, businessKey);
  const key = counterKeyFor(prefix, series, businessKey);
  const next = nextCounterValue(meta[key], startFor(invoiceType, series));
  meta[key] = next;
  await writeMeta(meta);
  return formatDocNumber({ settings: series, typePrefix: prefix, next, fyLabel: getFinancialYearLabel() });
}

async function generateFromTemplate(tpl, today) {
  const profiles = await readAll('profiles');
  const profile = profiles.find((p) => p.gstin && tpl.ownerGstin && p.gstin === tpl.ownerGstin)
    || profiles.find((p) => p.id && tpl.profileId && p.id === tpl.profileId)
    || profiles.find((p) => p.businessName && p.businessName === (tpl.profileBusinessName || tpl.ownerName))
    || await readProfile({});
  const prefix = tpl.invoiceType === 'proforma' ? 'EST'
    : tpl.invoiceType === 'quotation' ? 'QUO'
    : tpl.invoiceType === 'credit-note' ? 'CN'
    : tpl.invoiceType === 'bill-of-supply' ? 'BOS'
    : tpl.invoiceType === 'composition' ? 'COMP'
    : tpl.invoiceType === 'delivery-challan' ? 'DC'
    : 'INV';
  const bizKey = businessKeyOf(profile);
  let invoiceNumber = await nextInvoiceNumber(prefix, tpl.invoiceType, bizKey);
  for (let i = 0; i < 50 && await exists('bills', invoiceNumber); i++) {
    invoiceNumber = await nextInvoiceNumber(prefix, tpl.invoiceType, bizKey);
  }
  const invoiceDate = today;
  const ytd = clientYearToDate(await readAll('bills'), tpl.clientName, today);
  const totals = templateTotals(tpl, profile, { tcsCumulativeThisYear: ytd, tdsCumulativeThisYear: ytd });
  const dueDays = Number(tpl.dueDays);
  const dueDate = Number.isFinite(dueDays) && dueDays >= 0 && tpl.dueDays !== '' && tpl.dueDays !== null
    ? addDays(invoiceDate, dueDays) : '';
  const bill = {
    id: invoiceNumber, clientName: tpl.clientName, invoiceNumber, invoiceDate,
    invoiceType: tpl.invoiceType || 'tax-invoice',
    currency: (tpl.invoiceOptions && tpl.invoiceOptions.currency) || 'INR',
    totalAmount: totals.total, totalTaxAmount: totals.totalTaxAmount,
    status: 'unpaid', paidAmount: 0, payments: [],
    generatedFrom: tpl.id, autoGenerated: true, autoGeneratedAt: new Date().toISOString(),
    data: {
      profile,
      client: {
        name: tpl.clientName, state: tpl.clientState, gstin: tpl.clientGstin,
        address: tpl.clientAddress, country: tpl.clientCountry, city: tpl.clientCity,
        pin: tpl.clientPin, email: tpl.clientEmail, phone: tpl.clientPhone, isSEZ: tpl.isSEZ,
      },
      details: { invoiceNumber, invoiceDate, dueDate, placeOfSupply: tpl.placeOfSupply || '' },
      items: (tpl.items || []).map((i) => ({ ...i, name: i.name || i.description || '' })),
      totals, invoiceType: tpl.invoiceType || 'tax-invoice',
      customTerms: tpl.customTerms || '', customNotes: tpl.customNotes || '',
      extraSections: tpl.extraSections || [], invoiceOptions: tpl.invoiceOptions || {},
      taxInclusive: !!tpl.taxInclusive,
    },
  };
  await writeOne('bills', invoiceNumber, bill);
  const from = tpl.nextDate || today;
  if (!tpl.anchorDay && tpl.frequency !== 'weekly') tpl.anchorDay = Number(from.slice(8, 10)) || undefined;
  tpl.nextDate = advanceDate(from, tpl.frequency, tpl.interval, tpl.anchorDay);
  tpl.lastGenerated = today;
  tpl.occurrencesCreated = (tpl.occurrencesCreated || 0) + 1;
  await writeOne('recurring', tpl.id, tpl);
  return invoiceNumber;
}

app.post('/api/recurring/:id/generate', h(async (req, res) => {
  const tpl = (await readAll('recurring')).find((t) => t && t.id === req.params.id);
  if (!tpl) return res.status(404).json({ error: 'Recurring template not found' });
  const today = localToday();
  if (templateHasEnded(tpl, today)) return res.status(409).json({ error: 'This template has reached its end date or number of invoices' });
  const invoiceNumber = await generateFromTemplate(tpl, today);
  res.json({ success: true, invoiceNumber });
}));

// Optional Vercel Cron target for the daily auto-fire (serverless has no
// setInterval). Wire it in vercel.json "crons" → "/api/cron/recurring".
app.get('/api/cron/recurring', h(async (req, res) => {
  const today = localToday();
  let made = 0;
  for (const tpl of await readAll('recurring')) {
    if (tpl.active === false || templateHasEnded(tpl, today)) continue;
    const due = (tpl.nextDate || tpl.startDate || today) <= today;
    if (due) { await generateFromTemplate(tpl, today); made++; }
  }
  res.json({ ok: true, generated: made });
}));

// ===========================================================================
// VERSION (frontend reads this once; no bundled package.json needed)
// ===========================================================================
app.get('/api/version', h(async (req, res) => {
  res.json({ current: process.env.APP_VERSION || 'online', latest: null, updateAvailable: false });
}));
app.get('/api/changelog', h(async (req, res) => res.json({ changelog: '' })));
app.get('/api/check-update', h(async (req, res) => {
  const current = process.env.APP_VERSION || 'online';
  // On Vercel the web app auto-deploys on push, so there's no update banner.
  if (process.env.VERCEL) return res.json({ updateAvailable: false, current });
  try {
    const repo = process.env.UPDATE_REPO || 'sanskarpalace/GST-Billing-Software';
    const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'sanskar-palace-billing' } });
    if (!r.ok) return res.json({ updateAvailable: false, current });
    const rel = await r.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    res.json({ updateAvailable: !!latest && latest !== current, current, latest, url: rel.html_url });
  } catch { res.json({ updateAvailable: false, current }); }
}));

// ===========================================================================
// TRASH (bills soft-deleted above)
// ===========================================================================
app.get('/api/trash', h(async (req, res) => {
  const items = await readAll('trash');
  items.sort((a, b) => new Date(b.invoiceDate) - new Date(a.invoiceDate));
  res.json(items);
}));
app.post('/api/trash/:id/restore', h(async (req, res) => {
  const moved = await moveOne('trash', 'bills', req.params.id);
  res.json({ success: moved });
}));
app.delete('/api/trash/:id', h(async (req, res) => { await deleteOne('trash', req.params.id); res.json({ success: true }); }));

// ===========================================================================
// LOCAL-ONLY features — stubbed so the UI degrades gracefully online.
// (On a user's PC these touched the disk: PDF archive, on-disk backups,
// open-folder, update scripts. None are possible / needed on serverless —
// your backup online is Export/Import, PDFs download client-side.)
// ===========================================================================
app.post('/api/save-pdf', express.raw({ type: 'application/pdf', limit: '20mb' }), (req, res) => res.json({ saved: false, unsupported: true }));
app.post('/api/trash-pdf', (req, res) => res.json({ ok: true, unsupported: true }));
app.post('/api/saved-pdf/cancel-mark', (req, res) => res.json({ ok: true, unsupported: true }));
app.get('/api/backups', (req, res) => res.json([]));
app.post('/api/backups/now', (req, res) => res.json({ success: false, unsupported: true }));
app.delete('/api/backups/:date', (req, res) => res.json({ success: false, unsupported: true }));
app.post('/api/backups/:date/restore', (req, res) => res.json({ success: false, unsupported: true }));
app.get('/api/backup-folder', (req, res) => res.json({ path: '' }));
app.post('/api/backup-folder', (req, res) => res.json({ success: false, unsupported: true }));
app.get('/api/control-panel/status', (req, res) => res.json({ online: true, local: false }));
app.post('/api/control-panel/backup', (req, res) => res.json({ ok: false, unsupported: true }));
app.post('/api/control-panel/open-data-folder', (req, res) => res.json({ ok: false, unsupported: true }));
app.post('/api/control-panel/open-backups-folder', (req, res) => res.json({ ok: false, unsupported: true }));
app.post('/api/control-panel/launch-script', (req, res) => res.json({ ok: false, unsupported: true, error: 'Updates are handled by redeploying on Vercel.' }));

// ===========================================================================
// HEALTH
// ===========================================================================
app.get('/api/health', h(async (req, res) => {
  let dbOk = true;
  let error = null;
  try { await readMeta({}); } catch (err) { dbOk = false; error = String(err?.message || err); }
  res.json({
    ok: dbOk, mode: 'online', version: process.env.APP_VERSION || 'online',
    hasDbUrl: !!process.env.DATABASE_URL,
    ...(error ? { error } : {}),
  });
}));

// ===========================================================================
// GSTIN → registered name lookup (optional; needs GSTIN_API_KEY).
// Calls the Appyflow GST verification API. Returns the registered legal /
// trade name so the invoice form can auto-fill the client name. With no key
// configured it reports { ok:false, error:'not-configured' } and the UI just
// keeps the manual-entry behaviour.
// ===========================================================================
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;
app.get('/api/gstin-lookup', h(async (req, res) => {
  const gstin = String(req.query.gstin || '').trim().toUpperCase();
  if (!GSTIN_RE.test(gstin)) return res.status(400).json({ ok: false, error: 'invalid-gstin' });
  const key = process.env.GSTIN_API_KEY;
  if (!key) return res.json({ ok: false, error: 'not-configured' });
  try {
    const url = `https://appyflow.in/api/verifyGST?gstNo=${encodeURIComponent(gstin)}&key_secret=${encodeURIComponent(key)}`;
    const r = await fetch(url);
    const data = await r.json();
    const info = data?.taxpayerInfo;
    if (!info || data?.error) return res.json({ ok: false, error: String(data?.message || 'not-found') });
    res.json({
      ok: true,
      legalName: info.lgnm || '',
      tradeName: info.tradeNam || '',
      address: info?.pradr?.adr || '',
      status: info.sts || '',
    });
  } catch {
    res.json({ ok: false, error: 'lookup-failed' });
  }
}));

// Unknown /api/* → JSON 404 (don't fall through to the SPA).
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found', code: 'not-found' }));

export default app;
