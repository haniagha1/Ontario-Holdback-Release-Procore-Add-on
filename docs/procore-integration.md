# Procore integration

Goal: pull projects, vendor commitments and holdback (retainage) from Procore instead of typing them in, and keep the release workflow (Form 6, Word, PDF, ConstructConnect) as it is.

**Status:** built in `server/` (sign-in, sync, data API) and `src/core/remote-store.js` (pages). Tested end to end against a fake Procore (`test/server.test.js`, `npm run dev:fake`). **Not yet tried against a real Procore sandbox**, so field names and the holdback figures still need checking there (see "Next steps"). Endpoints and fields were checked against Procore's developer docs on 2026-11-24.

## Decision

1. **Contracts come from the Commitments tool.** Work order contracts (subcontracts) and purchase order contracts are both "commitment contracts" in Procore. Each one becomes one `Contract` in the app.
2. **Holdback comes from subcontractor invoices (requisitions), not from the commitment.** A commitment only stores the retainage *percentage*. The dollar amount held lives on each approved subcontractor invoice, in its G702 summary (`summary.total_retainage`, which is retainage held to date after any releases).
3. **The Form 6 holdback is the holdback held up to the anniversary date.** For each contract we take the last approved invoice whose **billing period ended** (`requisition_end`) on or before the anniversary and use its `total_retainage`. Matching on the period end rather than the billing date means a March invoice billed in early April still counts for an April 1 anniversary. Invoices approved late still count once approved, so the figure reflects the latest data when Form 6 is prepared.
4. **A backend does the Procore calls.** The browser pages can't hold the client secret. The backend signs users in with Procore (Authorization Code grant) and can add a service account (Client Credentials through a DMSA) later for an overnight sync.
5. **Release tracking stays in this app for now.** Procore can show a retainage release on a later invoice (`invoice_type` = `retainage_release` or `progress_and_retainage_release`). The sync reads that so it can flag "released in Procore", but marking a Form 6 release doesn't write anything back to Procore yet.
6. **One Form 6 per contract and anniversary** – decided 2026-12-02: no package system, no combined Form 6. Each contract is released on its own from the Contracts page (Review, Download PDF, Download Word, Fill ConstructConnect Form, Published mark), for its current anniversary. Its Form 6 has that contract only: its contractor and PO number, its contract date, the holdback held at that anniversary, and its intended payment date – the contract's own date, else the anniversary plus the payment days setting (default 60). There is no 74-day rule and no package date. Additional information defaults to "Annual release of holdback for the contract year ending [anniversary]." Each contract is its own ConstructConnect submission. The Published mark is kept per contract and anniversary (`companies[id].releases`, key `contractId|YYYY-MM-DD`), shared within the Procore company; package records from earlier versions are dropped on load.

## Endpoints

| Purpose | Endpoint | Notes |
|---|---|---|
| Companies | `GET /rest/v1.0/companies` | companies the user can see |
| Projects | `GET /rest/v1.1/projects?company_id={id}&filters[by_status]=All` | GA. All, not just active: a closed project can still hold holdback |
| Contracts | `GET /rest/v2.0/companies/{company_id}/projects/{project_id}/commitment_contracts?view=extended` | **beta**. `extended` adds the vendor name and custom fields. Filter with `filters[type]=WorkOrderContract` or `PurchaseOrderContract`. Pages hold 10 by default and up to 100 (`per_page=100`). |
| Contracts (fallback) | `GET /rest/v1.0/work_order_contracts?project_id=` and `GET /rest/v1.0/purchase_order_contracts?project_id=` | General availability (GA), used if the v2 beta changes under us. The old `/v1.0/commitments` endpoint is deprecated. |
| Holdback | `GET /rest/v1.1/requisitions?project_id={id}` | GA. One list per project, grouped by `commitment_id`. Use invoices with status `approved` or `approved_as_noted`. If `summary` is missing, the sync asks once more with `view=extended`. |
| Payments (optional) | `GET /rest/v1.0/contract_payments?project_id=&contract_id=` | shows when an invoice that released retainage was paid |
| Auth | `/oauth/authorize`, `/oauth/token` | Authorization Code grant; refresh tokens are kept on the server |

Every request sends the `Procore-Company-Id` header.

## Field mapping

