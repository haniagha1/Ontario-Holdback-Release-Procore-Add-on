// Runs the app against a fake Procore with TEST data – for trying the sign-in and sync flow without Procore credentials.
//   npm run dev:fake      then open http://localhost:3000/setup.html
// Sign-in is approved automatically. Nothing here talks to the real Procore.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_PORT = Number(process.env.FAKE_PORT) || 4010, APP_PORT = Number(process.env.PORT) || 3000;

// ---------- TEST data, dated around today so anniversaries show up ----------
const iso = d => d.toISOString().slice(0, 10);
const today = new Date();
const yearsAgo = (y, days = 0) => iso(new Date(today.getFullYear() - y, today.getMonth(), today.getDate() + days));
const monthEnd = (y, m) => iso(new Date(Date.UTC(y, m + 1, 0)));
const commitments = [
  { id: 1, number: 'TEST-SC-001', title: 'Concrete', contract_date: yearsAgo(2, -10), vendor: { id: '1', name: 'TEST Sample Concrete Ltd.' }, retainage: 0.1, monthly: 42000, releaseAt: 13, value: 1150000 },
  { id: 2, number: 'TEST-SC-002', title: 'Mechanical', contract_date: yearsAgo(1, 8), vendor: { id: '2', name: 'TEST Example Mechanical Inc.' }, retainage: 0.1, monthly: 31000, value: 720000 },
  { id: 3, number: 'TEST-PO-003', title: 'Glazing', contract_date: yearsAgo(1, 60), vendor: { id: '3', name: 'TEST Placeholder Glazing Ltd.' }, retainage: 0.1, monthly: 18500, value: 395000 },
  { id: 4, number: 'TEST-SC-004', title: 'Electrical', contract_date: yearsAgo(1, -3), vendor: { id: '4', name: 'TEST Demo Electrical Co.' }, retainage: 0, monthly: 0, value: 240000 }   // no retainage set up
];
const requisitions = [];
const releasedById = {};   // invoice id -> retainage released on it (served as line items)
for (const c of commitments) {
  if (!c.monthly) continue;   // contract 4: no invoices yet
  const start = new Date(c.contract_date);
  let held = 0, n = 0;
  for (let d = new Date(start.getFullYear(), start.getMonth() + 1, 1); d < today; d.setMonth(d.getMonth() + 1)) {
    n++;
    let type = 'progress';
    if (n === c.releaseAt) { releasedById[c.id * 1000 + n] = held; held = 0; type = 'progress_and_retainage_release'; }   // first annual release
    held += c.monthly * c.retainage;
    const end = monthEnd(d.getFullYear(), d.getMonth());
    requisitions.push({ id: c.id * 1000 + n, number: n, invoice_number: `${c.number}-${n}`, commitment_id: c.id,
      status: n % 7 === 0 ? 'approved_as_noted' : 'approved', requisition_end: end, billing_date: end, invoice_type: type,
      summary: { total_retainage: held.toFixed(2) } });
  }
  requisitions[requisitions.length - 1].status = 'under_review';   // the latest invoice isn't approved yet
}

