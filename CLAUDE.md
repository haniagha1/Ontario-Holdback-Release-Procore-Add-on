# HoldbackPro – Procore add-on – notes for agents

Procore-connected tool for annual holdback releases (Ontario Form 6), offered to Procore companies. **Read [docs/multi-client-plan.md](docs/multi-client-plan.md) first**: it is the roadmap, and it says to keep the architecture simple until a few clients sign up.

## Commands
- `npm run build` – build `src/pages/*.html` into self-contained `dist/` pages (run after every page change)
- `npm test` – all tests, including end to end against a fake Procore
- `npm run dev:fake` – the app against a fake Procore with TEST data (port 3000, or the next free one)
- `npm start` – build, then the real server against Procore (reads `.env`)

## Rules of thumb
- No npm dependencies, no front-end framework. Node 22+, plain HTML pages with inlined scripts.
- Every API route checks permission on the server (`currentUser` / `editor` / `admin` in `server/app.js`); pages only hide buttons.
- Procore calls go through `clientFor(user)` with the signed-in person's own token. Look endpoints up with the Procore docs tool.
- After changing `server/`, restart the server; after changing `src/`, rebuild `dist/`.
- Node needs `--use-system-ca` on this machine for Procore HTTPS calls.
- UI: minimal text (no explainers or hints), Title Case headings, explicit Save buttons, Review/Download buttons.
- Business rules confirmed by the users live in `docs/procore-integration.md`; ask before inventing one.
