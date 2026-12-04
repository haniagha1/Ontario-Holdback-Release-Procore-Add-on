// End-to-end: sign in through a fake Procore, pick a project, sync contracts, track releases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { loadConfig } from '../server/config.js';

// ---------- fake Procore ----------
const calls = [];
let tokenSeq = 0;
// Two Procore people: the code they sign in with decides who they are; their tokens remember it.
const PEOPLE = {
  'good-code': { id: 501, name: 'TEST User', login: 'test.user@example.com', template: 'Project Manager', job: 'PM', employee: true },
  'viewer-code': { id: 502, name: 'TEST Viewer', login: 'test.viewer@example.com', template: 'Read Only', job: 'Accountant', employee: true },
  // Someone from another company: anyone with a Procore login may sign in.
  'outsider-code': { id: 503, name: 'TEST Outsider', login: 'test.outsider@other.test', template: 'Read Only', job: 'Sub', employee: false }
};
const tokenPerson = {};
const emails = [];
const fake = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = ''; for await (const c of req) body += c;
  calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, company: req.headers['procore-company-id'] });
  const send = (v, headers = {}) => { res.writeHead(200, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(v)); };
  if (url.pathname === '/oauth/token') {
    const p = new URLSearchParams(body);
    if (p.get('client_secret') !== 'test-secret') { res.writeHead(401); return res.end('{}'); }
    if (p.get('grant_type') === 'authorization_code' && !PEOPLE[p.get('code')]) { res.writeHead(400); return res.end('{}'); }
    tokenSeq++;
    tokenPerson['access-' + tokenSeq] = p.get('grant_type') === 'authorization_code' ? PEOPLE[p.get('code')] : tokenPerson[p.get('refresh_token').replace('refresh-', 'access-')];
    return send({ access_token: 'access-' + tokenSeq, refresh_token: 'refresh-' + tokenSeq, expires_in: 5400, token_type: 'bearer' });
  }
  if (url.pathname === '/oauth/revoke') return send({});
  // Fake Resend (RESEND_API_URL points here): remember each email.
  if (url.pathname === '/emails') {
    if (req.headers.authorization !== 'Bearer test-resend-key') { res.writeHead(401); return res.end('{}'); }
    emails.push(JSON.parse(body));
    return send({ id: 'email-' + emails.length });
  }
  if (!/^Bearer access-\d+$/.test(req.headers.authorization || '')) { res.writeHead(401); return res.end('{}'); }
  const who = tokenPerson[req.headers.authorization.slice(7)] || PEOPLE['good-code'];
  switch (url.pathname) {
    case '/rest/v1.0/me': return send({ id: who.id, name: who.name, login: who.login });
    case '/rest/v1.3/companies/9/me':
      return send({ id: who.id, name: who.name, job_title: who.job, is_employee: who.employee, email_address: who.login,
                    permission_template: { id: 1, name: who.template, category: 'internal' } });
    case '/rest/v1.0/companies': return send([{ id: 9, name: 'TEST Builders', is_active: true }]);
    // Company permission templates, and who has which in the company directory (read with an admin's token)
    case '/rest/v1.0/companies/9/permission_templates':
      if (url.searchParams.get('filters[type]') !== 'company_tools') { res.writeHead(400); return res.end('{}'); }
      return send([{ id: 1, name: 'Company Admin', type: 'company_tools' }, { id: 2, name: 'Accounting', type: 'company_tools' },
                   { id: 3, name: 'Field Staff', type: 'company_tools' }, { id: 4, name: 'Unused', type: 'company_tools' }]);
    case '/rest/v1.3/companies/9/users':
      return send([{ id: 501, name: 'TEST User', company_permission_template: { id: 1, name: 'Company Admin' } },
                   { id: 502, name: 'TEST Viewer', company_permission_template: { id: 2, name: 'Accounting' } },
                   { id: 777, name: 'TEST Field', company_permission_template: { id: 3, name: 'Field Staff' } },
                   { id: 778, name: 'TEST Nobody', company_permission_template: null }]);
    case '/rest/v1.1/projects': return send([{ id: 100, name: 'TEST Tower', address: '1 Test St', city: 'Toronto', state_code: 'ON', zip: 'M1M 1M1', active: true }]);
    case '/rest/v2.0/companies/9/projects/100/commitment_contracts':
      return send({ data: [{ id: 1, number: 'SC-001', title: 'Concrete', executed: true, contract_date: '2024-04-01', retainage_percent: 10, grand_total: '100000.00', vendor: { id: '77', name: 'TEST Concrete Ltd.' } }] });
    case '/rest/v1.1/requisitions':
      return send([
        { id: 11, number: 1, commitment_id: 1, status: 'approved', requisition_end: '2025-02-28', billing_date: '2025-03-05', invoice_type: 'progress', summary: { total_retainage: '4000.00' } },
        { id: 12, number: 2, commitment_id: 1, status: 'approved', requisition_end: '2025-03-31', billing_date: '2025-04-05', invoice_type: 'progress', summary: { total_retainage: '6000.00' } },
        { id: 13, number: 3, commitment_id: 1, status: 'draft', requisition_end: '2025-04-30', billing_date: '2025-05-05', invoice_type: 'progress', summary: { total_retainage: '8000.00' } },
        { id: 14, number: 4, commitment_id: 1, status: 'approved', requisition_end: '2025-06-30', billing_date: '2025-07-05', invoice_type: 'retainage_release', summary: { total_retainage: '1000.00' } }
      ], { Total: '4' });
    case '/rest/v1.1/requisitions/14':
      return send({ id: 14, items: [{ work_completed_retainage_released_this_period: '5000.00', materials_stored_retainage_released_this_period: '0.00' }] });
  }
  res.writeHead(404); res.end('{}');
});

// ---------- app under test ----------
let app, appUrl, dir, db;
const jar = {};
async function call(method, path, body) {
  const headers = { Cookie: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ') };
  if (method !== 'GET') { headers.Origin = appUrl; headers['Content-Type'] = 'application/json'; }
  const res = await fetch(appUrl + path, { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) jar[k] = v; else delete jar[k]; }
  return res;
}
const getJson = async (path) => { const r = await call('GET', path); return { status: r.status, body: await r.json() }; };

before(async () => {
  await new Promise(r => fake.listen(0, r));
  const procore = 'http://127.0.0.1:' + fake.address().port;
  dir = mkdtempSync(join(tmpdir(), 'form6-test-'));
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'contracts.html'), '<!doctype html><title>contracts</title>');
  writeFileSync(join(dir, 'dist', 'index.html'), '<!doctype html><title>landing</title>');
  writeFileSync(join(dir, 'dist', 'annual-holdback-release.html'), '<!doctype html><title>construction act</title>');
  writeFileSync(join(dir, 'dist', 'procore-integration.html'), '<!doctype html><title>procore integration</title>');
  writeFileSync(join(dir, 'dist', 'pricing.html'), '<!doctype html><title>pricing</title>');
  for (const f of ['holdback-release-calculator.html', 'form-6-notice-of-annual-release.html', 'holdback-calculation.html',
                   'holdback-release-for-owners.html', 'holdback-release-for-contractors.html', 'holdback-release-for-subcontractors.html',
                   'ontario-holdbacks-explained.html', 'ccdc-contracts-annual-holdback-release.html', 'holdback-release-january-2027.html',
                   'why-holdback-release-is-tedious.html',
                   'about.html', 'security.html', 'privacy.html', 'terms.html'])
    writeFileSync(join(dir, 'dist', f), '<!doctype html><title>' + f + '</title>');
  writeFileSync(join(dir, 'dist', 'og.png'), 'png');
  app = createServer((req, res) => handler(req, res));
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  appUrl = 'http://127.0.0.1:' + app.address().port;
  const config = loadConfig({
    PROCORE_CLIENT_ID: 'test-client', PROCORE_CLIENT_SECRET: 'test-secret', PROCORE_LOGIN_URL: procore, PROCORE_API_URL: procore,
    APP_URL: appUrl, SESSION_SECRET: 'x'.repeat(40), DATA_DIR: join(dir, 'data'), ADMIN_EMAILS: ' Test.User@example.com ',
    RESEND_API_KEY: 'test-resend-key', RESEND_API_URL: procore, EMAIL_FROM: 'HoldbackPro <updates@example.com>', SIGNUP_NOTIFY_TO: 'test.sales@example.com'
  });
  db = openDb(config.dataDir);
  handler = createApp({ config, db, distDir: join(dir, 'dist') });
});
let handler;
after(() => { app.close(); fake.close(); db.flush(); rmSync(dir, { recursive: true, force: true }); });

