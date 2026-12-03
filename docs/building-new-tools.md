# Building a new Podium tool on this template

This app (HoldbackPro) is the reference for how Podium builds internal tools on top of Procore. This guide is for the next agent or developer starting a new tool: what to copy, how the pieces connect, the rules that keep it simple, and the traps we already fell into.

Read this first, then skim `server/app.js`, `src/core/remote-store.js` and one page (`src/pages/contracts.html`). That's the whole pattern.

---

## 1. What a tool looks like

- **Small Node server, no npm dependencies.** `node:http`, `fetch`, `node:crypto`, `node --test`. Node 22 or later (`process.loadEnvFile`, `--use-system-ca`). `package.json` has no `dependencies` on purpose; keep it that way unless something is truly unavoidable.
- **Plain HTML pages, no framework.** Each page is one `.html` file in `src/pages/` with an inline `<script>`. A build step inlines shared CSS and JS into self-contained files in `dist/`, which the server serves.
- **Procore is the source of truth.** People sign in with their Procore account. The server calls the Procore API with *that person's* token, so they see only what Procore lets them see. Our own data (release tracking, settings, access rules) is small and lives in one JSON file.
- **Runs standalone or embedded in Procore.** The same pages work in a normal tab and inside Procore as an embedded Full Screen app (company and project come from the URL).
- **Permissions come from Procore.** Each person's app permission follows their Procore **company permission template**, mapped on an Admin page. No separate user management.

```
Browser page ──fetch /api/*──▶ server/app.js ──ProcoreClient(user's token)──▶ api.procore.com
   │  (dist/*.html)               │
   │                              └── db.json (DATA_DIR): sessions, sealed tokens, rules, the tool's own records
   └── DataSource.pick(): RemoteStore (server + Procore)  or  LocalStore (browser only, no Procore)
```

---

## 2. Starting a new tool

1. **Copy the repo** and delete what is specific to holdback:
   - Delete: `src/documents/*` (Form 6, letters), `src/bookmarklet/`, `src/core/form6-fields.js`, `form-bridge.js`, `model.js` (keep the idea, rewrite for your domain), `templates/`, the holdback tests.
   - Keep as-is: `server/config.js`, `server/crypto.js`, `server/db.js`, `server/procore/client.js`, `server/procore/oauth.js`, `src/core/format.js`, `src/core/banner.js`, `src/pages/base.css`, `scripts/build.mjs`, `index.html`, `embedded.html`, `admin.html`.
   - Adapt: `server/app.js` (keep sessions, auth, permissions, admin and the request pipeline; replace the domain routes), `server/procore/sync.js` (your Procore reads and mapping), `src/core/remote-store.js` and `local-store.js` (your data methods), `scripts/dev-fake-procore.mjs` (your fake data).
2. **Rename** the app name in the banner (`<span>HoldbackPro</span>` in every page), the page `<title>`s, and the no-access message in `server/app.js` and `remote-store.js`.
3. **Register a Procore app** (see section 3) and fill `.env` from `.env.example`.
4. **Build the first page** by copying `contracts.html`: banner markup, the includes, then your script.
5. **Run it against the fake Procore** (`npm run dev:fake`), then against real Procore (`npm start`).
6. **Deploy to Render** (section 9) and add it to Procore as an embedded app (section 4).

---

## 3. Connecting to Procore

### Register the app
Procore Developer Portal → create an app → **Data Connector / OAuth (Authorization Code)**. Add the redirect URI `APP_URL + /auth/callback` (e.g. `http://localhost:3000/auth/callback` for local, the Render URL for production). Put the client id and secret in `.env`. The app must also be **installed in the Procore company** (Company Admin → App Management); before that, Procore returns 403 on company and project calls.

We use **production Procore** (`login.procore.com` / `api.procore.com`), not the developer sandbox. Credentials only ever live in `.env` (git-ignored) and Render's environment.

