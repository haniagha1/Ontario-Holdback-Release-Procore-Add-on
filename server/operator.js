// The operator console: a private site on its own host (OPERATOR_URL, e.g. https://admin.holdbackpro.ca) for whoever runs
// HoldbackPro – update sign-ups, overview numbers and the client list. It shares the server and db.json with the app but
// nothing else: its own sign-in (a one-time email link, for OPERATOR_EMAILS only), its own session cookie, its own API
// (/api/op/*). The app's hosts never answer these routes, and this host answers nothing else.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { randomId } from './crypto.js';
import { makeMailer } from './email.js';
import { PUBLIC_PAGES } from './public-pages.js';

const COOKIE = 'op_sid';
const LINK_TTL_MS = 15 * 60 * 1000;             // an emailed sign-in link works once, within 15 minutes
const SESSION_IDLE_MS = 12 * 3600 * 1000;       // signed out after 12 hours without use
const SESSION_MAX_MS = 7 * 24 * 3600 * 1000;    // and after 7 days whatever happens
const LINKS_PER_EMAIL = 5, LINKS_WINDOW_MS = 15 * 60 * 1000;
export const SIGNUP_STATUSES = ['New', 'Contacted', 'Demo', 'Client', 'Not a Fit'];
export const CLIENT_STATUSES = ['active', 'trial', 'off'];
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
// Campaign links: a public page plus UTM tags (utm_source, utm_medium, utm_campaign, utm_content), which Plausible reports.
const UTM_RE = /^[a-z0-9][a-z0-9._-]{0,59}$/;
const CAMPAIGN_LINKS_MAX = 500;
// Ready-made links, added once when the console first opens (deleting them doesn't bring them back).
const STARTER_LINKS = [
  ['LinkedIn Posts', '/', 'linkedin', 'social', 'launch', ''],
  ['LinkedIn Company Page', '/', 'linkedin', 'social', 'profile', 'company-page'],
  ['LinkedIn Ads – January 2027 Guide', '/holdback-release-january-2027.html', 'linkedin', 'paid-social', 'jan-2027', ''],
  ['Calculator Posts', '/holdback-release-calculator.html', 'linkedin', 'social', 'calculator', ''],
  ['Email Signature', '/', 'email', 'signature', 'always-on', ''],
  ['Launch Email to Sign-ups', '/', 'email', 'email', 'launch', 'signups'],
  ['Procore Marketplace Listing', '/procore-integration.html', 'procore', 'referral', 'marketplace', ''],
  ['Association Newsletters', '/holdback-release-january-2027.html', 'association', 'newsletter', 'jan-2027', ''],
  ['Lawyer and Accountant Partners', '/ontario-holdbacks-explained.html', 'partner', 'referral', 'jan-2027', ''],
  ['Trade Press Sponsorship', '/', 'trade-press', 'sponsored', 'jan-2027', '']
];

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const hash = s => createHash('sha256').update(String(s)).digest('base64url');
const time = v => (v ? new Date(v).getTime() : 0);

