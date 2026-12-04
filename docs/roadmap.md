# Product roadmap

Goal: HoldbackPro handles the whole holdback process, not just the annual release: subcontract completion, deemed completion, substantial performance, notices of non-payment, invoice compliance and holdback cashflow.

Drafted 2026-12-04. The architecture rules in [multi-client-plan.md](multi-client-plan.md) still apply: no new dependencies, one server, one data file until a Phase 3 trigger there is hit. Business rules go into [procore-integration.md](procore-integration.md) only once users (and, for statutory timings, a lawyer) confirm them.

## Core idea: one holdback ledger

Today the app works out one number per contract: holdback held at the anniversary. Every later module needs the same base: per contract, **what was held, what was released and why, what is still owed, and when the next payment is due by law**. Build it once; completion, non-payment and cashflow are views and documents on top of it.

## Phase 0 – Finish the current plan (now → January 2027)

Phases 1a, 1b and 2 of the multi-client plan, unchanged. The first wave of annual releases in January 2027 is the selling moment; nothing below delays it.

## Phase 1 – Holdback Ledger

- Per contract: held to date, released (annual, completion, substantial performance), payable, status (open, release due, released, withheld).
- Read retainage-release invoices from Procore (the sync already flags them) so releases recorded in Procore show here.
- One Holdback page per project: every contract, its next due date and why.

## Phase 2 – Completion

- **Deemed complete:** flag a contract when its remaining value (revised contract amount minus completed to date, both from Procore) is at or below the Act's threshold (lesser of 1% and $5,000 – to confirm). That starts its lien clock.
- **Subcontract completion:** generate the certificate, track its publication date, the 60-day lien period, then holdback payable.
- **Substantial performance:** project level. Generate the certificate or declaration, track publication; finishing holdback for work after it.
- Deadline calendar per contract: lien period end, the window to give notice of non-payment, the date holdback is payable.

## Phase 3 – Notice of Non-Payment of Holdback

- When liens or set-offs exist, generate the notice instead of the release, with the amount withheld and the reason.
- Light lien tracking: record a lien preserved or perfected against a contract; the app blocks the release and offers the notice.
- Covers annual release (refusal instead of Form 6) and completion releases. Same publishing flow as Form 6: Review, Download, ConstructConnect.

## Phase 4 – Holdback Cashflow

- Month-by-month forecast of holdback payable to subs, from the ledger and the Phase 2–3 deadlines.
- For general contractors: holdback receivable from the owner against holdback payable to trades.
- Excel export. No bank or accounting integration.
- A simple version (annual release dates only) can ship right after Phase 1.

## Phase 5 – Invoice Compliance and Prompt Payment

- **Proper invoice check** on each Procore subcontractor invoice: flag missing contents the Act requires.
- **Payment clocks:** owner pays within 28 days of a proper invoice; contractor pays subs within 7 days of being paid; notice of non-payment deadlines (14 days owner, 7 days contractor).
- **Prompt-payment notices of non-payment** with the disputed amount and reasons.
- Last because it is a different job (daily accounts payable, not yearly holdback) and needs more Procore data: prime contract payments received and invoice received dates.

## Why this order

- Phases 1–3 reuse data the app already syncs (commitments, approved invoices) and the Form 6 publishing flow.
- Cashflow is worth most once the dates behind it are reliable.
- Prompt payment is the biggest change in scope and the most likely to need per-client rules.

## Open decisions

1. **Customer:** owners, general contractors, or both? Owners publish Form 6 and substantial performance; general contractors certify subcontract completion and pay trades. Decides which side of each module comes first.
2. **Prompt payment:** in HoldbackPro, or a separate product later?
3. **Write back to Procore:** should a release in the app create a retainage-release invoice or set a custom field? (Open question 5 in procore-integration.md.)
4. **Legal review:** form numbers and timings (60-day lien period, 40-day notice window, deemed-completion threshold) confirmed by a lawyer before they become business rules.
