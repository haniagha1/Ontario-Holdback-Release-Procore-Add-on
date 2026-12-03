// HTTP app: serves the built pages, signs users in with Procore, and exposes the data API the pages use (RemoteStore).
// No framework – node:http only.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomId, makeSealer, safeEqual } from './crypto.js';
import { authorizeUrl, exchangeCode, revokeToken } from './procore/oauth.js';
import { ProcoreClient, ProcoreError } from './procore/client.js';
import { listCompanies, listProjects, syncProject } from './procore/sync.js';
import { makeMailer } from './email.js';
import { createOperator } from './operator.js';
import { INDEXNOW_KEY } from './indexnow.js';

const COOKIE = 'form6_sid';
const SESSION_IDLE_MS = 14 * 24 * 3600 * 1000;
const ACCESS_TTL_MS = 10 * 60 * 1000;          // how long a user's project list is trusted before asking Procore again
const PROFILE_KEYS = ['firstName', 'lastName', 'jobTitle', 'email', 'company', 'companyType', 'specialInstructions'];
const PROJECT_OVERRIDE_KEYS = ['owner', 'address', 'premises', 'lienPremises', 'lienOffice'];
const CONTRACT_OVERRIDE_KEYS = ['paymentDate', 'additionalInfo', 'owner', 'premises', 'lienPremises', 'lienOffice', 'holdbackOverride', 'tradeContact'];
const DEFAULT_SETTINGS = { paymentDays: 60, attachWord: true };
// App permissions, set by an admin on the Admin page:
//   admin  – everything, plus the Admin page (see users, set permissions, make other admins)
//   editor – mark Form 6s published, edit contract and project details
//   viewer – view only (pages, previews and downloads)
//   none   – no access to the app
// Each person's permission comes from, in order: ADMIN_EMAILS (always admin) → a permission set for that person →
// the rule for their Procore permission template in the selected company → that company's rule for everyone else.
// Until an admin sets rules for a company, everyone without their own permission is view-only.
const ROLES = ['admin', 'editor', 'viewer', 'none'];
const DEFAULT_ROLE = 'viewer';
// Pages allowed to show this app in a frame: Procore (embedded Full Screen / Side Panel app, all regions and sandboxes).
const FRAME_ANCESTORS = "'self' https://*.procore.com";
const HANDOFF_TTL_MS = 2 * 60 * 1000;          // a pop-up sign-in's one-time code must be redeemed by the embedded page this soon
/** Where to go after sign-in: one of this app's pages, with an optional simple query (e.g. ?companyid=1&projectid=2). */
const safeReturnTo = (v, dflt) => /^\/[\w-]+\.html(\?[\w.%=&-]*)?$/.test(v || '') ? v : dflt;
// Sign up for updates (public, from the landing page): a cap on sign-ups per window across everyone, and on the list size.
const SIGNUP_WINDOW_MS = 10 * 60 * 1000;
const SIGNUP_PER_WINDOW = 100;
const SIGNUP_MAX = 10_000;
const SIGNUP_PROJECTS = ['1–5', '6–20', '21–50', 'More than 50'];   // the landing page's Number of Projects choices
// Public pages, listed for search engines (robots.txt, sitemap.xml); the app pages behind sign-in are not.
// `updated` is the sitemap's lastmod: change it when the page's content changes.
export const PUBLIC_PAGES = [
  { path: '/', updated: '2026-12-03' },
  { path: '/annual-holdback-release.html', updated: '2026-12-03' },
  { path: '/holdback-release-january-2027.html', updated: '2026-12-03' },
  { path: '/procore-integration.html', updated: '2026-12-02' },
  { path: '/pricing.html', updated: '2026-12-02' },
  { path: '/holdback-release-calculator.html', updated: '2026-12-03' },
  { path: '/form-6-notice-of-annual-release.html', updated: '2026-12-03' },
  { path: '/holdback-calculation.html', updated: '2026-12-03' },
  { path: '/holdback-release-for-owners.html', updated: '2026-12-03' },
  { path: '/holdback-release-for-contractors.html', updated: '2026-12-03' },
  { path: '/holdback-release-for-subcontractors.html', updated: '2026-12-03' },
  { path: '/ontario-holdbacks-explained.html', updated: '2026-12-03' },
  { path: '/ccdc-contracts-annual-holdback-release.html', updated: '2026-12-03' },
  { path: '/about.html', updated: '2026-12-03' },
  { path: '/security.html', updated: '2026-12-03' },
  { path: '/privacy.html', updated: '2026-12-03' },
  { path: '/terms.html', updated: '2026-12-03' },
];
// Site icons and the link-preview image, copied into dist/ from src/public by the build. /favicon.ico is a 48px PNG.
const ASSETS = {
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/favicon.ico': ['favicon-48.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  '/og.png': ['og.png', 'image/png'],
};
// What the server answers while sign-in is closed (SIGN_IN=off); every other page goes to the landing page.
const LANDING_ONLY = new Set(['GET /index.html', 'GET /robots.txt', `GET /${INDEXNOW_KEY}.txt`, 'GET /sitemap.xml', 'GET /api/session', 'POST /api/updates',
  ...PUBLIC_PAGES.map(p => 'GET ' + p.path), ...Object.keys(ASSETS).map(p => 'GET ' + p)]);