| App field | Procore source | Notes |
|---|---|---|
| Project.name | project `name` | |
| Project.premises | project `address`, `city`, `state_code`, `zip` | the description of the improvement stays manual |
| Project.owner | – | not found on the project record; stays manual per project (see question 4) |
| Project.lienPremises / lienOffice | – | PINs, legal description and land registry office aren't in Procore; they stay manual |
| Contract.contractor | commitment `vendor.name` (extended view) | each invoice also has `vendor_name` |
| Contract.poNumber | commitment `number` | `title` is useful to show next to it |
| Contract.contractDate | commitment `contract_date`, falling back to `execution_date` | see question 1. Other dates available: `signed_contract_received_date`, `contract_start_date`, `issued_on_date`. Only take contracts with `executed = true` |
| Contract.holdbackAmount | `summary.total_retainage` on the last approved invoice billed on or before the anniversary (holdback held up to the anniversary date) | see "Working out holdback" |
| Contract.externalIds | `procoreCommitmentId`, `procoreProjectId`, `procoreVendorId` | |
| (new) Contract.retainagePercent | commitment `retainage_percent` | used for display and sanity checks |
| (new) Contract.contractValue | commitment `grand_total` (`revised_contract_amount` in the extended view) | used for display |

## Working out holdback

For one contract, sort its approved invoices by billing period end. Let `heldAt(date)` be `summary.total_retainage` on the last approved invoice whose period ended on or before `date`, or 0 if there is none. Implemented in `Form6Model.holdbackFor` (`src/core/model.js`); someone can override the figure per contract on the Contracts page, and the page shows which invoice it came from.

**Form 6 holdback = `heldAt(anniversary)`**: everything held up to the anniversary date. Earlier releases, including previous annual releases, already reduce `total_retainage`, so they aren't counted twice.

`total_retainage` is work retainage plus stored-materials retainage. The summary also gives each part separately (`completed_work_retainage_amount`, `stored_materials_retainage_amount`).

Edge cases to handle:
- **No approved invoices yet:** holdback is 0. Show the contract as "nothing to release".
- **A newer invoice still in draft or under review:** ignore it. Only approved invoices count.
- **Contracts set up for simplified invoicing** (`contract_invoicing_method = simplified`): check during testing that `summary` is still returned for these.
- **Currency:** amounts are strings. Parse them as decimals, not floats, before doing arithmetic.

## Architecture

```
Procore REST API
      ▲  OAuth 2.0 Authorization Code (client secret and tokens stay on the server)
      │  + optional Client Credentials / DMSA for overnight sync
Backend service (new)
  - sign-in with Procore, token refresh
  - sync: projects, commitment contracts, approved invoices  →  app model (src/core/model.js)
  - works out holdback per anniversary (see above)
  - stores release tracking (processed / released per anniversary), shared across users and devices
      ▲  JSON over HTTPS
      │
Pages (src/pages) – swap LocalStore for a RemoteStore with the same async interface
```

Procore's guidance: work out which companies and projects to show **as the signed-in user**, and use the service account only for background work on those same projects.

The Procore permissions the app needs are read access to Projects, Commitments and Subcontractor Invoices on each project it syncs.

## Open questions (business, not technical)

1. **Which date counts as the "Date of the Contract"** for the anniversary: `contract_date`, `execution_date` or `signed_contract_received_date`? The default is `contract_date`, falling back to `execution_date`.
2. ~~Which amount goes on Form 6~~ – decided 2026-11-24: the holdback held up to the anniversary date.
3. **One Procore company or several?**
4. **Where is the owner recorded in Procore**, if anywhere? A project custom field or the prime contract's client might hold it. Until then it stays manual per project.
5. **Should "released" be written back to Procore**, for example as a custom field on the commitment, or kept only in this app?
6. **Hosting for the backend.**

## API usage

- The pages never call Procore. They read the server's cached copy; Procore is called only on sign-in, when choosing a company or project, when a project's cache is older than `SYNC_MAX_AGE_HOURS` (default 12), and on **Sync now**.
- A project sync is about 2 calls plus one per extra 100 contracts or invoices.
- The client waits on HTTP 429 / exhausted rate-limit headers and retries 503s, per Procore's rate-limit guidance.
- Not done yet: incremental sync with `filters[updated_at]`, and a background (service account) sync.

## What's built

| Piece | Where |
|---|---|
| Sign-in with Procore (Authorization Code grant, `state` check, new session on sign-in, revoke on sign-out) | `server/app.js`, `server/procore/oauth.js` |
| Token refresh (new refresh token saved every time), rate limits, pagination | `server/procore/client.js` |
| Companies, projects, contracts and invoices → app model | `server/procore/sync.js` |
| Data API: session, companies, projects, selection, project overrides, contracts, sync, contract overrides, releases, profile, settings | `server/app.js` |
| Storage: one JSON file; Procore tokens encrypted (AES-256-GCM, key from `SESSION_SECRET`) | `server/db.js`, `server/crypto.js` |
| Pages pick Procore mode when served by a server with Procore configured, otherwise browser storage | `src/core/remote-store.js` (`DataSource.pick`) |
| Setup page: Procore company and project pickers, sign out | `src/pages/setup.html` |
| Contracts page: holdback per anniversary with its source invoice, overrides, Sync now | `src/pages/contracts.html` |