test('API refuses requests before sign-in', async () => {
  const session = (await getJson('/api/session')).body;
  assert.deepEqual({ ...session, procoreWebUrl: undefined }, { procore: true, signInOpen: true, signedIn: false, user: null, role: null, noAccessMessage: '', canEdit: false, isAdmin: false,
                                                              companyId: null, projectId: null, procoreWebUrl: undefined });
  assert.match(session.procoreWebUrl, /^http/);
  assert.equal((await getJson('/api/contracts')).status, 401);
});

test('sign-in works when the browser also sends a stale cookie of the same name', async () => {
  const headers = sid => ({ Cookie: `form6_sid=stale-from-another-app; form6_sid=${sid}` });
  let res = await fetch(appUrl + '/auth/login?returnTo=/setup.html', { redirect: 'manual', headers: { Cookie: 'form6_sid=stale-from-another-app' } });
  const sid = res.headers.getSetCookie()[0].split(';')[0].split('=')[1];
  const state = new URL(res.headers.get('location')).searchParams.get('state');
  res = await fetch(appUrl + '/auth/callback?code=good-code&state=' + state, { redirect: 'manual', headers: headers(sid) });
  assert.equal(res.status, 302, 'the known session is found even when a stale cookie comes first');
  assert.equal(res.headers.get('location'), '/setup.html');
});

test('embedded in Procore: framing allowed, pop-up sign-in hands a one-time code to the frame', async () => {
  // Pages may be framed by Procore only.
  let res = await fetch(appUrl + '/');
  assert.equal(res.headers.get('x-frame-options'), null);
  assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'self' https://*.procore.com");

  // returnTo keeps the Procore company/project query through a normal sign-in.
  const own = {};
  const go = async (method, path, body) => {
    const headers = { Cookie: Object.entries(own).map(([k, v]) => k + '=' + v).join('; ') };
    if (method !== 'GET') { headers.Origin = appUrl; headers['Content-Type'] = 'application/json'; }
    const r = await fetch(appUrl + path, { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) own[k] = v; else delete own[k]; }
    return r;
  };
  res = await go('GET', '/auth/login?returnTo=' + encodeURIComponent('/setup.html?comapyid=9&projectid=100'));
  let state = new URL(res.headers.get('location')).searchParams.get('state');
  res = await go('GET', '/auth/callback?code=good-code&state=' + state);
  assert.equal(res.headers.get('location'), '/setup.html?comapyid=9&projectid=100');
  res = await go('GET', '/auth/login?returnTo=' + encodeURIComponent('//evil.example/x.html'));
  state = new URL(res.headers.get('location')).searchParams.get('state');
  res = await go('GET', '/auth/callback?code=good-code&state=' + state);
  assert.equal(res.headers.get('location'), '/contracts.html', 'returnTo stays on this app');

  // Pop-up: the callback renders a page that posts a one-time code to its opener (this app's origin only).
  for (const k of Object.keys(own)) delete own[k];
  res = await go('GET', '/auth/login?popup=1');
  state = new URL(res.headers.get('location')).searchParams.get('state');
  res = await go('GET', '/auth/callback?code=good-code&state=' + state);
  assert.equal(res.status, 200);
  const html = await res.text();
  const m = html.match(/postMessage\((\{.*?\}), "(.*?)"\)/);
  assert.ok(m, 'callback page posts to its opener');
  assert.equal(m[2], new URL(appUrl).origin);
  const { type, code } = JSON.parse(m[1]);
  assert.equal(type, 'form6-sign-in');

  // The frame (its own cookie jar) trades the code for a session – once.
  const frame = async (body, origin = appUrl) => fetch(appUrl + '/auth/handoff', { method: 'POST', body: JSON.stringify(body),
    headers: { Origin: origin, 'Content-Type': 'application/json' } });
  assert.equal((await frame({ code }, 'https://evil.example')).status, 403, 'other sites cannot redeem a code');
  res = await frame({ code });
  assert.equal(res.status, 200);
  const sid = res.headers.getSetCookie()[0].split(';')[0].split('=')[1];
  const session = await (await fetch(appUrl + '/api/session', { headers: { Cookie: 'form6_sid=' + sid } })).json();
  assert.equal(session.signedIn, true);
  assert.equal((await frame({ code })).status, 400, 'a code works once');
  assert.equal((await frame({ code: 'made-up' })).status, 400);
});