const fake = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = v => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (url.pathname === '/oauth/authorize') {
    const back = new URL(url.searchParams.get('redirect_uri'));
    back.searchParams.set('code', 'dev-code'); back.searchParams.set('state', url.searchParams.get('state'));
    res.writeHead(302, { Location: back.toString() }); return res.end();
  }
  if (url.pathname === '/oauth/token') return send({ access_token: 'dev-access', refresh_token: 'dev-refresh', expires_in: 5400 });
  if (url.pathname === '/oauth/revoke') return send({});
  switch (url.pathname) {
    case '/rest/v1.0/me': return send({ id: 1, name: 'TEST Developer', login: 'test.developer@example.com' });
    case '/rest/v1.3/companies/9/me': return send({ id: 1, name: 'TEST Developer', job_title: 'TEST Project Manager', is_employee: true,
      email_address: 'test.developer@example.com', permission_template: { id: 1, name: 'TEST Project Manager', category: 'internal' } });
    case '/rest/v1.0/companies': return send([{ id: 9, name: 'TEST Builders Inc.', is_active: true }]);
    // Company permission templates, and who has which in the company directory (the TEST user has "TEST Company Admin")
    case '/rest/v1.0/companies/9/permission_templates':
      return send([{ id: 1, name: 'TEST Company Admin', type: 'company_tools' }, { id: 2, name: 'TEST Project Team', type: 'company_tools' },
                   { id: 3, name: 'TEST Accounting', type: 'company_tools' }]);
    case '/rest/v1.3/companies/9/users':
      return send([{ id: 1, name: 'TEST Developer', company_permission_template: { id: 1, name: 'TEST Company Admin' } },
                   { id: 2, name: 'TEST Superintendent', company_permission_template: { id: 2, name: 'TEST Project Team' } },
                   { id: 3, name: 'TEST Accountant', company_permission_template: { id: 3, name: 'TEST Accounting' } }]);
    case '/rest/v1.1/projects': return send([
      { id: 100, name: 'TEST Tower', address: '123 Test Street', city: 'Toronto', state_code: 'ON', zip: 'M5V 0A1', active: true },
      { id: 101, name: 'TEST Old Warehouse', address: '9 Sample Rd', city: 'Mississauga', state_code: 'ON', active: false }]);
    case '/rest/v2.0/companies/9/projects/100/commitment_contracts':
      return send({ data: commitments.map(c => ({ ...c, executed: true, retainage_percent: c.retainage * 100, grand_total: c.value.toFixed(2) })) });
    case '/rest/v2.0/companies/9/projects/101/commitment_contracts': return send({ data: [] });
    case '/rest/v1.1/requisitions': return send(url.searchParams.get('project_id') === '100' ? requisitions : []);
  }
  const m = url.pathname.match(/^\/rest\/v1\.1\/requisitions\/(\d+)$/);
  if (m) return send({ id: Number(m[1]), items: [{ work_completed_retainage_released_this_period: String(releasedById[m[1]] || 0), materials_stored_retainage_released_this_period: '0' }] });
  res.writeHead(404); res.end('{}');
});
fake.listen(FAKE_PORT);

const fakeUrl = 'http://localhost:' + FAKE_PORT;
// Only the sign-up email settings come from .env (real Resend, real emails); everything else here is fake.
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const emailEnv = Object.fromEntries(['RESEND_API_KEY', 'RESEND_API_URL', 'EMAIL_FROM', 'SIGNUP_NOTIFY_TO']
  .filter(k => process.env[k]).map(k => [k, process.env[k]]));
const config = loadConfig({
  ...emailEnv,
  PROCORE_CLIENT_ID: 'dev', PROCORE_CLIENT_SECRET: 'dev', PROCORE_LOGIN_URL: fakeUrl, PROCORE_API_URL: fakeUrl,
  APP_URL: 'http://localhost:' + APP_PORT, PORT: String(APP_PORT), SESSION_SECRET: 'dev-only-secret-not-for-real-use-0000000',
  DATA_DIR: join(root, 'data', 'dev-fake'),
  // The TEST user is an admin, unless started with --viewer (to try the app as someone with view-only access).
  ADMIN_EMAILS: process.argv.includes('--viewer') ? '' : 'test.developer@example.com',
  ALLOWED_EMAIL_DOMAINS: 'example.com',
  // Operator console at http://admin.localhost:PORT – the sign-in link is printed here instead of emailed.
  OPERATOR_URL: 'http://admin.localhost:' + APP_PORT, OPERATOR_EMAILS: 'test.operator@example.com',
  // The dev address at http://dev.localhost:PORT: sign-in always open, for the TEST user only.
  DEV_URL: 'http://dev.localhost:' + APP_PORT, DEV_EMAILS: 'test.developer@example.com'
});
createServer(createApp({ config, db: openDb(config.dataDir), distDir: join(root, 'dist') }))
  .listen(APP_PORT, () => {
    console.log(`Fake-Procore dev server on ${config.appUrl}/setup.html (TEST data only)`);
    console.log(`Dev address on ${config.devUrl} (sign-in always open, for ${config.devEmails.join(', ')})`);
    console.log(`Operator console on ${config.operatorUrl} (sign in as ${config.operatorEmails[0]}; the link prints here)`);
    console.log(config.resendApiKey && config.emailFrom && config.signupNotifyTo.length
      ? `Sign-up emails: on, to ${config.signupNotifyTo.join(', ')} (real emails, through Resend)`
      : 'Sign-up emails: off (set RESEND_API_KEY, EMAIL_FROM and SIGNUP_NOTIFY_TO in .env)');
  });