const PHONE_RE = /^\+?[\d\s().-]{7,20}(\s*(x|ext\.?)\s*\d{1,6})?$/i;   // optional on the sign-up form; extensions allowed
const EMAIL_RE =/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
// Bump when server/procore/sync.js starts producing new or different contract data, so cached projects re-sync.
//   2: released retainage per invoice   3: commitment type
const SYNC_VERSION = 3;

/** A usable display name: Procore's name if it has one (it can be blank or a placeholder), else a known one, else the login. */
const displayName = (p, known) => {
  const n = String((p && p.name) || '').trim();
  return n.length > 1 ? n : (String(known || '').trim().length > 1 ? String(known).trim() : (p && p.login) || '');
};

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj && obj[k] !== undefined).map(k => [k, obj[k]]));

export function createApp({ config, db, distDir }) {
  const sealer = config.procoreConfigured ? makeSealer(config.sessionSecret) : null;
  const appOrigin = new URL(config.appUrl).origin;
  const appHost = new URL(config.appUrl).host.toLowerCase();
  const operator = createOperator({ config, db, distDir });   // the operator console, on its own host (OPERATOR_URL)
  // The dev address (DEV_URL): the same app and data on a second host, with sign-in always open but only for DEV_EMAILS,
  // its own Procore redirect URI and session cookies, and hidden from search engines.
  const devHost = config.devUrl ? new URL(config.devUrl).host.toLowerCase() : null;
  const dev = config.devUrl && config.procoreConfigured ? createApp({ db, distDir, config: { ...config,
    appUrl: config.devUrl, redirectUri: config.devUrl + '/auth/callback', secureCookies: config.devUrl.startsWith('https://'),
    signInOpen: true, signInEmails: config.devEmails, noindex: true, devUrl: '', operatorUrl: '' } }) : null;
  // On https the session cookie is SameSite=None + Partitioned so it also works inside Procore's iframe (a third-party
  // context); the iframe gets its own cookie through the pop-up sign-in handoff below. Plain http (local dev) keeps Lax.
  // Sessions made on the dev address are marked with its host and only work there (the data file is shared).
  const sessionHost = config.noindex ? appHost : '';
  const cookieAttrs = config.secureCookies ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax';
  const handoffs = new Map();   // one-time code -> { userId, expiresAt }   (pop-up sign-in -> embedded page)
  let signupWindow = { startedAt: 0, count: 0 };
  const mailer = config.signupNotifyTo.length ? makeMailer(config) : null;
  /** Emails a new sign-up to SIGNUP_NOTIFY_TO, in the background: a failed email never fails the sign-up (it's saved). */
  function notifySignup(s) {
    if (!mailer) return;
    const oneLine = v => String(v).replace(/[\r\n]+/g, ' ');
    mailer({
      to: config.signupNotifyTo,
      subject: `New HoldbackPro sign-up: ${oneLine(s.name)}${s.company ? ' – ' + oneLine(s.company) : ''}`,
      text: `Name: ${oneLine(s.name)}\nCompany: ${oneLine(s.company) || '–'}\nEmail: ${s.email}\nPhone: ${oneLine(s.phone || '–')}\nProjects: ${s.projects || '–'}\nSigned up: ${s.createdAt}\n`
        + (s.message ? `\nTell us more:\n${s.message}\n` : '')
    }).catch(err => console.error('Sign-up email failed:', err.message));
  }

  // ---------- sessions ----------
  function readSession(req) {
    // A browser can send more than one cookie with this name (e.g. a leftover one from another app on localhost, which
    // shares cookies across ports, or a partitioned copy). Use the one that is a known session.
    const sid = (req.headers.cookie || '').split(/;\s*/).map(s => s.split('='))
      .filter(([k]) => k === COOKIE).map(([, v]) => v).find(v => v && db.data.sessions[v] && (db.data.sessions[v].host || '') === sessionHost);
    const s = sid && db.data.sessions[sid];
    if (!s) return null;
    if (Date.now() - s.seenAt > SESSION_IDLE_MS) { delete db.data.sessions[sid]; db.save(); return null; }
    if (Date.now() - s.seenAt > 60_000) {
      s.seenAt = Date.now();
      const u = s.userId && db.data.users[s.userId];
      if (u) u.lastSeenAt = s.seenAt;
      db.save();
    }
    return { sid, s };
  }
  function newSession(res) {
    const sid = randomId();
    db.data.sessions[sid] = { createdAt: Date.now(), seenAt: Date.now(), ...(sessionHost && { host: sessionHost }) };
    db.save();
    res.setHeader('Set-Cookie', `${COOKIE}=${sid}; Path=/; HttpOnly; ${cookieAttrs}; Max-Age=${SESSION_IDLE_MS / 1000}`);
    return { sid, s: db.data.sessions[sid] };
  }
  function endSession(res, sid) {
    delete db.data.sessions[sid]; db.save();
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; ${cookieAttrs}; Max-Age=0`);
  }

  // ---------- users & Procore ----------
  const tokensOf = user => JSON.parse(sealer.open(user.tokens));
  const storeTokens = (user, t) => { user.tokens = sealer.seal(JSON.stringify(t)); db.save(); };
  const clientFor = user => new ProcoreClient(config, tokensOf(user), t => storeTokens(user, t), user.id);

  /** May this login sign in at this address? Any Procore login on the app's own address; on the dev address
   *  (config.signInEmails), only the people listed there. */
  const allowedHere = login => !config.signInEmails.length || config.signInEmails.includes(String(login || '').trim().toLowerCase());
  const NOT_ALLOWED_HERE = 'This address is for the HoldbackPro team only.';

  /** The signed-in user, whatever their permission (for choosing a company/project and reading the session). */
  function signedInUser(req) {
    const sess = readSession(req);
    const user = sess && sess.s.userId && db.data.users[sess.s.userId];
    if (!user || !user.tokens) throw new HttpError(401, 'Sign in with Procore first.');
    if (!allowedHere(user.login)) throw new HttpError(403, NOT_ALLOWED_HERE);
    return user;
  }
  /** The signed-in user, if they have access to the app (any permission but 'none'). */
  function currentUser(req) {
    const user = signedInUser(req);
    if (roleOf(user) === 'none') throw new HttpError(403, noAccessMessage(user));
    return user;
  }
  const noAccessMessage = user => {
    const company = user.companyId && db.company(user.companyId).name;
    return `You don't have access to HoldbackPro${company ? ' in ' + company : ''}. Ask an app admin for access.`;
  };

  // ---------- permissions ----------
  const isFixedAdmin = user => config.adminEmails.includes(String(user.login || '').toLowerCase());
  /**
   * The company's access rules by Procore company permission template ({ templates: { [template name]: permission }, others }),
   * or null if none saved yet. (Rules by project role, saved by earlier versions under `access`, no longer apply.)
   */
  const accessRulesOf = companyId => (companyId && db.data.companies[companyId] && db.data.companies[companyId].templateAccess) || null;
  const RANK = { none: 0, viewer: 1, editor: 2, admin: 3 };
  /** The person's company permission template in Procore (synced with an admin's token, see syncProcoreTemplates), or ''. */
  function procoreTemplateOf(user, companyId) {
    const sync = companyId && db.data.companies[companyId] && db.data.companies[companyId].templateSync;
    return (sync && sync.users && sync.users[user.id]) || '';
  }
  /** The rule that applies through the person's company permission template, or null. */
  function templateRuleOf(user, companyId, rules) {
    const name = procoreTemplateOf(user, companyId);
    const r = name && rules.templates[name];
    return ROLES.includes(r) ? { name, permission: r } : null;
  }
  /**
   * Where a person's permission in a company comes from: 'config' | 'procore' | 'others' | 'default'.
   * companyId: the company whose rules apply (default: the one the person has selected).
   * (Permissions set for one person by earlier versions, `user.role`, are no longer used.)
   */
  function roleSourceOf(user, companyId = user.companyId, rules = accessRulesOf(companyId)) {
    if (isFixedAdmin(user)) return 'config';
    if (!rules) return 'default';
    return templateRuleOf(user, companyId, rules) ? 'procore' : 'others';
  }
  function roleOf(user, companyId = user.companyId, rules = accessRulesOf(companyId)) {
    switch (roleSourceOf(user, companyId, rules)) {
      case 'config': return 'admin';
      case 'procore': return templateRuleOf(user, companyId, rules).permission;
      case 'others': return ROLES.includes(rules.others) ? rules.others : DEFAULT_ROLE;
      default: return DEFAULT_ROLE;
    }
  }
  const canEdit = user => ['admin', 'editor'].includes(roleOf(user));
  /** The signed-in user, if they may change release tracking and contract or project details. */
  function editor(req) {
    const u = currentUser(req);
    if (!canEdit(u)) throw new HttpError(403, 'You have view-only access. Ask an admin for edit access.');
    return u;
  }
  function admin(req) {
    const u = currentUser(req);
    if (roleOf(u) !== 'admin') throw new HttpError(403, 'Only admins can do this.');
    return u;
  }

  /**
   * Read everyone's Procore company permission template with an admin's own Procore access: the company-level templates
   * (GET /rest/v1.0/companies/{id}/permission_templates?filters[type]=company_tools) and who has which
   * (company_permission_template on GET /rest/v1.3/companies/{id}/users). Runs each time an admin signs in, when an admin
   * opens a company that was never synced, and from the Admin page. One sync per company at a time.
   */
  const syncing = new Map();   // companyId -> promise
  function syncProcoreTemplates(adminUser, companyId) {
    if (!companyId || !adminUser.tokens) return Promise.resolve();
    if (syncing.has(companyId)) return syncing.get(companyId);
    const run = (async () => {
      const c = db.company(companyId);
      try {
        const client = clientFor(adminUser);
        const people = await client.getAll(`/rest/v1.3/companies/${companyId}/users`, {}, companyId);
        const users = {};
        for (const u of people) {
          const t = u && u.company_permission_template;
          if (u && u.id && t && t.name) users[u.id] = String(t.name);
        }
        let templates = [];
        try {
          templates = (await client.getAll(`/rest/v1.0/companies/${companyId}/permission_templates`, { 'filters[type]': 'company_tools' }, companyId))
            .filter(t => t && t.name).map(t => String(t.name));
        } catch (err) {
          // Without access to the template list, the templates people actually have are still listed.
          if (!(err instanceof ProcoreError && (err.status === 403 || err.status === 404))) throw err;
        }
        c.templateSync = { templates, users, syncedAt: Date.now(), syncedBy: displayName(adminUser), error: '' };
      } catch (err) {
        console.error('Procore permission template sync failed for company ' + companyId + ': ' + err.message);
        c.templateSync = { templates: [], users: {}, ...c.templateSync, failedAt: Date.now(),
                           error: err instanceof ProcoreError ? 'Procore returned ' + err.status + (err.detail ? ': ' + err.detail : '') : 'Sync failed' };
      }
      db.save();
    })().finally(() => syncing.delete(companyId));
    syncing.set(companyId, run);
    return run;
  }

  const isoOf = ms => (ms ? new Date(ms).toISOString() : null);
  /**
   * One person for the Admin page's activity log: their permission (from the rules), their company permission template,
   * when they signed in, and the Form 6s they marked published in this company (release records keep who marked them, by name).
   */
  function userView(user, companyId) {
    const name = displayName(user);
    const releases = companyId ? Object.entries(db.company(companyId).releases) : [];
    const mine = releases.filter(([, r]) => r.by === name && r.processedAt)
      .map(([key, r]) => ({ at: r.processedAt, what: 'Form 6 published' + (r.contractor ? ' – ' + r.contractor : ''), dueISO: key.split('|')[1], projectName: r.projectName || '' }));
    const last = mine.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null;
    return {
      id: user.id, name, login: user.login || '', fixedAdmin: isFixedAdmin(user),
      role: roleOf(user, companyId), roleSource: roleSourceOf(user, companyId),
      signedIn: !!user.tokens, lastSeenAt: isoOf(user.lastSeenAt),
      firstSignInAt: isoOf(user.firstSignInAt), lastSignInAt: isoOf(user.lastSignInAt), signIns: user.signIns || 0,
      // Their company permission template in Procore ('' when they have none, or before the first sync).
      procoreTemplate: procoreTemplateOf(user, companyId),
      published: mine.length,
      lastAction: last
    };
  }

  /** Would the company still have an admin under these rules? */
  function hasAdminLeft(companyId, change) {
    const rules = change.rules || accessRulesOf(companyId);
    return Object.values(db.data.users).some(u => roleOf(u, companyId, rules) === 'admin');
  }

  /** Projects this user can see in a company, straight from Procore with the user's own token (cached briefly). */
  async function projectsFor(user, companyId, fresh = false) {
    user.projectAccess ||= {};
    const cached = user.projectAccess[companyId];
    if (!fresh && cached && Date.now() - cached.checkedAt < ACCESS_TTL_MS) return cached.projects;
    const projects = await listProjects(clientFor(user), companyId);
    user.projectAccess[companyId] = { projects, checkedAt: Date.now() };
    db.save();
    return projects;
  }

  async function selected(user) {
    if (!user.companyId || !user.projectId) throw new HttpError(409, 'Choose a Procore company and project on the Setup page.');
    const projects = await projectsFor(user, user.companyId);
    const p = projects.find(x => x.procoreId === user.projectId);
    if (!p) throw new HttpError(403, 'You no longer have access to the selected project in Procore.');
    return { companyId: user.companyId, project: p, stored: db.project(user.companyId, user.projectId) };
  }

  const appProjectId = pid => 'procore-project-' + pid;
  function projectView({ project, stored }) {
    return {
      id: appProjectId(project.procoreId), name: project.name, address: project.address, owner: '', premises: project.address,
      lienPremises: '', lienOffice: '', ...stored.overrides, source: 'procore', externalIds: { procoreProjectId: project.procoreId }
    };
  }

  async function contractsFor(user, sel, force = false) {
    // Also re-sync when the cache came from an older version of the sync (it may lack fields such as released amounts).
    const stale = !sel.stored.syncedAt || sel.stored.syncVersion !== SYNC_VERSION || Date.now() - sel.stored.syncedAt > config.syncMaxAgeMs;
    if (force || stale) {
      sel.stored.contracts = await syncProject(clientFor(user), sel.companyId, sel.project.procoreId);
      sel.stored.syncedAt = Date.now();
      sel.stored.syncVersion = SYNC_VERSION;
      sel.stored.name = sel.project.name;
      db.save();
    }
    const projectId = appProjectId(sel.project.procoreId);
    return {
      syncedAt: new Date(sel.stored.syncedAt).toISOString(),
      contracts: (sel.stored.contracts || []).map(c => ({ ...c, projectId, ...sel.stored.contractOverrides[c.id] }))
    };
  }

  function releasesFor(companyId, contractIds) {
    const all = db.company(companyId).releases;
    return Object.fromEntries(Object.entries(all).filter(([k]) => contractIds.has(k.split('|')[0])));
  }

  /** End of a pop-up sign-in: give the page that opened it (this app, in Procore's iframe) a one-time code, then close. */
  function popupDone(res, userId) {
    for (const [k, v] of handoffs) if (v.expiresAt < Date.now()) handoffs.delete(k);
    const code = randomId(24);
    handoffs.set(code, { userId, expiresAt: Date.now() + HANDOFF_TTL_MS });
    const message = JSON.stringify({ type: 'form6-sign-in', code });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Signed in</title>
<p style="font:15px system-ui,sans-serif;margin:40px;text-align:center">Signed in. You can close this window.</p>
<script>
  if (window.opener) { window.opener.postMessage(${message}, ${JSON.stringify(appOrigin)}); window.close(); }
  else location.replace('/contracts.html');
</script>`);
  }

  // ---------- routes ----------
  const routes = {
    // Search engines: index the public pages only.
    'GET /robots.txt': async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (config.noindex) return res.end('User-agent: *\nDisallow: /\n');   // the dev address
      res.end('User-agent: *\n' + [...PUBLIC_PAGES.map(p => p.path === '/' ? '/$' : p.path), ...Object.keys(ASSETS), `/${INDEXNOW_KEY}.txt`].map(p => `Allow: ${p}\n`).join('') +
        `Disallow: /\nSitemap: ${config.appUrl}/sitemap.xml\n`);
    },
    // IndexNow key file (server/indexnow.js).
    [`GET /${INDEXNOW_KEY}.txt`]: async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(INDEXNOW_KEY);
    },
    'GET /sitemap.xml': async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        PUBLIC_PAGES.map(p => `  <url><loc>${config.appUrl}${p.path}</loc><lastmod>${p.updated}</lastmod></url>\n`).join('') + '</urlset>\n');
    },
    'GET /auth/login': async (req, res, url) => {
      if (!config.procoreConfigured) throw new HttpError(503, 'Procore is not configured on this server (see .env.example).');
      const sess = readSession(req) || newSession(res);
      sess.s.oauthState = randomId(24);
      sess.s.returnTo = safeReturnTo(url.searchParams.get('returnTo'), '/contracts.html');
      // ?popup=1: sign-in runs in a pop-up opened by the app embedded in Procore; the callback hands the result back to it.
      sess.s.popup = url.searchParams.get('popup') === '1';
      db.save();
      redirect(res, authorizeUrl(config, sess.s.oauthState));
    },

    'GET /auth/callback': async (req, res, url) => {
      const sess = readSession(req);
      const state = url.searchParams.get('state'), code = url.searchParams.get('code');
      if (!sess || !sess.s.oauthState || !state || !safeEqual(state, sess.s.oauthState)) throw new HttpError(400, 'Sign-in expired or did not start here. Try again.');
      delete sess.s.oauthState;
      if (!code) throw new HttpError(400, 'Procore did not approve the sign-in: ' + (url.searchParams.get('error') || 'no code'));
      const tokens = await exchangeCode(config, code);
      const probe = new ProcoreClient(config, tokens, () => {}, 'signin');
      const { body: me } = await probe.get('/rest/v1.0/me');
      if (!allowedHere(me.login)) {
        // Not one of ours: hand back the Procore access right away and keep nothing about them.
        await revokeToken(config, probe.tokens.accessToken).catch(() => {});
        delete db.data.sessions[sess.sid]; db.save();
        throw new HttpError(403, NOT_ALLOWED_HERE + ` You signed in to Procore as ${me.login || 'an unknown account'}. ` +
          'To use another Procore account, sign out of Procore first, then try again.');
      }
      const user = (db.data.users[me.id] ||= { id: me.id, profile: {}, settings: {} });
      const now = Date.now();
      Object.assign(user, { name: displayName(me, user.name), login: me.login, lastSeenAt: now, lastSignInAt: now, signIns: (user.signIns || 0) + 1 });
      user.firstSignInAt ||= now;
      storeTokens(user, probe.tokens);
      // An admin signing in re-reads everyone's company permission templates with their own Procore access (in the background).
      if (user.companyId && roleOf(user) === 'admin') syncProcoreTemplates(user, user.companyId);
      // New session id on sign-in (no session fixation).
      const returnTo = sess.s.returnTo || '/contracts.html', popup = sess.s.popup;
      delete db.data.sessions[sess.sid];
      newSession(res).s.userId = me.id;
      db.save();
      if (popup) return popupDone(res, me.id);
      redirect(res, returnTo);
    },

    // The embedded page trades the pop-up's one-time code for a session of its own (its cookie lives in Procore's partition).
    'POST /auth/handoff': async (req, res, url, body) => {
      const code = String(body.code || '');
      const h = handoffs.get(code);
      handoffs.delete(code);
      if (!h || h.expiresAt < Date.now() || !db.data.users[h.userId]) throw new HttpError(400, 'Sign-in expired. Try again.');
      const old = readSession(req);
      if (old) delete db.data.sessions[old.sid];
      newSession(res).s.userId = h.userId;
      db.save();
      json(res, 200, { ok: true });
    },

    'POST /auth/logout': async (req, res) => {
      const sess = readSession(req);
      if (sess) {
        const user = sess.s.userId && db.data.users[sess.s.userId];
        if (user && user.tokens) {
          // Signing out of this app revokes its Procore access for this user; they approve again on next sign-in.
          await revokeToken(config, tokensOf(user).accessToken);
          delete user.tokens;
        }
        endSession(res, sess.sid);
      }
      json(res, 200, { ok: true });
    },

    // Old sign-out address: the landing page (/) now shows the signed-out message.
    'GET /auth/signed-out': async (req, res) => redirect(res, '/?signedOut=1'),

    'GET /api/session': async (req) => {
      const sess = readSession(req);
      const found = sess && sess.s.userId && db.data.users[sess.s.userId];
      const user = found && allowedHere(found.login) ? found : null;
      return {
        procore: config.procoreConfigured,
        signInOpen: config.signInOpen,
        signedIn: !!(user && user.tokens),
        user: user ? { name: displayName(user), login: user.login } : null,
        role: user ? roleOf(user) : null,
        noAccessMessage: user && roleOf(user) === 'none' ? noAccessMessage(user) : '',
        canEdit: user ? canEdit(user) : false,
        isAdmin: user ? roleOf(user) === 'admin' : false,
        companyId: user ? user.companyId || null : null,
        projectId: user ? user.projectId || null : null,
        procoreWebUrl: config.webUrl
      };
    },

    // ---------- sign up for updates (public: anyone on the landing page, no sign-in) ----------
    'POST /api/updates': async (req, res, url, body) => {
      const name = String(body.name || '').trim().slice(0, 120);
      const company = String(body.company || '').trim().slice(0, 160);
      const email = String(body.email || '').trim().toLowerCase();
      const projects = SIGNUP_PROJECTS.includes(body.projects) ? body.projects : '';
      const message = String(body.message || '').trim().slice(0, 2000);
      const phone = String(body.phone || '').trim();
      if (!name || email.length > 200 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter your name and a valid email.');
      if (phone && !PHONE_RE.test(phone)) throw new HttpError(400, 'Enter a valid phone number, or leave it blank.');
      // Hidden field people never fill in: answer as usual, keep nothing.
      if (String(body.website || '').trim()) return { ok: true };
      if (Date.now() - signupWindow.startedAt > SIGNUP_WINDOW_MS) signupWindow = { startedAt: Date.now(), count: 0 };
      if (++signupWindow.count > SIGNUP_PER_WINDOW) throw new HttpError(429, 'Too many sign-ups right now. Try again in a few minutes.');
      const now = new Date().toISOString();
      const existing = db.data.signups[email];
      if (!existing && Object.keys(db.data.signups).length >= SIGNUP_MAX) throw new HttpError(503, 'Sign-ups are closed for now.');
      db.data.signups[email] = { name, company, email, phone, projects, message, createdAt: existing ? existing.createdAt : now, updatedAt: now };
      db.save();
      if (!existing) notifySignup(db.data.signups[email]);
      // Same answer for new and repeat sign-ups, so the form doesn't reveal who is on the list.
      return { ok: true };
    },

    'GET /api/companies': async (req) => listCompanies(clientFor(signedInUser(req))),

    'GET /api/projects': async (req, res, url) => {
      const user = signedInUser(req);
      const companyId = Number(url.searchParams.get('companyId') || user.companyId);
      if (!companyId) return [];
      return projectsFor(user, companyId, url.searchParams.get('fresh') === '1');
    },

    'PUT /api/selection': async (req, res, url, body) => {
      const user = signedInUser(req);
      const companyId = Number(body.companyId), projectId = Number(body.projectId) || null;
      const companies = await listCompanies(clientFor(user));
      const company = companies.find(c => c.id === companyId);
      if (!company) throw new HttpError(403, 'You do not have access to that company in Procore.');
      if (projectId && !(await projectsFor(user, companyId, true)).some(p => p.procoreId === projectId)) {
        throw new HttpError(403, 'You do not have access to that project in Procore.');
      }
      db.company(companyId).name = company.name;
      Object.assign(user, { companyId, projectId });
      // Procore's /me only returns the person's name when asked within a company.
      try { user.name = displayName((await clientFor(user).get('/rest/v1.0/me', { company_id: companyId }, companyId)).body, user.name); } catch {}
      db.save();
      // First time anyone opens this company as an admin: read everyone's Procore company permission templates there (in the background).
      if (!db.company(companyId).templateSync && roleOf(user) === 'admin') syncProcoreTemplates(user, companyId);
      return { companyId, projectId };
    },

    'GET /api/project': async (req) => projectView(await selected(currentUser(req))),
    'PUT /api/project': async (req, res, url, body) => {
      const sel = await selected(editor(req));
      Object.assign(sel.stored.overrides, pick(body, PROJECT_OVERRIDE_KEYS));
      db.save();
      return projectView(sel);
    },

    // Every project in the selected company, with its owner and lien details (set up ahead of time on the Setup page).
    'GET /api/company-projects': async (req) => {
      const user = currentUser(req);
      if (!user.companyId) throw new HttpError(409, 'Choose a Procore company on the Contracts page.');
      const saved = db.company(user.companyId).projects || {};
      return (await projectsFor(user, user.companyId))
        .map(project => ({ ...projectView({ project, stored: saved[project.procoreId] || { overrides: {} } }), label: project.label, active: project.active }));
    },
    'PUT /api/company-projects/:id': async (req, res, url, body, id) => {
      const user = editor(req);
      if (!user.companyId) throw new HttpError(409, 'Choose a Procore company on the Contracts page.');
      const project = (await projectsFor(user, user.companyId)).find(p => appProjectId(p.procoreId) === id || String(p.procoreId) === id);
      if (!project) throw new HttpError(404, 'You do not have access to that project in Procore.');
      const stored = db.project(user.companyId, project.procoreId);
      Object.assign(stored.overrides, pick(body, PROJECT_OVERRIDE_KEYS));
      db.save();
      return projectView({ project, stored });
    },

    'GET /api/contracts': async (req) => { const u = currentUser(req); return contractsFor(u, await selected(u)); },
    'POST /api/sync': async (req) => { const u = currentUser(req); return contractsFor(u, await selected(u), true); },

    'PUT /api/contracts/:id': async (req, res, url, body, id) => {
      const u = editor(req), sel = await selected(u);
      if (!(sel.stored.contracts || []).some(c => c.id === id)) throw new HttpError(404, 'Contract not found in the selected project.');
      const o = (sel.stored.contractOverrides[id] ||= {});
      for (const [k, v] of Object.entries(pick(body, CONTRACT_OVERRIDE_KEYS))) {
        if (v === '' || v === null) delete o[k]; else o[k] = k === 'holdbackOverride' ? Number(v) : String(v);
      }
      if (!Object.keys(o).length) delete sel.stored.contractOverrides[id];
      db.save();
      return { ok: true };
    },

    'GET /api/releases': async (req) => {
      const u = currentUser(req), sel = await selected(u);
      return releasesFor(sel.companyId, new Set((sel.stored.contracts || []).map(c => c.id)));
    },
    'PATCH /api/releases': async (req, res, url, body) => {
      const u = editor(req), sel = await selected(u);
      const key = String(body.key || '');
      const [contractId, due] = key.split('|');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due || '') || !(sel.stored.contracts || []).some(c => c.id === contractId)) {
        throw new HttpError(400, 'Unknown contract or anniversary.');
      }
      const all = db.company(sel.companyId).releases;
      if (body.patch === null) delete all[key];
      else {
        const r = { ...all[key] };
        for (const k of ['processedAt', 'releasedAt']) {
          if (!(k in (body.patch || {}))) continue;
          if (body.patch[k] == null) delete r[k]; else r[k] = new Date(body.patch[k]).toISOString();
        }
        const c = sel.stored.contracts.find(x => x.id === contractId);
        if (r.processedAt || r.releasedAt) all[key] = { ...r, by: displayName(u), contractor: c.contractor || '', projectName: sel.project.name || '' };
        else delete all[key];
      }
      db.save();
      return { ok: true };
    },

    'GET /api/profile': async (req) => currentUser(req).profile || {},
    'PUT /api/profile': async (req, res, url, body) => {
      const u = currentUser(req);
      u.profile = Object.fromEntries(Object.entries(pick(body, PROFILE_KEYS)).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
      db.save();
      return u.profile;
    },
    'GET /api/settings': async (req) => ({ ...DEFAULT_SETTINGS, ...currentUser(req).settings }),
    'PUT /api/settings': async (req, res, url, body) => {
      const u = currentUser(req);
      const s = {};
      if ('paymentDays' in body) s.paymentDays = Math.max(0, Math.min(365, Number(body.paymentDays) || 0));
      if ('attachWord' in body) s.attachWord = !!body.attachWord;
      u.settings = { ...u.settings, ...s };
      db.save();
      return { ...DEFAULT_SETTINGS, ...u.settings };
    },

    // ---------- admin: everyone who has signed in, their Procore company permission template and their permission here ----------
    'GET /api/admin/users': async (req, res, url) => {
      const me = admin(req);
      const companyId = me.companyId;
      // ?sync=1: read everyone's company permission templates again now, with this admin's Procore access. Otherwise wait
      // for a sync that is already running (e.g. the one started when this admin signed in).
      if (companyId && url.searchParams.get('sync') === '1') await syncProcoreTemplates(me, companyId);
      else if (syncing.has(companyId)) await syncing.get(companyId);
      const rules = accessRulesOf(companyId);
      const sync = companyId ? db.company(companyId).templateSync : null;
      // How many people in the Procore company directory have each template.
      const holders = {};
      Object.values((sync && sync.users) || {}).forEach(name => { holders[name] = (holders[name] || 0) + 1; });
      const names = new Set([...((sync && sync.templates) || []), ...Object.keys(holders), ...Object.keys((rules && rules.templates) || {})]);
      return {
        companyId, companyName: companyId ? db.company(companyId).name || '' : '', roles: ROLES,
        access: rules ? { templates: rules.templates, others: rules.others, updatedAt: rules.updatedAt || null, updatedBy: rules.updatedBy || '' } : null,
        defaultRole: DEFAULT_ROLE,
        procoreTemplates: [...names].sort((x, y) => x.localeCompare(y)).map(name => ({ name, people: holders[name] || 0 })),
        sync: sync ? { syncedAt: sync.syncedAt ? new Date(sync.syncedAt).toISOString() : null, syncedBy: sync.syncedBy || '',
                       people: Object.keys(sync.users || {}).length, error: sync.error || '' } : null,
        users: Object.values(db.data.users).map(u => userView(u, companyId))
          .sort((x, y) => String(y.lastSeenAt || '').localeCompare(String(x.lastSeenAt || '')) || x.name.localeCompare(y.name))   // most recently active first
      };
    },

    // Update sign-ups from the landing page: server admins (ADMIN_EMAILS) only, never a client company's own admins.
    'GET /api/admin/signups': async (req) => {
      const me = currentUser(req);
      if (!isFixedAdmin(me)) throw new HttpError(403, 'Only server admins can see update sign-ups.');
      return Object.values(db.data.signups).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },

    // Access by Procore company permission template, for the admin's selected company.
    'PUT /api/admin/access': async (req, res, url, body) => {
      const me = admin(req);
      const companyId = me.companyId;
      if (!companyId) throw new HttpError(409, 'Choose a Procore company first.');
      const templates = {};
      for (const [name, permission] of Object.entries(body.templates || {}).slice(0, 300)) {
        const n = String(name).trim().slice(0, 200);
        if (!n) continue;
        if (!ROLES.includes(permission)) throw new HttpError(400, `Choose a permission for "${n}".`);
        templates[n] = permission;
      }
      if (!ROLES.includes(body.others)) throw new HttpError(400, 'Choose a permission for everyone else.');
      const rules = { templates, others: body.others, updatedAt: new Date().toISOString(), updatedBy: displayName(me) };
      if (!hasAdminLeft(companyId, { rules })) throw new HttpError(400, 'These rules would leave no admin. Keep at least one admin.');
      db.company(companyId).templateAccess = rules;
      db.save();
      return { templates: rules.templates, others: rules.others, updatedAt: rules.updatedAt, updatedBy: rules.updatedBy };
    }
  };

  function route(method, path) {
    if (routes[method + ' ' + path]) return [routes[method + ' ' + path]];
    const m = path.match(/^\/api\/(contracts|company-projects)\/([\w-]+)$/);
    const fn = m && routes[`${method} /api/${m[1]}/:id`];
    return fn ? [fn, m[2]] : null;
  }

  async function serveStatic(res, path) {
    if (ASSETS[path]) {
      try {
        const [file, type] = ASSETS[path], body = await readFile(join(distDir, file));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
        res.end(body);
        return true;
      } catch { return false; }
    }
    const name = path === '/' ? 'index.html' : path.slice(1);
    if (!/^[\w-]+\.html$/.test(name) || name === 'operator.html') return false;   // the operator page only on its own host
    try {
      const html = await readFile(join(distDir, name));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
      return true;
    } catch { return false; }
  }

  return async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Framing: only this app and Procore (where it runs as an embedded app) may show it in a frame.
    res.setHeader('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`);
    res.setHeader('Referrer-Policy', 'same-origin');
    const url = new URL(req.url, config.appUrl);
    // One address: opened at another one (e.g. the Render URL next to a custom domain), go to APP_URL. Sign-ups and
    // sign-in only work from APP_URL (same-origin checks, cookies, the Procore redirect URI). Local addresses are left alone.
    const host = String(req.headers.host || '').toLowerCase();
    if (operator && host === operator.host) return operator.handle(req, res);
    if (dev && host === devHost) return dev(req, res);
    if (config.noindex) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (host && host !== appHost && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(301, { Location: config.appUrl + req.url, 'Cache-Control': 'no-store' });
      return res.end();
    }
    try {
      // Sign-in closed (SIGN_IN=off): only the landing page, its sign-up form and the session check it reads.
      if (!config.signInOpen && !LANDING_ONLY.has(req.method + ' ' + url.pathname)) {
        if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return redirect(res, '/');
        throw new HttpError(404, 'Not found');
      }
      const r = route(req.method, url.pathname);
      if (!r) {
        if (req.method === 'GET' && await serveStatic(res, url.pathname)) return;
        throw new HttpError(404, 'Not found');
      }
      let body = {};
      if (req.method !== 'GET') {
        // Cross-site request protection: state-changing calls must come from this app's own pages.
        const origin = req.headers.origin;
        if (origin !== appOrigin) throw new HttpError(403, 'Cross-origin request refused.');
        body = await readJson(req);
      }
      const [fn, param] = r;
      const result = await fn(req, res, url, body, param);
      if (!res.headersSent && result !== undefined) json(res, 200, result);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : err instanceof ProcoreError ? (err.status === 401 || err.status === 403 ? err.status : 502) : 500;
      if (status >= 500 || err instanceof ProcoreError) console.error(err.message);
      if (status === 500) console.error(err);
      const procoreSays = err instanceof ProcoreError && err.detail ? ` Procore says: "${err.detail}"` : '';
      const message = err instanceof ProcoreError
        ? (err.status === 401 ? 'Your Procore sign-in has expired. Sign in again.'
          : err.status === 403 ? 'Procore refused access. Usually this means the app is not installed in this Procore company yet (Company Admin → App Management), or your account lacks permission for this company or project.' + procoreSays
          : 'Procore is not responding as expected. Try again shortly.' + procoreSays)
        : status === 500 ? 'Something went wrong on the server.' : err.message;
      if (url.pathname.startsWith('/auth/')) { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(message); }
      else json(res, status, { error: message });
    }
  };
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function redirect(res, location) { res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }); res.end(); }

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 100_000) throw new HttpError(413, 'Request too large.'); chunks.push(c); }
  if (!chunks.length) return {};
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { throw new HttpError(400, 'Invalid JSON.'); }
}
