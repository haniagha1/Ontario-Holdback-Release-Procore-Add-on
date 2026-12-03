# Multi-client plan

This repository is the multi-client version of the annual holdback release app, named **HoldbackPro**: one app, one server, offered to Procore companies in Ontario. It produces **Form 6 – Notice of Annual Release of Holdback, one for each contract and anniversary**. It does not produce letters. It started on 2026-11-27 as a copy of a single-company app.

Rule: keep the architecture as simple as it is today (one Render server, one `db.json`, no npm dependencies, no framework) until a few clients sign up. Change it only when a trigger in Phase 3 is hit.

## Where it starts

Most data is already scoped by Procore company: release tracking, synced contracts and access rules are stored under `companies[companyId]`, and every Procore call uses the signed-in person's own token. A new client is another Procore company on the same server.

Still tied to the original company:

1. **Who can sign in** – `ALLOWED_EMAIL_DOMAINS` (default `podiumdevelopments.com`), server-wide (`server/config.js`).
2. **Fixed admins** – `ADMIN_EMAILS` are admins in every company.
3. **Letters** – the owner and trade letters carry that company's letterhead, name, phone numbers and website (`src/documents/letters-pdf.js`, `templates/letterhead-logo.png`).
4. **Its name** in docs, page alt text, config defaults and tests.
5. **The Procore app** – installed only in that company's Procore account.

## Phase 1a – Form 6 per contract, no letters, no Podium

One change: what the app produces. Testable with today's data and one company.

### Remove letters
- Delete `src/documents/letters-pdf.js`, the owner letter and the trade letters.
- Remove `templates/letterhead-logo.png`; the banner shows the product name with no company logo.
- Remove the **Trade contact** field: Contracts page, `CONTRACT_OVERRIDE_KEYS` in `server/app.js`, and the override keys in `src/core/remote-store.js`.
- Remove `src/documents/pdf-merge.js` (only the owner letter uses it).

### One Form 6 per contract
> **Decision (2026-12-02): no package system.** Each contract is released on its own: one Form 6 per contract and anniversary, from the Contracts page. No "Download all" .zip. Existing package records in `db.json` are dropped on load; Published marks live in `releases` and are kept.

