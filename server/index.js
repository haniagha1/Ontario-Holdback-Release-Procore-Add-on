// Starts the Form 6 server:  npm start   (reads .env – see .env.example)
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { PUBLIC_PAGES } from './public-pages.js';
import { submitChangedPages } from './indexnow.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const config = loadConfig();
const db = openDb(config.dataDir);
const server = createServer(createApp({ config, db, distDir: join(root, 'dist') }));

server.listen(config.port, () => {
  console.log(`Form 6 server on ${config.appUrl}`);
  console.log(`Data file: ${join(config.dataDir, 'db.json')}`);
  // On Render, only a mounted disk survives restarts and deploys; the app folder is wiped each time.
  if (process.env.RENDER && !process.env.DATA_DIR) {
    console.warn('WARNING: DATA_DIR is not set, so sign-ins, settings and release tracking are lost on every restart or deploy. ' +
                 'Set DATA_DIR to the mount path of a Render disk (e.g. /var/data).');
  }
  if (config.devUrl) console.log(`Dev address: ${config.devUrl} (sign-in always open for ${config.devEmails.join(', ')}) · redirect URI to register: ${config.devUrl}/auth/callback`);
  if (config.operatorUrl) console.log(`Operator console: ${config.operatorUrl} (for ${config.operatorEmails.join(', ') || 'nobody – set OPERATOR_EMAILS'})`);
  if (!config.signInOpen) console.log('Sign-in: off (SIGN_IN=off) – only the landing page and its sign-up form are published.');
  const emailReady =!!(config.resendApiKey && config.emailFrom && config.signupNotifyTo.length);
  console.log(emailReady ? `Sign-up emails: to ${config.signupNotifyTo.join(', ')}`
    : 'Sign-up emails: off (set RESEND_API_KEY, EMAIL_FROM and SIGNUP_NOTIFY_TO). Sign-ups are still saved.');
  if (config.localModeRefused) console.warn('WARNING: Procore is not configured (PROCORE_CLIENT_ID, PROCORE_CLIENT_SECRET), so only the public pages are published. ' +
                                            'Local mode (no sign-in, sample data) runs only on localhost.');
  else if (!config.procoreConfigured) console.log('Procore is not configured – pages run in local (browser storage) mode. See .env.example.');
  else console.log(`Procore: ${config.apiUrl} · redirect URI to register: ${config.redirectUri}`);
});
// Tell search engines (IndexNow) about new or changed public pages, once the server is up and the key file is reachable.
setTimeout(() => submitChangedPages({ config, db, pages: PUBLIC_PAGES })
  .then(r => { if (r.submitted) console.log(`IndexNow: submitted ${r.submitted} page(s)`); })
  .catch(err => console.error('IndexNow failed:', err.message)), 15_000).unref();
const stop = () => { db.flush(); server.close(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