/** Returns null when OPERATOR_URL isn't set (no console), else { host, handle(req, res) }. */
export function createOperator({ config, db, distDir }) {
  if (!config.operatorUrl) return null;
  const origin = new URL(config.operatorUrl).origin;
  const host = new URL(config.operatorUrl).host.toLowerCase();
  const secure = config.operatorUrl.startsWith('https://');
  const mailer = makeMailer(config);
  const op = db.data.operator;
  if (!Array.isArray(op.campaignLinks)) {
    const now = new Date().toISOString();
    op.campaignLinks = STARTER_LINKS.map(([name, page, source, medium, campaign, content]) =>
      ({ id: randomId(9), name, page, source, medium, campaign, content, createdAt: now, createdBy: '' }));
    db.save();
  }
  const linkLog = new Map();   // email -> [sent at ms] (rate limit, in memory)

  function readSession(req) {
    const sid = (req.headers.cookie || '').split(/;\s*/).map(s => s.split('=')).find(([k]) => k === COOKIE)?.[1];
    const s = sid && op.sessions[hash(sid)];
    if (!s) return null;
    const now = Date.now();
    if (now - s.seenAt > SESSION_IDLE_MS || now - s.createdAt > SESSION_MAX_MS || !config.operatorEmails.includes(s.email)) {
      delete op.sessions[hash(sid)]; db.save(); return null;
    }
    if (now - s.seenAt > 60_000) { s.seenAt = now; db.save(); }
    return { key: hash(sid), ...s };
  }
  const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  function operator(req) {
    const s = readSession(req);
    if (!s) throw new HttpError(401, 'Sign in.');
    return s;
  }
  function prune() {
    const now = Date.now();
    for (const [k, l] of Object.entries(op.links)) if (l.expiresAt < now) delete op.links[k];
    for (const [k, s] of Object.entries(op.sessions)) if (now - s.seenAt > SESSION_IDLE_MS || now - s.createdAt > SESSION_MAX_MS) delete op.sessions[k];
  }

  async function sendLink(email) {
    const now = Date.now();
    const sent = (linkLog.get(email) || []).filter(t => now - t < LINKS_WINDOW_MS);
    if (sent.length >= LINKS_PER_EMAIL) return;
    linkLog.set(email, [...sent, now]);
    const token = randomId();
    prune();
    op.links[hash(token)] = { email, expiresAt: now + LINK_TTL_MS };
    db.save();
    const link = `${origin}/auth/link?t=${token}`;
    // On a local (http) address the link is printed for the developer instead of emailed.
    if (!secure) { console.log(`Operator sign-in link for ${email}: ${link}`); return; }
    if (!mailer) { console.error('Operator sign-in: email is not set up (RESEND_API_KEY, EMAIL_FROM).'); return; }
    await mailer({ to: email, subject: 'Sign in to HoldbackPro Admin',
      text: `Sign in to HoldbackPro Admin:\n\n${link}\n\nThe link works once, for 15 minutes. If you didn't ask for it, ignore this email.\n` })
      .catch(err => console.error('Operator sign-in email failed:', err.message));
  }

  function overview() {
    const now = Date.now(), DAY = 86400_000;
    const signups = Object.values(db.data.signups);
    // Weeks start on Monday (local server time is UTC on the host; close enough for a weekly count).
    const monday = d => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x; };
    const thisWeek = monday(now);
    const weeks = Array.from({ length: 12 }, (_, i) => {
      const start = new Date(thisWeek); start.setUTCDate(start.getUTCDate() - 7 * (11 - i));
      const end = start.getTime() + 7 * DAY;
      return { week: start.toISOString().slice(0, 10), count: signups.filter(s => time(s.createdAt) >= start.getTime() && time(s.createdAt) < end).length };
    });
    const count = (list, key, values) => Object.fromEntries([...values, ''].map(v => [v, list.filter(x => (x[key] || '') === v).length]));
    const users = Object.values(db.data.users);
    let published = 0, released = 0;
    for (const c of Object.values(db.data.companies)) for (const r of Object.values(c.releases || {})) { if (r.processedAt) published++; if (r.releasedAt) released++; }
    const clients = Object.values(db.data.clients);
    return {
      signups: {
        total: signups.length,
        last7: signups.filter(s => now - time(s.createdAt) < 7 * DAY).length,
        last30: signups.filter(s => now - time(s.createdAt) < 30 * DAY).length,
        weeks,
        byProjects: count(signups, 'projects', ['1–5', '6–20', '21–50', 'More than 50']),
        byStatus: Object.fromEntries(SIGNUP_STATUSES.map(st => [st, signups.filter(s => (s.status || 'New') === st).length]))
      },
      app: {
        companies: Object.keys(db.data.companies).length,
        people: users.length,
        active30: users.filter(u => now - time(u.lastSeenAt) < 30 * DAY).length,
        signIns: users.reduce((n, u) => n + (u.signIns || 0), 0),
        form6Published: published,
        released
      },
      clients: Object.fromEntries(CLIENT_STATUSES.map(st => [st, clients.filter(c => c.status === st).length]))
    };
  }

  const routes = {
    'GET /api/op/session': req => {
      const s = readSession(req);
      return { signedIn: !!s, email: s ? s.email : null };
    },
    // Always the same answer, so the form doesn't reveal which emails are operators.
    'POST /api/op/login': async (req, res, body) => {
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 200) throw new HttpError(400, 'Enter a valid email.');
      if (config.operatorEmails.includes(email)) sendLink(email);   // not awaited: same timing either way
      return { ok: true };
    },
    // The emailed link opens the page, which posts the token here (so link scanners that open URLs can't use it up).
    'POST /api/op/link': (req, res, body) => {
      const key = hash(String(body.token || ''));
      const link = op.links[key];
      delete op.links[key];
      if (!link || link.expiresAt < Date.now() || !config.operatorEmails.includes(link.email)) {
        db.save();
        throw new HttpError(400, 'This link has expired or was already used.');
      }
      const sid = randomId(), now = Date.now();
      op.sessions[hash(sid)] = { email: link.email, createdAt: now, seenAt: now };
      db.save();
      res.setHeader('Set-Cookie', cookie(sid, SESSION_MAX_MS / 1000));
      return { ok: true, email: link.email };
    },
    'POST /api/op/logout': req => {
      const s = readSession(req);
      if (s) { delete op.sessions[s.key]; db.save(); }
      return { ok: true };
    },
    'GET /api/op/overview': req => { operator(req); return overview(); },

    'GET /api/op/signups': req => {
      operator(req);
      return Object.values(db.data.signups).map(s => ({ status: 'New', notes: '', ...s }))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    'PUT /api/op/signups': (req, res, body) => {
      const me = operator(req);
      const s = db.data.signups[String(body.email || '').toLowerCase()];
      if (!s) throw new HttpError(404, 'Sign-up not found.');
      if (!SIGNUP_STATUSES.includes(body.status)) throw new HttpError(400, 'Pick a status.');
      Object.assign(s, { status: body.status, notes: String(body.notes || '').slice(0, 5000), reviewedAt: new Date().toISOString(), reviewedBy: me.email });
      db.save();
      return { status: 'New', notes: '', ...s };
    },
    'DELETE /api/op/signups': (req, res, body) => {
      operator(req);
      const key = String(body.email || '').toLowerCase();
      if (!db.data.signups[key]) throw new HttpError(404, 'Sign-up not found.');
      delete db.data.signups[key];
      db.save();
      return { ok: true };
    },

    // Client companies (multi-client plan, Phase 1b). Saved here; the app doesn't check this list yet.
    'GET /api/op/clients': req => {
      operator(req);
      const companies = Object.entries(db.data.companies).map(([id, c]) => {
        const people = Object.values(db.data.users).filter(u => String(u.companyId) === id).length;
        const releases = Object.values(c.releases || {}).filter(r => r.processedAt).length;
        return { id, name: c.name || '', people, form6Published: releases };
      });
      const clients = Object.entries(db.data.clients).map(([id, c]) => ({ id, ...c }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return { clients, companies };
    },
    'PUT /api/op/clients': (req, res, body) => {
      const me = operator(req);
      const id = String(body.id || '').trim();
      if (!/^\d{1,15}$/.test(id)) throw new HttpError(400, 'Enter the Procore company ID (a number).');
      const name = String(body.name || '').trim().slice(0, 160);
      if (!name) throw new HttpError(400, 'Enter the company name.');
      if (!CLIENT_STATUSES.includes(body.status)) throw new HttpError(400, 'Pick a status.');
      const adminEmails = [...new Set(String(body.adminEmails || '').split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))];
      const bad = adminEmails.find(e => !EMAIL_RE.test(e));
      if (bad) throw new HttpError(400, `Not an email: ${bad}`);
      const existing = db.data.clients[id];
      db.data.clients[id] = { name, status: body.status, adminEmails, since: existing ? existing.since : new Date().toISOString().slice(0, 10),
                              updatedAt: new Date().toISOString(), updatedBy: me.email };
      db.save();
      return { id, ...db.data.clients[id] };
    },

    // ---------- campaign links ----------
    'GET /api/op/campaign-links': (req) => {
      operator(req);
      return { siteUrl: config.appUrl, pages: PUBLIC_PAGES.map(p => p.path), links: [...op.campaignLinks].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };   // newest first
    },
    'POST /api/op/campaign-links': (req, res, body) => {
      const me = operator(req);
      const name = String(body.name || '').trim().slice(0, 120);
      if (!name) throw new HttpError(400, 'Enter a name.');
      if (!PUBLIC_PAGES.some(p => p.path === body.page)) throw new HttpError(400, 'Pick a page.');
      const tag = k => String(body[k] || '').trim().toLowerCase();
      const [source, medium, campaign, content] = ['source', 'medium', 'campaign', 'content'].map(tag);
      for (const [k, v] of [['Source', source], ['Medium', medium], ['Campaign', campaign]]) {
        if (!UTM_RE.test(v)) throw new HttpError(400, `${k}: lower case letters, numbers and - _ . only.`);
      }
      if (content && !UTM_RE.test(content)) throw new HttpError(400, 'Content: lower case letters, numbers and - _ . only.');
      if (op.campaignLinks.length >= CAMPAIGN_LINKS_MAX) throw new HttpError(400, 'Too many links. Delete some first.');
      const link = { id: randomId(9), name, page: body.page, source, medium, campaign, content, createdAt: new Date().toISOString(), createdBy: me.email };
      op.campaignLinks.push(link);
      db.save();
      return link;
    },
    'DELETE /api/op/campaign-links': (req, res, body) => {
      operator(req);
      const i = op.campaignLinks.findIndex(l => l.id === body.id);
      if (i < 0) throw new HttpError(404, 'Link not found.');
      op.campaignLinks.splice(i, 1);
      db.save();
      return { ok: true };
    }
  };

  async function page(res, status = 200) {
    const html = await readFile(join(distDir, 'operator.html'));
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }

  async function handle(req, res) {
    // Private: never framed, never indexed, and the sign-in token in the URL is never sent on as a referrer.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const url = new URL(req.url, origin);
    const key = req.method + ' ' + url.pathname;
    try {
      if (key === 'GET /' || key === 'GET /auth/link') return await page(res);
      if (key === 'GET /robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('User-agent: *\nDisallow: /\n'); }
      if (key === 'GET /favicon.svg' || key === 'GET /favicon.ico') {
        const [file, type] = key.endsWith('svg') ? ['favicon.svg', 'image/svg+xml'] : ['favicon-48.png', 'image/png'];
        try { const b = await readFile(join(distDir, file)); res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' }); return res.end(b); }
        catch { throw new HttpError(404, 'Not found'); }
      }
      const fn = routes[key];
      if (!fn) throw new HttpError(404, 'Not found');
      let body = {};
      if (req.method !== 'GET') {
        if (req.headers.origin !== origin) throw new HttpError(403, 'Cross-origin request refused.');
        body = await readJson(req);
      }
      const result = await fn(req, res, body);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong on the server.' : err.message }));
    }
  }

  return { host, handle };
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 100_000) throw new HttpError(413, 'Request too large.'); chunks.push(c); }
  if (!chunks.length) return {};
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { throw new HttpError(400, 'Invalid JSON.'); }
}