- **Contracts page**: each contract's current anniversary (`Form6Model.cycle`) has **Review**, **Download PDF**, **Download Word**, **Fill ConstructConnect form** (bookmark prefill, one submission per contract) and a **Published** mark, kept in `companies[id].releases` keyed `contractId|YYYY-MM-DD` (as now). Editors set the mark; viewers see it.
- Each Form 6 is filled by the existing per-contract `Form6Model.formValues`:
  - contractor and PO number – that contract only;
  - date of the contract – its contract date from Procore;
  - holdback – held at that anniversary;
  - intended payment date – the existing per-contract rule (the contract's own date, else anniversary + payment days);
  - additional information – "Annual release of holdback for the contract year ending [anniversary]" unless set on the contract.
- Remove: the Packages dashboard (`dashboard.html`), the package page (`package.html`), `src/core/package.js`, the `/api/packages*` routes, the package calls in both stores, the combined Form 6 (`ReleasePackage.form6Values`), the **Package date** field and its 74-day payment rule, the monthly package bar on the Contracts page, and `zip.js`.
- Admin page activity: Form 6s marked published per person, instead of packages created.
- Update `docs/procore-integration.md`: one Form 6 per contract, no combined Form 6, no 74-day rule.
- Keep each person's name and title on the Setup page: Form 6 asks for the publisher's details.
- Each contract is its own ConstructConnect submission, so its own publication fee; say so to clients before they sign up.

### Remove every mention of Podium
- Code and config: the `podiumdevelopments.com` default in `server/config.js` and `.env.example` (no default: access comes from the client list below), `alt="Podium"` / `alt="Podium Developments"` in `src/pages/*.html`, and the default-domain test in `test/server.test.js`.
- Docs: `CLAUDE.md`, `README.md`, `docs/procore-integration.md`, and `docs/building-new-tools.md` (remove it, or rewrite it without the company).
- Letters go with the section above. Rebuild `dist/` and check `git grep -i podium` finds nothing.

### Tests
- Per-contract Form 6 values, the Published mark per contract and anniversary, and no package routes.

## Phase 1b – Multi-client

A separate change after 1a: access control, so review it on its own.

- **Client list** in `db.json`: `clients: { [procoreCompanyId]: { name, status: 'active' | 'trial' | 'off', adminEmails, since } }`. A client is "enabled" when its status is `active` or `trial` (trial means full use until open decision 2 says otherwise); `off` is refused.
- **Access by company, not email domain.** This replaces `ALLOWED_EMAIL_DOMAINS` and `allowedLogin`. Sign-in happens before a company is chosen, and one person can be in several Procore companies, so:
  - the Setup page lists only the person's Procore companies that are enabled clients;
  - `POST /api/setup` refuses a company that isn't an enabled client;
  - `currentUser` checks the selected company on every request, so pausing a client takes effect at once;
  - the embedded entry (`companyid` from Procore) goes through the same check;
  - the "Not enabled for this company" page shows only when none of the person's companies is an enabled client.
- **Admin page scoped to the company.** `GET /api/admin/users` and `hasAdminLeft` list only people in that company (the `templateSync.users` directory, plus people who selected it), never every signed-in user. Otherwise one client's admin sees other clients' names, emails and activity.
- **First admins per client** (`clients[id].adminEmails`) replace the global `ADMIN_EMAILS`. After that, each client's Admin page and Procore permission-template rules work unchanged.
- **Operator role.** `OPERATOR_EMAILS` (env) can add, pause (`off`) or re-enable clients on a small `operator.html`. *Built (2026-12-03) as a separate console at `OPERATOR_URL` (admin.holdbackpro.ca, `server/operator.js`) with email-link sign-in, sign-ups and overview numbers; it saves the client list, which the app doesn't check yet.* Operators pass the company check for that page only, even when their Procore account is in no client company. Operators get no client data unless their own Procore account can see it. Pausing keeps the data; deleting it is Phase 2 offboarding.
- **No migration.** This is a new deployment with an empty data file; the first client is added on the operator page.
- **Tests.** Two client companies and one non-client in the fake Procore: each client sees only its own releases and Admin page users; the non-client is refused at setup and on every API route; a paused client is refused on the next request; an operator with no client company can open the operator page.

## Phase 2 – onboarding the first clients

- **Procore install:** register this as its own Procore app and share its App Version Key; clients install it from App Management. No Marketplace listing yet.
- **Own domain** instead of `onrender.com`: update `APP_URL`, the Procore redirect URI, and `APP_ORIGINS` in the bookmarklet.
- **Daily backup** of `db.json`.
- **Offboarding:** an operator action that deletes a client's company data and signs out its users.
- **Paperwork:** terms of use, privacy note (sealed Procore tokens, contract cache, release history), manual invoicing – no billing in the app.

## Phase 3 – only when a trigger is hit

| Trigger | Change |
|---|---|
| ~10+ clients or slow writes | `db.json` → SQLite (`node:sqlite`, still no dependencies) behind the same `openDb` interface |
| A client needs different rules | Per-client settings (payment date rule, contract-date choice) – only rules the users confirm |
| A client asks for overnight sync | Procore service account (DMSA) per company |
| Clients find you on their own | Procore Marketplace listing, self-serve trial |
| One server isn't enough | Sessions and write locking move into the database |

## Not doing

Letters, per-client letterheads, separate deployments or databases per client, accounts outside Procore, in-app billing, subdomains per client.

## Open decisions

1. ~~Product name~~ **Decided (2026-12-02): HoldbackPro.** Branding (logo, colours, domain) still open.
2. Trial: full use, or preview with downloads off? (Until decided, trial = full use.)
3. Does the original company move onto this app, or keep its own? If it moves, it is added as a client like any other.
