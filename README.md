# HoldbackPro – Ontario holdback release Procore add-on

Tracks contract anniversaries and prepares the **Form 6 – Notice of Annual Release of Holdback** (Ontario *Construction Act*) for each vendor contract:

- lists contracts with their next anniversary, holdback amount and release status, highlighting anniversaries within ±14 days;
- fills the ConstructConnect DCN web form ([form-6-ontario](https://canada.constructconnect.com/dcn/submit-manual/form-6-ontario)) through a bookmark;
- fills the official Word form (CA-6-E 2025/11) and attaches it to the web form's upload box;
- produces a PDF of the filled form;
- releases each contract on its own: one Form 6 per contract and anniversary, with a Published mark shared in the Procore company.

It can pull projects, contracts, vendors and holdback from **Procore** (sign in with your Procore account), or run on its own with contracts typed in – see [docs/procore-integration.md](docs/procore-integration.md).

**Offering it to other companies:** see [docs/multi-client-plan.md](docs/multi-client-plan.md).

## Using it with Procore

Needs Node.js 22 or later.

1. Register an app in the [Procore Developer Portal](https://developers.procore.com) with a Data Connector component and user-level authentication. Add the redirect URI `http://localhost:3000/auth/callback`.
2. Copy `.env.example` to `.env` and fill in the client ID and secret (Developer Sandbox credentials go with the sandbox URLs already in the file) and a `SESSION_SECRET`.
3. Start it:
   ```powershell
   npm start
   ```
4. Open `http://localhost:3000` – the landing page – and click **Sign in with Procore**. Choose the company and project at the top of the Contracts page. On the Setup page, enter your own details and drag the bookmark. Then follow the workflow below.

Holdback for each anniversary is the retainage held up to that date, from the last approved subcontractor invoice whose billing period ended on or before it. The Contracts page shows which invoice it came from, and you can override it per contract.

To try the flow without Procore credentials, `npm run dev:fake` runs the app against a fake Procore with TEST data.

## Workflow

Each contract is released on its own, for its current anniversary. On the Contracts page, contracts are grouped by anniversary month, oldest first; anniversaries within ±14 days are highlighted. Per contract, the **Form 6** column shows the holdback at that anniversary and the publication deadline (14 days after it), and:

1. **Review** – preview the filled Form 6 (PDF).
2. **Download PDF** / **Download Word** – the filled form (CA-6-E 2025/11).
3. **Fill ConstructConnect Form** – opens ConstructConnect's Form 6 page; click the **Prefill Form 6** bookmark there, check and submit. Each contract is its own submission.
4. **Published** – tick once it is submitted. Kept per contract and anniversary, in the server's data file (`data/db.json`, under the Procore company) or, without Procore, in the browser.

The owner and lien details are set per project on the Setup page; a contract's Form 6 buttons stay off until they are there.

## Using it without Procore

1. Build the pages (or use the ones already in `dist/`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\build.ps1
   ```
   or, with Node 18+ installed, `npm run build` (same output, any OS).
2. Open `dist/setup.html` in Chrome or Edge. Enter the owner, project and your contact details (saved automatically), and drag the orange **Prefill Form 6** button to the bookmarks bar.
3. Open `dist/contracts.html`, add your contracts (click a vendor's name to edit one), and follow the workflow above. When publishing, the **Prefill Form 6** bookmark fills the web form and attaches the Word form; review, tick the verification box, complete the reCAPTCHA and submit yourself.

Nothing is ever submitted automatically. Without Procore, data is stored in the browser (localStorage) only. With Procore, release tracking, owner and lien details are stored on the server and shared by everyone in the same Procore company.

## Layout

```
src/
  core/
    form6-fields.js   Form 6 field schema: semantic keys <-> web form ids <-> Word field positions
    format.js         dates, money, escaping, downloads
    model.js          Profile / Project / Contract / Release shapes, anniversary cycle, Form 6 values
    local-store.js    async data store on localStorage (+ sample data, migration from the prototype)
    remote-store.js   the same interface backed by the server (Procore mode), and DataSource.pick()
    form-bridge.js    opens Form 6 and exchanges messages with the bookmark (Word attachment)
  documents/
    form6-docx.js     fills the Word template (no libraries)
    form6-pdf.js      draws the filled form as a PDF (no libraries)
  bookmarklet/
    form6-prefill.js  runs on the ConstructConnect page: fills fields, attaches the Word file
  pages/
    base.css          shared styles (Procore orange)
    index.html        landing page (sign in with Procore; where sign-out and signed-out visits land)
    setup.html        your contact details, bookmark install, preview
    contracts.html    contract list; per contract: Form 6 review, PDF, Word, ConstructConnect, Published mark
templates/
  form6-ca-6-e-2025-11.docx   official Word template
server/
  index.js            npm start – serves dist/ and the API
  app.js              routes: Procore sign-in, data API, sessions
  procore/            OAuth, API client (token refresh, rate limits, paging), sync / mapping
  db.js, crypto.js    JSON-file storage, encrypted tokens
test/                 npm test – holdback rule, Procore mapping, end-to-end against a fake Procore
scripts/
  build.ps1           inlines everything into self-contained pages in dist/
  build.mjs           the same build in Node (npm run build)
  dev-fake-procore.mjs  npm run dev:fake – the app against a fake Procore with TEST data
dist/                 built pages – open these
```

## How the pieces fit

```
contracts.html ─Fill ConstructConnect Form─▶ new tab: ConstructConnect Form 6  (#form6once=<values>)
       ▲                                   │ user clicks the bookmark
       │  'form6-prefill-ran' / data        ▼
       └──────── postMessage ─────── bookmark fills the form
       ──── filled .docx (postMessage) ──▶ bookmark attaches it to the upload box
```

A page can't script another website, so the bookmark (running on the ConstructConnect page) does the filling. Values travel in the link's `#fragment` (not sent to the server); the Word file is built on the opening page and handed over with `postMessage`, restricted to `https://canada.constructconnect.com` and to tabs the page opened.

The app works with **semantic keys** (`owner`, `contractor`, `holdbackAmount`, …). Only `form6-fields.js` knows the web form ids (`input_30_31`, …) and Word field positions; the bookmark speaks web form ids, and `Form6Bridge` converts at that boundary.

## Changing things

| To change… | Edit | Then |
|---|---|---|
| Page layout or behaviour | `src/pages/*.html`, `base.css` | run `scripts/build.ps1` |
| Field mapping (web form or Word changed) | `src/core/form6-fields.js` | build |
| The Word template | replace the file in `templates/` (update the name in the pages if it changes); check field positions in `form6-fields.js` | build |
| The bookmark | `src/bookmarklet/form6-prefill.js` – **bump `VERSION`** so the Setup page asks people to drag it again | build |
| Where data comes from | implement the `LocalStore` interface (see `local-store.js`, `remote-store.js`) | build |
| Procore mapping or holdback rule | `server/procore/sync.js`, `Form6Model.holdbackFor` in `model.js` | `npm test`, build |

## Known limits

- The web form and Word field mappings depend on ConstructConnect's form (Gravity Form 30) and the CA-6-E (2025/11) template; if either changes, update `form6-fields.js`.
- The PDF is drawn to match the Word layout; it isn't Word's own export.
- The default payment date (anniversary + 60 days) is a setting, not legal advice – confirm the right timing.
- Without Procore, localStorage is per browser and per computer; use **Export CSV** to keep a copy.
- The server keeps its data in one JSON file (`data/db.json`). That suits one server and a few users.