test('session cookie works in a third-party frame on https', async () => {
  const cfg = loadConfig({ PROCORE_CLIENT_ID: 'c', PROCORE_CLIENT_SECRET: 's', APP_URL: 'https://holdback.example', SESSION_SECRET: 'y'.repeat(40),
                          DATA_DIR: join(dir, 'data-https') });
  const h = createApp({ config: cfg, db: openDb(cfg.dataDir), distDir: join(dir, 'dist') });
  const srv = createServer(h);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/auth/login`, { redirect: 'manual' });
    assert.match(res.headers.getSetCookie()[0], /HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=/);
  } finally { srv.close(); }
});

test('any Procore login can sign in (no email-domain rule)', async () => {
  const own = {};
  const go = async path => {
    const r = await fetch(appUrl + path, { redirect: 'manual', headers: { Cookie: Object.entries(own).map(([k, v]) => k + '=' + v).join('; ') } });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) own[k] = v; else delete own[k]; }
    return r;
  };
  let res = await go('/auth/login?popup=1');
  const state = new URL(res.headers.get('location')).searchParams.get('state');
  res = await go('/auth/callback?code=outsider-code&state=' + state);
  assert.equal(res.status, 200, await res.text());
  const session = await (await go('/api/session')).json();
  assert.deepEqual([session.signedIn, session.user && session.user.login], [true, 'test.outsider@other.test']);
  for (const [k, s] of Object.entries(db.data.sessions)) if (s.userId === 503) delete db.data.sessions[k];
  delete db.data.users[503];
});

test('sign-in rejects a callback whose state does not match', async () => {
  await call('GET', '/auth/login?returnTo=/setup.html');
  const res = await call('GET', '/auth/callback?code=good-code&state=forged');
  assert.equal(res.status, 400);
});

test('full flow: sign in, choose project, sync, holdback data, releases', async () => {
  // 1. login redirects to Procore with a state tied to this browser
  let res = await call('GET', '/auth/login?returnTo=/setup.html');
  assert.equal(res.status, 302);
  const authorize = new URL(res.headers.get('location'));
  assert.equal(authorize.pathname, '/oauth/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'test-client');
  assert.equal(authorize.searchParams.get('redirect_uri'), appUrl + '/auth/callback');
  const sidBefore = jar.form6_sid;

  // 2. Procore redirects back; the server exchanges the code and starts a fresh session
  res = await call('GET', '/auth/callback?code=good-code&state=' + authorize.searchParams.get('state'));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/setup.html');
  assert.notEqual(jar.form6_sid, sidBefore);
  assert.equal((await getJson('/api/session')).body.signedIn, true);

  // tokens are not stored in plain text
  db.flush();
  const raw = readFileSync(join(dir, 'data', 'db.json'), 'utf8');
  assert.ok(!raw.includes('refresh-'), 'refresh token must be encrypted at rest');

  // 3. no project yet
  assert.equal((await getJson('/api/contracts')).status, 409);
  assert.deepEqual((await getJson('/api/companies')).body, [{ id: 9, name: 'TEST Builders' }]);
  assert.equal((await getJson('/api/projects?companyId=9')).body[0].name, 'TEST Tower');

  // can't select a project the user can't see
  assert.equal((await call('PUT', '/api/selection', { companyId: 9, projectId: 999 })).status, 403);
  assert.equal((await call('PUT', '/api/selection', { companyId: 9, projectId: 100 })).status, 200);

  // 4. project + overrides
  let project = (await getJson('/api/project')).body;
  assert.equal(project.premises, '1 Test St, Toronto, ON, M1M 1M1');
  await call('PUT', '/api/project', { owner: 'TEST Owner Inc.', lienOffice: 'TEST Land Registry Office', name: 'ignored' });
  project = (await getJson('/api/project')).body;
  assert.equal(project.owner, 'TEST Owner Inc.');
  assert.equal(project.name, 'TEST Tower');

  // 4b. Setup page: every project in the company, each set up ahead of time
  const setupList = (await getJson('/api/company-projects')).body;
  assert.deepEqual(setupList.map(p => [p.id, p.owner, p.active]), [[project.id, 'TEST Owner Inc.', true]]);
  assert.equal((await call('PUT', '/api/company-projects/' + project.id, { lienPremises: 'TEST PIN 01234-1234', name: 'ignored' })).status, 200);
  assert.equal((await call('PUT', '/api/company-projects/procore-project-999', { owner: 'X' })).status, 404);
  project = (await getJson('/api/project')).body;
  assert.deepEqual([project.owner, project.lienPremises, project.name], ['TEST Owner Inc.', 'TEST PIN 01234-1234', 'TEST Tower']);

  // 5. contracts: synced once, then served from cache
  const before = calls.filter(c => c.path.startsWith('/rest/')).length;
  const { body } = await getJson('/api/contracts');
  const [c] = body.contracts;
  assert.equal(c.contractor, 'TEST Concrete Ltd.');
  assert.equal(c.projectId, project.id);
  assert.deepEqual(c.procoreInvoices.map(i => [i.periodEnd, i.totalRetainage, i.retainageReleased]),
    [['2025-02-28', '4000.00', null], ['2025-03-31', '6000.00', null], ['2025-06-30', '1000.00', '5000.00']]);
  assert.equal(calls.filter(x => x.path === '/rest/v1.1/requisitions/14' && x.query.view === 'items').length, 1, 'line items fetched only for the release invoice');
  await getJson('/api/contracts');
  const procoreCalls = calls.filter(x => x.path.startsWith('/rest/')).slice(before);
  assert.equal(procoreCalls.filter(x => x.path.includes('commitment_contracts')).length, 1, 'second load uses the cache');
  assert.ok(procoreCalls.every(x => x.company === '9'), 'Procore-Company-Id header sent');

  // forced sync calls Procore again
  await call('POST', '/api/sync', {});
  assert.equal(calls.filter(x => x.path.includes('commitment_contracts')).length, 2);

  // a cache written by an older version of the sync is refreshed on the next load, not after 12 hours
  db.data.companies['9'].projects['100'].syncVersion = 1;
  await getJson('/api/contracts');
  assert.equal(calls.filter(x => x.path.includes('commitment_contracts')).length, 3, 'old-version cache re-synced');
  await getJson('/api/contracts');
  assert.equal(calls.filter(x => x.path.includes('commitment_contracts')).length, 3, 'then served from cache again');

  // 6. contract overrides
  await call('PUT', '/api/contracts/procore-1', { paymentDate: '2025-06-01', holdbackOverride: 5500, contractor: 'hacked' });
  const c2 = (await getJson('/api/contracts')).body.contracts[0];
  assert.deepEqual([c2.paymentDate, c2.holdbackOverride, c2.contractor], ['2025-06-01', 5500, 'TEST Concrete Ltd.']);
  assert.equal((await call('PUT', '/api/contracts/procore-404', { paymentDate: '2025-06-01' })).status, 404);

  // 7. releases
  assert.equal((await call('PATCH', '/api/releases', { key: 'procore-1|2025-04-01', patch: { processedAt: '2025-04-02T10:00:00Z' } })).status, 200);
  assert.equal((await call('PATCH', '/api/releases', { key: 'procore-999|2025-04-01', patch: { processedAt: '2025-04-02T10:00:00Z' } })).status, 400);
  let releases = (await getJson('/api/releases')).body;
  assert.equal(releases['procore-1|2025-04-01'].processedAt, '2025-04-02T10:00:00.000Z');
  assert.equal(releases['procore-1|2025-04-01'].by, 'TEST User');
  await call('PATCH', '/api/releases', { key: 'procore-1|2025-04-01', patch: { processedAt: null } });
  releases = (await getJson('/api/releases')).body;
  assert.deepEqual(releases, {});

  // 8. no package system: each contract is released on its own. A Published mark keeps the contract and project,
  // and the package routes are gone.
  await call('PATCH', '/api/releases', { key: 'procore-1|2027-04-01', patch: { processedAt: '2027-04-05T10:00:00Z' } });
  const mark = (await getJson('/api/releases')).body['procore-1|2027-04-01'];
  assert.deepEqual([mark.processedAt, mark.by, mark.contractor, mark.projectName], ['2027-04-05T10:00:00.000Z', 'TEST User', 'TEST Concrete Ltd.', 'TEST Tower']);
  await call('PATCH', '/api/releases', { key: 'procore-1|2027-04-01', patch: null });
  for (const [method, path] of [['GET', '/api/packages'], ['POST', '/api/packages'], ['GET', '/api/packages/x'], ['PATCH', '/api/packages/x'], ['DELETE', '/api/packages/x']]) {
    assert.equal((await call(method, path, method === 'GET' ? undefined : {})).status, 404, method + ' ' + path);
  }
  for (const page of ['/dashboard.html', '/package.html']) assert.equal((await call('GET', page)).status, 404, page);

  // 9. settings & profile
  await call('PUT', '/api/settings', { paymentDays: 45 });
  assert.equal((await getJson('/api/settings')).body.paymentDays, 45);
  await call('PUT', '/api/profile', { firstName: 'TEST', password: 'nope' });
  assert.deepEqual((await getJson('/api/profile')).body, { firstName: 'TEST' });

  // 9. pages are served; arbitrary files are not
  assert.equal((await call('GET', '/contracts.html')).status, 200);
  assert.match(await (await call('GET', '/')).text(), /landing/, 'the root is the landing page');
  assert.equal((await call('GET', '/../package.json')).status, 404);

  // 10. sign out revokes and ends the session
  assert.equal((await call('POST', '/auth/logout', {})).status, 200);
  assert.ok(calls.some(x => x.path === '/oauth/revoke'));
  const out = await call('GET', '/auth/signed-out');
  assert.equal(out.status, 302);
  assert.equal(out.headers.get('location'), '/?signedOut=1', 'old sign-out address goes to the landing page');
  assert.equal((await getJson('/api/contracts')).status, 401);
});

test('permissions: new users are view-only; admins (from ADMIN_EMAILS) see everyone, their Procore role, and set permissions', async () => {
  // Each person in their own browser (cookie jar).
  async function browser(code) {
    const cookies = {};
    const go = async (method, path, body) => {
      const headers = { Cookie: Object.entries(cookies).map(([k, v]) => k + '=' + v).join('; ') };
      if (method !== 'GET') { headers.Origin = appUrl; headers['Content-Type'] = 'application/json'; }
      const res = await fetch(appUrl + path, { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
      for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) cookies[k] = v; else delete cookies[k]; }
      return res;
    };
    const state = new URL((await go('GET', '/auth/login')).headers.get('location')).searchParams.get('state');
    await go('GET', `/auth/callback?code=${code}&state=${state}`);
    await go('PUT', '/api/selection', { companyId: 9, projectId: 100 });
    return go;
  }
  const json = async res => ({ status: res.status, body: await res.json() });
  const viewer = await browser('viewer-code');
  const admin = await browser('good-code');

  // the viewer: view-only, can read, can't change releases, contracts or the project, can't see the admin page
  const vs = (await json(await viewer('GET', '/api/session'))).body;
  assert.deepEqual([vs.role, vs.canEdit, vs.isAdmin], ['viewer', false, false]);
  assert.equal((await viewer('GET', '/api/contracts')).status, 200);
  assert.equal((await viewer('PATCH', '/api/releases', { key: 'procore-1|2027-04-01', patch: { processedAt: '2027-04-02T10:00:00Z' } })).status, 403);
  assert.equal((await viewer('PUT', '/api/contracts/procore-1', { paymentDate: '2027-06-01' })).status, 403);
  assert.equal((await viewer('PUT', '/api/project', { owner: 'X' })).status, 403);
  assert.equal((await viewer('GET', '/api/company-projects')).status, 200);
  assert.equal((await viewer('PUT', '/api/company-projects/procore-project-100', { owner: 'X' })).status, 403);
  assert.equal((await viewer('GET', '/api/admin/users')).status, 403);
  assert.equal((await viewer('PUT', '/api/settings', { paymentDays: 30 })).status, 200, 'personal settings stay open');

  // the admin: sees both users with their Procore company permission templates
  const as = (await json(await admin('GET', '/api/session'))).body;
  assert.deepEqual([as.role, as.canEdit, as.isAdmin], ['admin', true, true]);
  let users = (await json(await admin('GET', '/api/admin/users'))).body;
  assert.equal(users.companyName, 'TEST Builders');
  const row = login => users.users.find(u => u.login === login);
  assert.deepEqual([row('test.user@example.com').role, row('test.user@example.com').fixedAdmin], ['admin', true]);
  assert.deepEqual([row('test.viewer@example.com').role, row('test.viewer@example.com').procoreTemplate], ['viewer', 'Accounting']);
  assert.ok(!JSON.stringify(users).includes('tokens'), 'no tokens in the user list');

  // Activity: sign-ins are counted (the first and the last are kept).
  const vid = row('test.viewer@example.com').id;
  assert.ok(row('test.viewer@example.com').signIns >= 1 && row('test.viewer@example.com').lastSignInAt && row('test.viewer@example.com').firstSignInAt);

  // A permission set for one person by an earlier version is ignored; there is no way to set one any more.
  db.data.users[vid].role = 'admin';
  assert.equal((await json(await viewer('GET', '/api/session'))).body.role, 'viewer');
  delete db.data.users[vid].role;
  assert.equal((await admin('PUT', '/api/admin/users/' + vid, { role: 'editor' })).status, 404);

  // The template rules make the viewer (Accounting) an editor: they can now mark Form 6s published,
  // and the activity log shows what they did.
  await admin('PUT', '/api/admin/access', { templates: { Accounting: 'editor' }, others: 'viewer' });
  const pub = await viewer('PATCH', '/api/releases', { key: 'procore-1|2027-04-01', patch: { processedAt: '2027-04-02T10:00:00Z' } });
  assert.equal(pub.status, 200);
  users = (await json(await admin('GET', '/api/admin/users'))).body;
  assert.equal(row('test.viewer@example.com').published, 1);
  assert.deepEqual([row('test.viewer@example.com').lastAction.what, row('test.viewer@example.com').lastAction.dueISO, row('test.viewer@example.com').lastAction.projectName],
                   ['Form 6 published – TEST Concrete Ltd.', '2027-04-01', 'TEST Tower']);
  assert.equal((await viewer('PATCH', '/api/releases', { key: 'procore-1|2027-04-01', patch: null })).status, 200);
  assert.equal((await viewer('GET', '/api/admin/users')).status, 403, 'editors are not admins');
  // …or an admin.
  await admin('PUT', '/api/admin/access', { templates: { Accounting: 'admin' }, others: 'viewer' });
  assert.equal((await viewer('GET', '/api/admin/users')).status, 200);
  delete db.data.companies[9].templateAccess;

  // ---------- access by Procore company permission template ----------
  // With no rules yet, everyone is view only.
  users = (await json(await admin('GET', '/api/admin/users'))).body;
  assert.deepEqual([row('test.viewer@example.com').role, row('test.viewer@example.com').roleSource], ['viewer', 'default']);

  // The admin's Procore access read everyone's company permission templates (the company directory + the template list).
  assert.ok(calls.some(c => c.path === '/rest/v1.0/companies/9/permission_templates'), 'templates were listed');
  const adminToken = calls.filter(c => c.path === '/rest/v1.3/companies/9/users').at(-1).auth;
  assert.equal(tokenPerson[adminToken.slice(7)].login, 'test.user@example.com', 'synced with the admin\'s own token');
  users = (await json(await admin('GET', '/api/admin/users'))).body;
  assert.equal(users.access, null);
  assert.deepEqual(users.procoreTemplates, [{ name: 'Accounting', people: 1 }, { name: 'Company Admin', people: 1 }, { name: 'Field Staff', people: 1 }, { name: 'Unused', people: 0 }],
                   'every company template, with how many people have each');
  assert.match(users.sync.syncedBy, /TEST User/);
  assert.equal(users.sync.people, 3);
  assert.equal(row('test.viewer@example.com').procoreTemplate, 'Accounting');

  // Rules: Accounting → no access, everyone else → view only.
  let r = await json(await admin('PUT', '/api/admin/access', { templates: { Accounting: 'none', 'Company Admin': 'editor' }, others: 'viewer' }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.templates, { Accounting: 'none', 'Company Admin': 'editor' });
  const vs2 = (await json(await viewer('GET', '/api/session'))).body;
  assert.equal(vs2.role, 'none');
  assert.match(vs2.noAccessMessage, /don't have access to HoldbackPro in TEST Builders/);
  assert.equal((await viewer('GET', '/api/contracts')).status, 403, 'no access: data is refused');
  assert.equal((await viewer('GET', '/api/companies')).status, 200, 'but they can still choose a company');
  users = (await json(await admin('GET', '/api/admin/users'))).body;
  assert.deepEqual([row('test.viewer@example.com').role, row('test.viewer@example.com').roleSource], ['none', 'procore']);
  assert.deepEqual([row('test.user@example.com').role, row('test.user@example.com').roleSource], ['admin', 'config'], 'ADMIN_EMAILS always wins');

  // Changes apply straight away.
  await admin('PUT', '/api/admin/access', { templates: { Accounting: 'editor' }, others: 'none' });
  assert.equal((await json(await viewer('GET', '/api/session'))).body.role, 'editor');
  assert.equal((await viewer('GET', '/api/contracts')).status, 200);

  // Sync again on request.
  const before = calls.length;
  await admin('GET', '/api/admin/users?sync=1');
  assert.ok(calls.slice(before).some(c => c.path === '/rest/v1.3/companies/9/users'));

  // Bad input is refused; non-admins can't change the rules.
  assert.equal((await admin('PUT', '/api/admin/access', { templates: { Accounting: 'owner' }, others: 'viewer' })).status, 400);
  assert.equal((await admin('PUT', '/api/admin/access', { templates: {} })).status, 400);
  assert.equal((await viewer('PUT', '/api/admin/access', { templates: {}, others: 'admin' })).status, 403);
  // Clean up for later tests.
  delete db.data.companies[9].templateAccess;
});

test('access rules can never leave the app without an admin', async () => {
  // Someone with no ADMIN_EMAILS entry who is an admin only through their Procore company permission template.
  const savedAccess = db.data.companies[9].templateAccess ?? null;
  const savedSync = JSON.parse(JSON.stringify(db.data.companies[9].templateSync));
  try {
    db.data.users[601] = { id: 601, login: 'a.admin@example.com', tokens: db.data.users[501].tokens, companyId: 9, projectId: 100, profile: {}, settings: {} };
    db.data.sessions['s601'] = { createdAt: Date.now(), seenAt: Date.now(), userId: 601 };
    db.data.companies[9].templateSync.users[601] = 'Executive';
    db.data.companies[9].templateAccess = { templates: { Executive: 'admin' }, others: 'viewer' };
    const fixed = db.data.users[501].login; db.data.users[501].login = 'not.configured@example.com';
    try {
      const put = (path, body) => fetch(appUrl + path, { method: 'PUT', body: JSON.stringify(body),
        headers: { Cookie: 'form6_sid=s601', Origin: appUrl, 'Content-Type': 'application/json' } });
      assert.equal((await put('/api/admin/access', { templates: { Executive: 'editor' }, others: 'viewer' })).status, 400);
      assert.equal((await put('/api/admin/access', { templates: { Executive: 'admin' }, others: 'none' })).status, 200);
    } finally { db.data.users[501].login = fixed; }
  } finally {
    delete db.data.users[601]; delete db.data.sessions['s601'];
    db.data.companies[9].templateSync = savedSync;
    if (savedAccess) db.data.companies[9].templateAccess = savedAccess; else delete db.data.companies[9].templateAccess;
  }
});

test('state-changing requests from another origin are refused', async () => {
  const res = await fetch(appUrl + '/api/settings', { method: 'PUT', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 403);
});

test('sign up for updates: public, validated, one entry per email, listed for server admins only', async () => {
  const post = (body, origin = appUrl) => fetch(appUrl + '/api/updates', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // No sign-in needed; invalid input and other origins are refused.
  assert.equal((await post({ name: 'TEST Lead', company: 'TEST Builders', email: 'TEST.Lead@Example.com', phone: '+1 (416) 555-0100 ext. 12', projects: '6–20', message: 'TEST We run\nten jobs a year.' })).status, 200);
  assert.equal((await post({ name: 'TEST Lead', email: 'not-an-email' })).status, 400);
  assert.equal((await post({ name: '', email: 'test.lead@example.com' })).status, 400);
  assert.equal((await post({ name: 'TEST Lead', email: 'test.lead@example.com', phone: 'call me' })).status, 400, 'phone is optional but checked');
  assert.equal((await post({ name: 'TEST Lead', email: 'test.lead@example.com' }, 'https://evil.example')).status, 403);
  // The hidden field: same answer, nothing kept.
  assert.equal((await post({ name: 'TEST Bot', email: 'test.bot@example.com', website: 'http://spam.example' })).status, 200);
  assert.equal(db.data.signups['test.bot@example.com'], undefined);

  // Signing up again updates the same entry (email in lower case) and keeps the first date.
  const first = db.data.signups['test.lead@example.com'];
  assert.deepEqual([first.name, first.company, first.email, first.phone, first.projects, first.message],
    ['TEST Lead', 'TEST Builders', 'test.lead@example.com', '+1 (416) 555-0100 ext. 12', '6–20', 'TEST We run\nten jobs a year.']);
  // Number of Projects must be one of the form's choices; anything else is dropped.
  assert.equal((await post({ name: 'TEST Lead 2', email: 'test.lead@example.com', projects: '<b>9000</b>' })).status, 200);
  const again = db.data.signups['test.lead@example.com'];
  assert.deepEqual([again.name, again.company, again.phone, again.projects, again.message, again.createdAt], ['TEST Lead 2', '', '', '', '', first.createdAt]);

  // Each new sign-up is emailed to SIGNUP_NOTIFY_TO (sent in the background); repeats and the hidden field aren't.
  for (let i = 0; i < 50 && !emails.length; i++) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 50));
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ['test.sales@example.com']);
  assert.equal(emails[0].from, 'HoldbackPro <updates@example.com>');
  assert.match(emails[0].subject, /TEST Lead – TEST Builders/);
  assert.match(emails[0].text, /Email: test.lead@example.com/);
  assert.ok(emails[0].text.includes('Phone: +1 (416) 555-0100 ext. 12'));
  assert.match(emails[0].text, /Projects: 6–20/);
  assert.match(emails[0].text, /Tell us more:\nTEST We run\nten jobs a year\./);

  // Listed for server admins (ADMIN_EMAILS) only.
  assert.equal((await fetch(appUrl + '/api/admin/signups')).status, 401, 'signed out');
  async function browser(code) {
    const cookies = {};
    const go = async (method, path) => {
      const res = await fetch(appUrl + path, { method, redirect: 'manual', headers: { Cookie: Object.entries(cookies).map(([k, v]) => k + '=' + v).join('; ') } });
      for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) cookies[k] = v; else delete cookies[k]; }
      return res;
    };
    const state = new URL((await go('GET', '/auth/login')).headers.get('location')).searchParams.get('state');
    await go('GET', `/auth/callback?code=${code}&state=${state}`);
    return go;
  }
  assert.equal((await (await browser('viewer-code'))('GET', '/api/admin/signups')).status, 403, 'not a server admin');
  const admin = await browser('good-code');
  const res = await admin('GET', '/api/admin/signups');
  assert.equal(res.status, 200);
  await admin('GET', '/api/admin/users');   // waits for the permission sync an admin's sign-in starts in the background
  assert.deepEqual((await res.json()).map(s => s.email), ['test.lead@example.com']);
});

test('package records from earlier versions are dropped on load; Published marks stay', () => {
  const d = mkdtempSync(join(tmpdir(), 'form6-db-'));
  try {
    writeFileSync(join(d, 'db.json'), JSON.stringify({ companies: { 9: {
      releases: { 'procore-1|2027-04-01': { processedAt: '2027-04-02T10:00:00.000Z', by: 'TEST User' } },
      packages: { pk1: { id: 'pk1', month: '2027-04', contractIds: ['procore-1'] } } } } }));
    const db = openDb(d);
    assert.equal(db.data.companies[9].packages, undefined);
    assert.equal(db.company(9).packages, undefined);
    assert.ok(db.company(9).releases['procore-1|2027-04-01'].processedAt);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('SIGN_IN=off publishes only the landing page and the sign-up form', async () => {
  const srv = createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cfg = loadConfig({ PROCORE_CLIENT_ID: 'c', PROCORE_CLIENT_SECRET: 's', APP_URL: base, SESSION_SECRET: 'z'.repeat(40),
                          DATA_DIR: join(dir, 'data-closed'), SIGN_IN: 'off' });
  const closedDb = openDb(cfg.dataDir);
  srv.on('request', createApp({ config: cfg, db: closedDb, distDir: join(dir, 'dist') }));
  try {
    const get = path => fetch(base + path, { redirect: 'manual' });
    assert.equal((await get('/')).status, 200);
    assert.equal((await (await get('/api/session')).json()).signInOpen, false);
    for (const path of ['/annual-holdback-release.html', '/procore-integration.html', '/pricing.html',
                        '/holdback-release-calculator.html', '/form-6-notice-of-annual-release.html', '/holdback-calculation.html',
                        '/holdback-release-for-owners.html', '/holdback-release-for-contractors.html', '/holdback-release-for-subcontractors.html',
                        '/ontario-holdbacks-explained.html', '/ccdc-contracts-annual-holdback-release.html', '/holdback-release-january-2027.html',
                        '/why-holdback-release-is-tedious.html',
                        '/about.html', '/security.html', '/privacy.html', '/terms.html']) {
      assert.equal((await get(path)).status, 200, path);
      assert.ok((await (await get('/robots.txt')).text()).includes('Allow: ' + path), path);
      assert.ok((await (await get('/sitemap.xml')).text()).includes(path + '</loc><lastmod>'), path);
    }
    assert.equal((await get('/holdback-release-calculator.html?contract=2026-03-01')).status, 200);
    const og = await get('/og.png');
    assert.equal(og.status, 200);
    assert.equal(og.headers.get('content-type'), 'image/png');
    assert.ok((await (await get('/robots.txt')).text()).includes('Allow: /og.png'));
    assert.match(await (await get('/robots.txt')).text(), /Sitemap: .*\/sitemap\.xml/);
    for (const path of ['/auth/login', '/contracts.html', '/setup.html']) {
      const res = await get(path);
      assert.equal(res.status, 302, path);
      assert.equal(res.headers.get('location'), '/', path);
    }
    assert.equal((await get('/api/companies')).status, 404);
    const signup = await fetch(base + '/api/updates', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'TEST Early', email: 'test.early@example.com' }) });
    assert.equal(signup.status, 200);
    assert.ok(closedDb.data.signups['test.early@example.com']);
    assert.equal(loadConfig({}).signInOpen, true, 'sign-in is open unless SIGN_IN=off');
  } finally { srv.close(); closedDb.flush(); }
});

test('opened at another address (e.g. the Render URL next to a custom domain), pages go to APP_URL', async () => {
  const cfg = loadConfig({ APP_URL: 'https://holdbackpro.example', DATA_DIR: join(dir, 'data-host'), SIGN_IN: 'off' });
  const srv = createServer(createApp({ config: cfg, db: openDb(cfg.dataDir), distDir: join(dir, 'dist') }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { request } = await import('node:http');
  const get = (host, path) => new Promise((resolve, reject) => request({ host: '127.0.0.1', port: srv.address().port, path, headers: { Host: host } },
    res => { res.resume(); resolve(res); }).on('error', reject).end());
  try {
    const other = await get('holdbackpro-test.onrender.com', '/?ref=test');
    assert.equal(other.statusCode, 301);
    assert.equal(other.headers.location, 'https://holdbackpro.example/?ref=test');
    assert.equal((await get('holdbackpro.example', '/')).statusCode, 200, 'APP_URL itself is served');
    assert.equal((await get('localhost:3000', '/')).statusCode, 200, 'local addresses are left alone');
  } finally { srv.close(); }
});

test('operator console: its own host, email-link sign-in for OPERATOR_EMAILS only, sign-ups and clients', async () => {
  writeFileSync(join(dir, 'dist', 'operator.html'), '<!doctype html><title>HoldbackPro Admin</title>');
  assert.throws(() => loadConfig({ APP_URL: 'https://holdback.example', OPERATOR_URL: 'https://holdback.example' }), /OPERATOR_URL/);
  const cfg = loadConfig({ APP_URL: 'https://holdback.example', OPERATOR_URL: 'https://admin.holdback.example/', OPERATOR_EMAILS: ' Test.Operator@example.com ',
    DATA_DIR: join(dir, 'data-operator'), SIGN_IN: 'off',
    RESEND_API_KEY: 'test-resend-key', RESEND_API_URL: 'http://127.0.0.1:' + fake.address().port, EMAIL_FROM: 'HoldbackPro <updates@example.com>' });
  const opDb = openDb(cfg.dataDir);
  opDb.data.signups['test.lead@example.com'] = { name: 'TEST Lead', company: 'TEST Builders', email: 'test.lead@example.com', projects: '6–20', createdAt: new Date().toISOString() };
  opDb.data.companies['9'] = { name: 'TEST Builders Inc.', releases: { 'a|2027-01-15': { processedAt: Date.now() } } };
  const srv = createServer(createApp({ config: cfg, db: opDb, distDir: join(dir, 'dist') }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { request } = await import('node:http');
  const OP = 'admin.holdback.example', ORIGIN = 'https://admin.holdback.example';
  const call = (method, path, { host = OP, origin = ORIGIN, cookie, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port: srv.address().port, method, path,
      headers: { Host: host, ...(method !== 'GET' && { Origin: origin }), ...(cookie && { Cookie: cookie }), ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }) } },
      res => { let t = ''; res.on('data', c => t += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: t, json: () => JSON.parse(t) })); });
    req.on('error', reject); req.end(data);
  });
  const linkEmails = () => emails.filter(e => /HoldbackPro Admin/.test(e.subject));
  try {
    // The page, on its own host only, never indexed. Works while public sign-in is off.
    const page = await call('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.text, /HoldbackPro Admin/);
    assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');
    assert.match((await call('GET', '/robots.txt')).text, /Disallow: \//);
    assert.notEqual((await call('GET', '/operator.html', { host: 'holdback.example' })).status, 200, 'not on the app host');
    assert.equal((await call('GET', '/api/op/session', { host: 'holdback.example' })).status, 404, 'no operator API on the app host');
    assert.equal((await call('GET', '/sitemap.xml')).status, 404, 'nothing else on the operator host');
    assert.equal((await call('GET', '/api/op/overview')).status, 401);
    assert.equal((await call('GET', '/api/op/signups')).status, 401);

    // Sign-in link: same answer for anyone; only an operator gets an email.
    assert.equal((await call('POST', '/api/op/login', { body: { email: 'test.operator@example.com' }, origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('POST', '/api/op/login', { body: { email: 'test.stranger@example.com' } })).status, 200);
    assert.equal((await call('POST', '/api/op/login', { body: { email: 'TEST.Operator@example.com' } })).status, 200);
    for (let i = 0; i < 50 && !linkEmails().length; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(linkEmails().length, 1);
    assert.deepEqual(linkEmails()[0].to, ['test.operator@example.com']);
    const link = new URL(linkEmails()[0].text.match(/https:\S+/)[0]);
    assert.equal(link.origin, ORIGIN);
    assert.equal(link.pathname, '/auth/link');
    // Opening the link only shows the page; the page posts the token, which works once.
    assert.equal((await call('GET', link.pathname + link.search)).status, 200);
    assert.equal((await call('POST', '/api/op/link', { body: { token: 'wrong' } })).status, 400);
    const signedIn = await call('POST', '/api/op/link', { body: { token: link.searchParams.get('t') } });
    assert.equal(signedIn.status, 200);
    const setCookie = signedIn.headers['set-cookie'][0];
    assert.match(setCookie, /^op_sid=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    assert.equal((await call('POST', '/api/op/link', { body: { token: link.searchParams.get('t') } })).status, 400, 'used once');
    const cookie = setCookie.split(';')[0];
    assert.deepEqual((await call('GET', '/api/op/session', { cookie })).json(), { signedIn: true, email: 'test.operator@example.com' });
    assert.ok(!JSON.stringify(opDb.data.operator).includes(cookie.split('=')[1]), 'only hashes are stored');
    assert.equal((await call('GET', '/api/op/overview', { host: 'holdback.example', cookie })).status, 404, 'the cookie means nothing on the app host');

    // Overview.
    const ov = (await call('GET', '/api/op/overview', { cookie })).json();
    assert.equal(ov.signups.total, 1);
    assert.equal(ov.signups.last7, 1);
    assert.equal(ov.signups.weeks.length, 12);
    assert.equal(ov.signups.weeks.at(-1).count, 1);
    assert.equal(ov.signups.byProjects['6–20'], 1);
    assert.equal(ov.signups.byStatus.New, 1);
    assert.deepEqual([ov.app.companies, ov.app.form6Published], [1, 1]);

    // Sign-ups: status and notes, then delete.
    assert.equal((await call('GET', '/api/op/signups', { cookie })).json()[0].status, 'New');
    assert.equal((await call('PUT', '/api/op/signups', { cookie, body: { email: 'test.lead@example.com', status: 'Maybe' } })).status, 400);
    assert.equal((await call('PUT', '/api/op/signups', { cookie, body: { email: 'test.lead@example.com', status: 'Contacted', notes: 'TEST Called.' }, origin: 'https://holdback.example' })).status, 403);
    assert.equal((await call('PUT', '/api/op/signups', { cookie, body: { email: 'test.lead@example.com', status: 'Contacted', notes: 'TEST Called.' } })).status, 200);
    const lead = opDb.data.signups['test.lead@example.com'];
    assert.deepEqual([lead.status, lead.notes, lead.reviewedBy], ['Contacted', 'TEST Called.', 'test.operator@example.com']);
    const del = await call('DELETE', '/api/op/signups', { cookie, body: { email: 'test.lead@example.com' } });
    assert.equal(del.status, 200, del.text);
    assert.equal(opDb.data.signups['test.lead@example.com'], undefined);

    // Clients.
    assert.equal((await call('PUT', '/api/op/clients', { cookie, body: { id: 'abc', name: 'TEST', status: 'trial' } })).status, 400);
    assert.equal((await call('PUT', '/api/op/clients', { cookie, body: { id: '9', name: 'TEST Builders Inc.', status: 'paused' } })).status, 400);
    assert.equal((await call('PUT', '/api/op/clients', { cookie, body: { id: '9', name: 'TEST Builders Inc.', status: 'trial', adminEmails: 'not-an-email' } })).status, 400);
    assert.equal((await call('PUT', '/api/op/clients', { cookie, body: { id: '9', name: 'TEST Builders Inc.', status: 'trial', adminEmails: 'TEST.Admin@example.com, test.admin@example.com' } })).status, 200);
    const cl = (await call('GET', '/api/op/clients', { cookie })).json();
    assert.deepEqual(cl.clients.map(c => [c.id, c.status, c.adminEmails]), [['9', 'trial', ['test.admin@example.com']]]);
    assert.deepEqual(cl.companies.map(c => [c.id, c.name, c.form6Published]), [['9', 'TEST Builders Inc.', 1]]);

    // Campaign links: starter links, then add (public pages and UTM-safe tags only) and delete.
    assert.equal((await call('GET', '/api/op/campaign-links')).status, 401);
    let camp = (await call('GET', '/api/op/campaign-links', { cookie })).json();
    assert.equal(camp.siteUrl, 'https://holdback.example');
    assert.ok(camp.pages.includes('/holdback-release-calculator.html') && !camp.pages.includes('/contracts.html'));
    const starters = camp.links.length;
    assert.ok(starters >= 5 && camp.links.every(l => l.source && l.medium && l.campaign));
    const add = body => call('POST', '/api/op/campaign-links', { cookie, body: { name: 'TEST Post', page: '/', source: 'linkedin', medium: 'social', campaign: 'jan-2027', ...body } });
    assert.equal((await add({ page: '/contracts.html' })).status, 400, 'public pages only');
    assert.equal((await add({ source: 'linked in' })).status, 400);
    assert.equal((await add({ campaign: '' })).status, 400);
    const saved = await add({ source: 'LinkedIn', content: 'video-1' });
    assert.equal(saved.status, 200, saved.text);
    camp = (await call('GET', '/api/op/campaign-links', { cookie })).json();
    assert.equal(camp.links.length, starters + 1);
    assert.deepEqual(Object.values((({ name, page, source, medium, campaign, content, createdBy }) => ({ name, page, source, medium, campaign, content, createdBy }))(camp.links[0])),
      ['TEST Post', '/', 'linkedin', 'social', 'jan-2027', 'video-1', 'test.operator@example.com'], 'newest first, tags in lower case');
    assert.equal((await call('DELETE', '/api/op/campaign-links', { cookie, body: { id: camp.links[0].id } })).status, 200);
    assert.equal((await call('GET', '/api/op/campaign-links', { cookie })).json().links.length, starters);

    // Signing out ends the session.
    assert.equal((await call('POST', '/api/op/logout', { cookie })).status, 200);
    assert.equal((await call('GET', '/api/op/overview', { cookie })).status, 401);
  } finally { srv.close(); opDb.flush(); }
});

test('dev address: sign-in always open there (even with SIGN_IN=off), for DEV_EMAILS only, never indexed', async () => {
  const procore = 'http://127.0.0.1:' + fake.address().port;
  assert.throws(() => loadConfig({ APP_URL: 'https://holdback.example', DEV_URL: 'https://holdback.example', DEV_EMAILS: 'a@example.com' }), /DEV_URL/);
  assert.throws(() => loadConfig({ APP_URL: 'https://holdback.example', DEV_URL: 'https://dev.holdback.example' }), /DEV_EMAILS/);
  const cfg = loadConfig({ PROCORE_CLIENT_ID: 'test-client', PROCORE_CLIENT_SECRET: 'test-secret', PROCORE_LOGIN_URL: procore, PROCORE_API_URL: procore,
    APP_URL: 'https://holdback.example', SESSION_SECRET: 'd'.repeat(40), DATA_DIR: join(dir, 'data-dev'), SIGN_IN: 'off',
    DEV_URL: 'https://dev.holdback.example', DEV_EMAILS: 'Test.User@example.com' });
  const devDb = openDb(cfg.dataDir);
  const srv = createServer(createApp({ config: cfg, db: devDb, distDir: join(dir, 'dist') }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { request } = await import('node:http');
  const DEV = 'dev.holdback.example', MAIN = 'holdback.example';
  const call = (host, path, cookies = {}) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: srv.address().port, path, headers: { Host: host, Cookie: Object.entries(cookies).map(([k, v]) => k + '=' + v).join('; ') } }, res => {
      let t = ''; res.on('data', c => t += c);
      res.on('end', () => {
        for (const c of res.headers['set-cookie'] || []) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) cookies[k] = v; else delete cookies[k]; }
        resolve({ status: res.statusCode, headers: res.headers, text: t });
      });
    }).on('error', reject).end();
  });
  async function signIn(host, code) {
    const cookies = {};
    const start = await call(host, '/auth/login', cookies);
    if (start.status !== 302 || !start.headers.location.startsWith(procore)) return { start, cookies };
    const auth = new URL(start.headers.location);
    const done = await call(host, `/auth/callback?code=${code}&state=${auth.searchParams.get('state')}`, cookies);
    return { start, auth, done, cookies };
  }
  try {
    // The public address: sign-in closed.
    assert.equal((await call(MAIN, '/auth/login')).status, 302);
    assert.equal((await call(MAIN, '/auth/login')).headers.location, '/');
    assert.equal((await call(MAIN, '/contracts.html')).headers.location, '/');

    // The dev address: never indexed, sign-in open, Procore sends people back to the dev address.
    const home = await call(DEV, '/');
    assert.equal(home.status, 200);
    assert.equal(home.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal((await call(DEV, '/robots.txt')).text, 'User-agent: *\nDisallow: /\n');
    assert.equal(JSON.parse((await call(DEV, '/api/session')).text).signInOpen, true);
    const me = await signIn(DEV, 'good-code');
    assert.equal(me.auth.searchParams.get('redirect_uri'), 'https://dev.holdback.example/auth/callback');
    assert.equal(me.done.status, 302, me.done.text);
    const session = JSON.parse((await call(DEV, '/api/session', me.cookies)).text);
    assert.deepEqual([session.signedIn, session.user && session.user.login], [true, 'test.user@example.com']);
    assert.equal((await call(DEV, '/contracts.html', me.cookies)).status, 200);
    // That session only works on the dev address.
    assert.equal(JSON.parse((await call(MAIN, '/api/session', me.cookies)).text).signedIn, false);
    assert.equal((await call(MAIN, '/contracts.html', me.cookies)).headers.location, '/');

    // Someone else, not in DEV_EMAILS: refused, nothing kept.
    const other = await signIn(DEV, 'viewer-code');
    assert.equal(other.done.status, 403);
    assert.match(other.done.text, /HoldbackPro team only/);
    assert.equal(JSON.parse((await call(DEV, '/api/session', other.cookies)).text).signedIn, false);
  } finally { srv.close(); devDb.flush(); }
});

test('without Procore keys, local mode (no sign-in, sample data) runs only on localhost', async () => {
  assert.equal(loadConfig({}).signInOpen, true);
  assert.equal(loadConfig({ APP_URL: 'http://dev.localhost:3000' }).signInOpen, true);
  assert.equal(loadConfig({ APP_URL: 'https://holdback.example' }).signInOpen, false);
  assert.equal(loadConfig({ RENDER: 'true' }).signInOpen, false, 'on Render even if APP_URL is left at its default');
  assert.equal(loadConfig({ APP_URL: 'https://holdback.example', PROCORE_CLIENT_ID: 'a', PROCORE_CLIENT_SECRET: 'b', SESSION_SECRET: 'e'.repeat(40) }).signInOpen, true);
  const cfg = loadConfig({ APP_URL: 'https://holdback.example', DATA_DIR: join(dir, 'data-nokeys') });
  const srv = createServer(createApp({ config: cfg, db: openDb(cfg.dataDir), distDir: join(dir, 'dist') }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const app = await fetch(base + '/contracts.html', { redirect: 'manual' });
    assert.deepEqual([app.status, app.headers.get('location')], [302, '/']);
    assert.equal((await (await fetch(base + '/api/session')).json()).signInOpen, false);
    assert.equal((await fetch(base + '/')).status, 200);
  } finally { srv.close(); }
});

test('IndexNow: key file served; new or changed public pages submitted once, only from the public https address', async () => {
  const { INDEXNOW_KEY, submitChangedPages } = await import('../server/indexnow.js');
  const res = await fetch(appUrl + `/${INDEXNOW_KEY}.txt`);
  assert.equal(await res.text(), INDEXNOW_KEY);
  assert.match(await (await fetch(appUrl + '/robots.txt')).text(), new RegExp(`Allow: /${INDEXNOW_KEY}\.txt`));

  const sent = [];
  const fetchImpl = async (u, opts) => { sent.push([u, JSON.parse(opts.body)]); return { status: 202 }; };
  const testDb = { data: {}, save() {} };
  const cfg = { appUrl: 'https://holdback.example', indexNowUrl: 'https://indexnow.test/indexnow', noindex: false };
  const pages = [{ path: '/', updated: '2026-12-01' }, { path: '/a.html', updated: '2026-12-01' }];
  assert.equal((await submitChangedPages({ config: cfg, db: testDb, pages, fetchImpl })).submitted, 2);
  assert.deepEqual(sent[0], ['https://indexnow.test/indexnow', { host: 'holdback.example', key: INDEXNOW_KEY,
    keyLocation: `https://holdback.example/${INDEXNOW_KEY}.txt`, urlList: ['https://holdback.example/', 'https://holdback.example/a.html'] }]);
  assert.equal((await submitChangedPages({ config: cfg, db: testDb, pages, fetchImpl })).submitted, 0, 'nothing changed');
  pages[1].updated = '2026-12-05';
  assert.equal((await submitChangedPages({ config: cfg, db: testDb, pages, fetchImpl })).submitted, 1);
  assert.deepEqual(sent[1][1].urlList, ['https://holdback.example/a.html']);
  // Not from local or dev addresses; a refusal keeps the pages to try again next time.
  assert.equal((await submitChangedPages({ config: { ...cfg, appUrl: 'http://localhost:3000' }, db: { data: {}, save() {} }, pages, fetchImpl })).skipped, true);
  assert.equal((await submitChangedPages({ config: { ...cfg, noindex: true }, db: { data: {}, save() {} }, pages, fetchImpl })).skipped, true);
  const failing = { data: {}, save() {} };
  await assert.rejects(submitChangedPages({ config: cfg, db: failing, pages, fetchImpl: async () => ({ status: 403 }) }), /403/);
  assert.deepEqual(failing.data.indexNow, {});
  assert.equal(sent.length, 2);
});
