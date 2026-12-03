// Server configuration from environment variables (and .env, if present). See .env.example.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export function loadConfig(env = process.env) {
  if (env === process.env && existsSync('.env')) process.loadEnvFile('.env');
  const appUrl = (env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const config = {
    clientId: env.PROCORE_CLIENT_ID || '',
    clientSecret: env.PROCORE_CLIENT_SECRET || '',
    loginUrl: (env.PROCORE_LOGIN_URL || 'https://login-sandbox.procore.com').replace(/\/+$/, ''),
    apiUrl: (env.PROCORE_API_URL || 'https://sandbox.procore.com').replace(/\/+$/, ''),
    // Procore's web app, for "Open in Procore" links (api.procore.com → app.procore.com; sandboxes use one host).
    webUrl: (env.PROCORE_WEB_URL || (env.PROCORE_API_URL || 'https://sandbox.procore.com').replace('://api.', '://app.')).replace(/\/+$/, ''),
    appUrl,
    redirectUri: appUrl + '/auth/callback',
    port: Number(env.PORT) || 3000,
    sessionSecret: env.SESSION_SECRET || '',
    dataDir: resolve(env.DATA_DIR || './data'),
    syncMaxAgeMs: (Number(env.SYNC_MAX_AGE_HOURS) || 12) * 3600 * 1000,
    // Procore logins (emails) that are always admins of this app – they can't be demoted from the Admin page.
    adminEmails: String(env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    // SIGN_IN=off publishes only the landing page and its sign-up form: no sign-in, no app pages, no data API.
    signInOpen: String(env.SIGN_IN || 'on').trim().toLowerCase() !== 'off',
    // Email (Resend) for new sign-ups from the landing page. Off unless the key, sender and recipient are all set.
    resendApiKey: env.RESEND_API_KEY || '',
    resendApiUrl: (env.RESEND_API_URL || 'https://api.resend.com').replace(/\/+$/, ''),
    emailFrom: (env.EMAIL_FROM || '').trim(),
    signupNotifyTo: String(env.SIGNUP_NOTIFY_TO || '').split(',').map(s => s.trim()).filter(Boolean),
    secureCookies: appUrl.startsWith('https://'),
    indexNowUrl: env.INDEXNOW_URL || 'https://api.indexnow.org/indexnow',   // see server/indexnow.js
    // The operator console (server/operator.js): its own address, e.g. https://admin.holdbackpro.ca, and who may sign in
    // to it (emails, comma-separated; each gets a one-time sign-in link by email). Off unless OPERATOR_URL is set.
    operatorUrl: (env.OPERATOR_URL || '').trim().replace(/\/+$/, ''),
    operatorEmails: String(env.OPERATOR_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    // The dev address: the whole app on a second address (e.g. https://dev.holdbackpro.ca) where sign-in always works, even
    // with SIGN_IN=off, for DEV_EMAILS only (default: OPERATOR_EMAILS). Hidden from search engines. Off unless DEV_URL is set.
    // Its redirect URI (DEV_URL + /auth/callback) must also be registered in Procore.
    devUrl: (env.DEV_URL || '').trim().replace(/\/+$/, ''),
    devEmails: String(env.DEV_EMAILS || env.OPERATOR_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    // Set only on the dev address's copy of this config (see createApp): who may sign in there, and no indexing.
    signInEmails: [],
    noindex: false
  };
  if (config.devUrl) {
    const hosts = [appUrl, config.operatorUrl].filter(Boolean).map(u => new URL(u).host);
    if (hosts.includes(new URL(config.devUrl).host)) throw new Error('DEV_URL must be its own address (e.g. https://dev.your-domain.com).');
    if (!config.devEmails.length) throw new Error('DEV_URL needs DEV_EMAILS (or OPERATOR_EMAILS): the people who may sign in there.');
  }
  if (config.operatorUrl && new URL(config.operatorUrl).host === new URL(appUrl).host) {
    throw new Error('OPERATOR_URL must be a different address from APP_URL (e.g. https://admin.your-domain.com).');
  }
  config.procoreConfigured = !!(config.clientId && config.clientSecret);
  // Without Procore keys the pages run in local mode (no sign-in, browser storage, sample data) – only on this computer.
  // Anywhere else the server publishes only the public pages, as with SIGN_IN=off.
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]|[\w.-]+\.localhost)(:\d+)?$/.test(appUrl) && !env.RENDER;
  config.localModeRefused = !config.procoreConfigured && !local;
  if (config.localModeRefused) config.signInOpen = false;
  if (config.procoreConfigured && config.sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters (see .env.example).');
  }
  return config;
}