### Sign-in flow (`server/app.js`, `server/procore/oauth.js`)
- `GET /auth/login` → Procore login → `GET /auth/callback` exchanges the code for tokens, calls `/rest/v1.0/me`, and checks the email domain (`ALLOWED_EMAIL_DOMAINS`). Anyone outside it is refused, their token revoked, and nothing stored.
- Tokens are **sealed** (encrypted with `SESSION_SECRET`, `server/crypto.js`) and stored on the user record. A new session id is issued on every sign-in.
- Session cookie: `SameSite=Lax` on http (local), `SameSite=None; Secure; Partitioned` on https so it works inside Procore's iframe.

### Calling the API (`server/procore/client.js`)
Always go through `clientFor(user)` → `ProcoreClient`. It refreshes tokens (and saves them), follows pagination (`getAll`, handles both array and `{ data: [...] }` responses), and backs off on rate limits per user. Pass the company id so the `Procore-Company-Id` header is set:

```js
const rows = await clientFor(user).getAll(`/rest/v2.0/companies/${companyId}/projects/${projectId}/commitment_contracts`, { view: 'extended' }, companyId);
```

Errors come back as `ProcoreError` (status + Procore's message). The request pipeline turns them into clear messages: 401 → "sign in again", 403 → "app not installed or no permission", others → 502.

**Use the Procore docs tool** (`query_procore_docs` / `read_procore_docs`) to find endpoints and fields; don't guess. Prefer v2 endpoints where they exist.

### Company and project selection
- A user picks a company and project (`PUT /api/selection`); the server checks with Procore, using *their* token, that they can see it (`projectsFor`, cached for 10 minutes).
- `selected(user)` returns the current project and its stored record. Every project-scoped route starts with `await selected(currentUser(req))`, which also re-checks access.
- Synced Procore data is cached per project in `db.json` with a `syncedAt` and a `SYNC_VERSION`; it re-syncs when stale (`SYNC_MAX_AGE_HOURS`) or when the version changes. Bump `SYNC_VERSION` whenever the mapping changes shape.
- Our own per-project overrides (e.g. owner and lien details) live next to the cache (`stored.overrides`) and are layered on top of Procore data, never written back to Procore.

---

## 4. Running inside Procore (embedded)

- External URL in the Procore app config: `https://<app>.onrender.com/embedded.html?companyid={{procore.company.id}}&projectid={{procore.project.id}}`.
- Every page calls `DataSource.pick()`, which reads `companyid`/`projectid` from the URL (`ProcoreContext` in `remote-store.js`) and makes them the user's selection.
- Procore's login can't run in a frame, so `embedded.html` signs in with a **pop-up**; the callback posts a one-time code back and the frame trades it at `POST /auth/handoff` for its own session.
- The server sends `Content-Security-Policy: frame-ancestors 'self' https://*.procore.com`.
- Pages detect framing (`window.top !== window.self`) to hide things that Procore already decides, e.g. the company/project pickers.
- **Embedding only works on https.** On `http://localhost` the iframe cookies are rejected. Test embedding on the Render deployment.

---

## 5. Permissions

Four levels, defined once in `server/app.js`: `admin`, `editor`, `viewer` (View only), `none` (No access).

**How a person's permission is decided** (`roleOf`):
1. Login is in `ADMIN_EMAILS` → **admin** (can't be locked out).
2. No rules saved for the company yet → **viewer**.
3. Their Procore **company permission template** has a rule → that permission.
4. Otherwise → the company's "Everyone else" rule.

**Where the template comes from:** `syncProcoreTemplates` reads `company_permission_template` from `GET /rest/v1.3/companies/{id}/users` (plus the template list from `GET /rest/v1.0/companies/{id}/permission_templates?filters[type]=company_tools`) with an **admin's** token, and stores it as `templateSync`. It runs when an admin signs in, when an admin opens a never-synced company, and from **Sync from Procore** on the Admin page. Template changes in Procore apply after the next sync.

**Enforcing it — always on the server:**
| Guard | Use for |
|---|---|
| `signedInUser(req)` | anything that only needs a signed-in, allowed-domain user (choosing a company) |
| `currentUser(req)` | reading data (refuses No access) |
| `editor(req)` | anything that changes data |
| `admin(req)` | Admin page and access rules |

The page gets `canEdit` / `isAdmin` from `/api/session` and only uses them to hide buttons (`AppBanner.canEdit(store)`). Never rely on the page alone.

Safety rails already built in: rules that would leave no admin are refused (`hasAdminLeft`); state-changing requests must come from the app's own origin (CSRF check in the request pipeline); no tokens are ever returned to the browser.

The **Admin page** (`admin.html`) is reusable as-is: the template → permission table, a Save button, Sync from Procore, and a read-only Activity log (permission, last active, sign-ins, records created, last action).

---

## 6. Pages and the front end

**Page skeleton** (copy from any page):
```html
<!-- @css src/pages/base.css -->
<header class="app-banner">… brand, nav, #app-user …</header>
<main>…</main>
<!-- @base64 letterhead-logo templates/letterhead-logo.png -->
<!-- @js src/core/format.js -->
<!-- @js src/core/local-store.js -->
<!-- @js src/core/remote-store.js -->
<!-- @js src/core/banner.js -->
<script>
(async () => {
  const store = await DataSource.pick();   // redirects to sign-in, applies Procore context, or shows No access
  AppBanner.init(store);                   // logo, user, sign out, Admin link, "View only" tag, project name
  const editable = AppBanner.canEdit(store);
  …
})();
</script>
```

- **Build directives** (`scripts/build.mjs`): `<!-- @css path -->`, `<!-- @js path -->`, `<!-- @text id path -->`, `<!-- @base64 id path -->` are replaced with the file contents. Output goes to `dist/`. Run `npm run build` after every page change; `npm start` builds first.
- **Data access** only through the store (`store.listContracts()`, `store.updateRelease()`, …). `RemoteStore` calls `/api/*`; `LocalStore` implements the same methods on `localStorage`, so pages also work opened from disk with no server. Add a method to both when you add one.
- **Shared helpers:** `Fmt` (`format.js`) for dates, money, escaping (`Fmt.esc` — escape everything you put in `innerHTML`), file names and downloads.
- **Documents** are generated in the browser with no libraries: PDFs (`letters-pdf.js`, `form6-pdf.js`), Word by filling a template (`form6-docx.js`), zips (`zip.js`), joining our own PDFs (`pdf-merge.js`). Reuse these patterns before reaching for a library.
- **Styling:** `base.css` has the Podium/Procore orange tokens, banner, tables, badges, notices, fields. Page-specific CSS goes in the page's `<style>`.

---

## 7. Workflow and UX rules (what the users asked for)

These came from many rounds of feedback on this app. Follow them by default.

- **Keep text to a minimum.** No intro paragraphs, explainer sentences, field hints or help cards. Labels and headings only. Show a message only when something needs action (an error, or "No rules saved yet").
- **Headings in Title Case** ("Contract Selection", "Publisher Details").
- **Short, task-named pages.** This app: *Contract Selection* (each contract's Form 6 and Published mark on its row) and *Setup*. Sections are boxes with a heading; no step pills or progress widgets.
- **Act where the list is.** Per-row actions (Review, Download, a mark) beat separate pages for each item.
- **Simple statuses the user controls.** Open / Closed, changeable from the table *and* the detail page. No computed multi-stage statuses.
- **Explicit Save buttons** for settings forms (with "Unsaved changes" and a leave-page warning), not autosave.
- **Buttons, not links, for actions.** Each document row gets **Review** (preview) and **Download**; lists get a **Download all**. Totals rows on money tables.
- **Prefill from Procore** whenever possible (e.g. the user's name), but let them change it.
- **Setup shows only the current project.** Per-project settings are edited for the selected project, not a list of every project.
- **Show context in the banner** (the selected project's name), since embedded pages hide the pickers.
- **Ask when a rule is ambiguous** (which date, which amount). Users have specific business rules; record confirmed ones in the docs.

---

## 8. Testing

- `npm test` runs `node --test`. `test/server.test.js` is the model: it starts a **fake Procore** (a small `node:http` server with canned responses) and the real app against it, then drives sign-in, selection, sync, permissions and the data API end to end with `fetch`. Copy it and swap in your endpoints.
- Pure logic (mapping, business rules) gets unit tests in its own file (`sync.test.js`, `holdback.test.js`), loading browser modules with `vm` where needed (`holdback.test.js`).
- `npm run dev:fake` runs the full app against `scripts/dev-fake-procore.mjs` with TEST data — use it to click through pages without touching real Procore. Keep its fake endpoints in step with the real ones you call.
- Test data is always visibly fake ("TEST …").

---

## 9. Deployment (Render)

- Web service: build `npm run build` (or rely on `npm start`, which builds), start `npm start`.
- Environment: everything in `.env.example`, with `APP_URL` = the Render URL, production Procore URLs, a 32+ character `SESSION_SECRET`, `ADMIN_EMAILS`, `ALLOWED_EMAIL_DOMAINS`.
- **Add a persistent disk and set `DATA_DIR` to its mount path** (e.g. `/var/data`). Without it, `db.json` — sessions, tokens, rules, records — is wiped on every deploy. The server logs `Data file: …` at startup and warns if `DATA_DIR` is unset on Render.
- Register the Render callback URL in the Procore app, and use the Render URL in the embedded-app config.
- **Custom domain:** set `APP_URL` to it (and register `APP_URL/auth/callback` in Procore). Pages opened at any other address, such as the `onrender.com` one, are redirected to `APP_URL`, since sign-ups and sign-in only work from one address.
- **Landing page only (before launch):** set `SIGN_IN=off`. Only the landing page and its sign-up form are served; the sign-in button is hidden, app pages and `/auth/*` go to the landing page, and the data API is closed. Procore credentials and `SESSION_SECRET` aren't needed in this mode. Remove it to open the app.
- `db.json` is fine for one server and a few dozen users. Move to a real database before running more than one instance.

---

## 10. Traps we already hit

- **Restart the server after changing anything in `server/`.** Pages in `dist/` are served fresh, but Node keeps the old server code in memory. A new page against an old server fails in confusing ways (we saw `Cannot read properties of undefined (reading 'map')`).
- **Rebuild `dist/` after page changes** (`npm run build`). Editing `src/pages` alone changes nothing in the browser.
- **This Windows machine inspects HTTPS**, so Node needs `--use-system-ca` for Procore calls (already in `npm start`).
- **Don't test cookie or auth changes in the user's own Chrome on localhost.** Cookies ignore ports, so a stray cookie from a test server can break their real sign-in. Use the built-in browser or another profile.
- **Embedding needs https** — test it on Render, not localhost.
- **Old stored data outlives code changes.** When a stored shape changes meaning (e.g. permission rules by project role → by company template), store it under a new key so old values can't silently apply, and say so in the docs.
- **Procore field names vary by endpoint version** (e.g. `company_permission_template` vs `permission_template`). Check the docs for the exact endpoint and version.
- **Name matching is fragile.** Activity and history record people by display name; prefer user ids for anything new.

---

## 11. Checklist for a new tool

- [ ] Repo copied, holdback-specific files removed, app name changed everywhere
- [ ] Procore app registered, redirect URIs added, app installed in the company
- [ ] `.env` filled (production URLs, secret, admins, allowed domain)
- [ ] Domain routes in `server/app.js` use `selected()` + the right guard (`currentUser` / `editor` / `admin`)
- [ ] Procore reads in `server/procore/sync.js` with a `SYNC_VERSION`
- [ ] Store methods added to both `RemoteStore` and `LocalStore`
- [ ] Pages follow the skeleton, use `DataSource.pick()` and `AppBanner.init()`, escape with `Fmt.esc`
- [ ] Fake Procore and end-to-end test updated; `npm test` passes
- [ ] Clicked through with `npm run dev:fake`, then against real Procore
- [ ] Render service with a persistent disk and `DATA_DIR`; embedded app URL set in Procore
- [ ] Business rules the users confirmed are written down in `docs/`

See also: [procore-integration.md](procore-integration.md) for this app's endpoints, field mapping, embedding and permissions in detail, and the [README](../README.md) for the file layout.