Access control: every Procore call uses the signed-in user's own token, so people only see companies and projects their Procore account can see. Choosing a project and every data call are checked against that list. Release tracking is shared by everyone in the same Procore company.

## Next steps

1. Register a Procore developer app with a Data Connector component and user-level authentication, register the redirect URI `http://localhost:3000/auth/callback`, and put the sandbox credentials in `.env`. If Procore won't accept an `http://localhost` redirect URI, run the app behind HTTPS locally.
2. Sign in against the Developer Sandbox, add a commitment and a couple of approved subcontractor invoices, and compare the app's holdback with Procore's invoice screens.
3. Answer open question 1 (which contract date).
4. Choose hosting. When hosted: set `APP_URL` to the https address, add that origin to `APP_ORIGINS` in `src/bookmarklet/form6-prefill.js` (and bump `VERSION`), and move from the JSON file to a database if more than a few people use it.

## Running embedded in Procore

The app can run inside Procore as an embedded **Full Screen** app. External URL:

```
https://annual-release-of-holdback-app.onrender.com/embedded.html?comapyid={{procore.company.id}}&projectid={{procore.project.id}}
```

- **Company and project from the URL.** Every page reads `companyid` / `projectid` (any case, `_` ignored; the `comapyid` spelling is accepted too) and makes them the signed-in user's selection, after checking with Procore that the user can see them. A company-level launch (no project id) keeps the current project if it is in that company. If the project can't be opened, a warning shows under the banner and the previous selection stays.
- **Framing.** Responses send `Content-Security-Policy: frame-ancestors 'self' https://*.procore.com` (no `X-Frame-Options`).
- **Embedded landing page.** `/embedded.html` is the landing page for Procore: signed-in people go straight to the Contracts page with the company/project query; others get **Sign in with Procore** (a pop-up) and an "Open the app in a new tab" link in case pop-ups are blocked. The plain landing page (`/`) forwards there when it is shown in a frame, so the old External URL works too.
- **Sign-in inside the iframe.** Procore's login page can't be shown in a frame, so sign-in runs in a pop-up (`/auth/login?popup=1`). The callback page posts a one-time code (2 minutes, single use) to its opener on this app's origin, and the frame trades it at `POST /auth/handoff` for a session of its own. See Procore's [Open Procore Sign-In in a Pop-Up](https://developers.procore.com/documentation/procore-iframe-helper).
- **Cookies.** On https the session cookie is `SameSite=None; Secure; Partitioned`, so it works in Procore's third-party frame. On plain http (local development) it stays `SameSite=Lax`, and embedding isn't possible there.

## Who can sign in

Anyone with a Procore login can sign in; there is no email-domain rule. What they can do comes from the permissions below (new people start as view-only). Access by client company is planned (Phase 1b in `docs/multi-client-plan.md`). With `SIGN_IN=off` no one can sign in on the app's own address; the dev address (`DEV_URL`) still lets the people in `DEV_EMAILS` sign in.

## Permissions from Procore company permission templates

On the Admin page, admins set what each Procore **company permission template** (the company-level template on a person's Company Directory record) gets in this app – Admin, Editor, View only or No access – plus a rule for everyone else.

**Syncing templates.** Each time an admin signs in, the server reads everyone's company permission template with that admin's own Procore access, in the background (also when an admin opens a company that was never synced, and from **Sync from Procore** on the Admin page):

- who has which template: `company_permission_template` on `GET /rest/v1.3/companies/{id}/users` (the company directory);
- the company's company-level templates, so templates nobody has yet can be given a rule too: `GET /rest/v1.0/companies/{id}/permission_templates?filters[type]=company_tools` (skipped if the admin can't read it).

The result is stored per company (`templateSync` in the data file); the rules are stored as `templateAccess`. Rules by project role from earlier versions (`access`, `roleSync`) are no longer used.

**A person's permission** is, in order: `ADMIN_EMAILS` (always admin) → the rule for their company permission template → the company's rule for everyone else (also people with no company permission template). Until rules are saved for a company, everyone is View only. Changes that would leave no admin are refused. People with No access see a "No access" page; the API refuses their data requests but still lets them choose a company and project.
