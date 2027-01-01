# Advantage

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)

> Your one stop insurance platform — quote, buy, manage and claim, all in the browser.

[![Deploy to GitHub Pages](https://github.com/charles2ke/Advantage/actions/workflows/deploy.yml/badge.svg)](https://github.com/charles2ke/Advantage/actions/workflows/deploy.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![React](https://img.shields.io/badge/React-19-61dafb.svg)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6.svg)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-8-646cff.svg)](https://vite.dev/)

Advantage is a generic insurance platform that covers the full customer journey in one
application: browse the product catalogue, get an instant quote, buy the policy, manage it and
claim against it. It runs entirely in the browser — no backend, no database and no API keys.
An optional [backend API](#backend-api) applies the same rules on a server for anyone who wants to
keep the data in one place.

**Live site:** <https://charles2ke.github.io/Advantage/>

![Advantage homepage](docs/screenshots/01-home.png)

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Scripts](#scripts)
- [Testing](#testing)
- [Project structure](#project-structure)
- [Architecture](#architecture)
- [Accessibility and UX](#accessibility-and-ux)
- [Integrations](#integrations)
- [Backend API](#backend-api)
- [How the premium is calculated](#how-the-premium-is-calculated)
- [Renewals, cancellations and claims](#renewals-cancellations-and-claims)
- [Deployment](#deployment)
- [Screenshots](#screenshots)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Features

- **Product catalogue** — motor, home, life and travel cover, each with its own rating factors,
  optional extras and excess options (`src/domain/catalog.ts`). Each type of insurance has its own
  colour-coded illustration — a car, a house, a heart and a plane — shown on the product cards,
  the quote page and the policy and saved quote records (`src/components/ProductIcon.tsx`).
- **Quoting** — a three step wizard collects the applicant details, the cover options and the
  answers to the risk questions, and prices the risk live as you type. Returning customers find
  their details filled in from their last quote, with a button to clear them
  (`src/components/QuoteWizard.tsx`).
- **Rating engine** — a deterministic pricing engine that builds the premium from the base rate,
  age and risk loadings, optional coverages, excess, loyalty discount and insurance premium tax,
  and returns a full breakdown (`src/domain/rating.ts`).
- **Policy administration** — quotes are saved for 30 days and can be discarded; expired quotes
  and quotes for products taken off sale are marked and cannot be bought. Accepted quotes are
  issued as 12 month policies. A policy can be renewed in the 30 days before expiry at a price
  worked out again for the new period of cover, or cancelled with a pro rata refund of the unused
  premium. Policies can be searched and filtered by status, and each one has a printable policy
  schedule at `#/policies/<policy number>` (`src/domain/policies.ts`,
  `src/pages/PolicySchedulePage.tsx`).
- **Claims** — claims are validated against the policy (cover period, sum insured), given a
  reference and tracked through submitted → in review → approved/declined → settled. Claims in the
  same period of cover share the sum insured, handlers can add a note to each step, the settlement
  is calculated net of the policy excess and recorded when the claim is paid, and the claims list
  can be filtered by status (`src/domain/claims.ts`).
- **Claim photos and documents** — photos, receipts, invoices and reports (up to 10 files of
  10 MB each) can be added to a claim. They are read in the browser to fill in the empty fields of
  the claim form: the policy number, incident date, description and amount are picked out of text
  files and PDFs, and the date a JPEG photo was taken comes from its EXIF data. Nothing the customer
  has typed is replaced. Scanned PDFs and the text inside photos are not read (there is no OCR), and
  only each file's name, type and size are kept with the claim, as browser storage is too small for
  the files themselves (`src/domain/claimEvidence.ts`).
- **Admin portal** — a setup area at `#/admin` where the platform is named, products are put on or
  taken off sale, the pricing rules (tax, instalment loading, loyalty discount, quote validity) are
  tuned, and the stored data can be backed up to a file, restored from one or cleared
  (`src/pages/AdminPage.tsx`, `src/domain/settings.ts`, `src/state/backup.ts`).
- **Real world integrations** — the platform calls live public services from the browser: postcodes
  are verified against postcodes.io and quote prices can be shown in another currency using the
  European Central Bank reference rates published by Frankfurter (`src/integrations/`).
- **Accessible by default** — a skip link, focus management on validation errors, per page
  document titles and a quote wizard you can step back through (`src/App.tsx`,
  `src/components/ErrorSummary.tsx`).
- **Dark mode** — a light and a dark theme that follow the device setting until a theme is
  chosen with the button in the header; the choice is remembered (`src/theme.ts`).
- **Mobile friendly** — on narrow screens the header, navigation, forms and cards rearrange to fit
  without scrolling sideways, and each page opens at the top, clear of the sticky header.
- **Smooth animations** — pages fade in and cards rise into place, with gentle hover and press
  effects. Animations are switched off for people who ask their device to reduce motion.
- **Persistence** — quotes, policies and claims are stored in the browser's local storage, so the
  platform runs as a static site with no backend. Data saved by earlier versions is checked and
  upgraded when it is loaded, and changes made in one tab appear in the other open tabs. The app
  asks the browser to keep its storage when the device runs low on space, warns on every page when
  a change could not be saved (for example because storage is full) so a backup can be downloaded
  first, and sets aside saved data it cannot read instead of overwriting it (under the
  `advantage.state.v1.unreadable` key). If that copy cannot be made, the original is kept in place
  and saves are blocked. Account creation is blocked while unreadable data remains; **Clear all
  data** explicitly discards it. Policies and claims are looked up through indexes that are
  rebuilt only when the records change (`src/state/storage.ts`, `src/state/AppProvider.tsx`,
  `src/state/selectors.ts`).
- **Account, encryption and passkeys** — an optional account at `#/account` encrypts the quotes,
  policies, claims and settings with AES-256-GCM before they are saved. The data key is random and
  is stored only wrapped: by a key derived from the account password (PBKDF2-SHA-256, 600,000
  iterations) and by a key from each passkey added to the account (the WebAuthn PRF extension,
  through HKDF). The page asks for the password or a passkey before showing anything, and the
  account can be locked or deleted from the account page (`src/state/vault.ts`,
  `src/pages/AccountPage.tsx`, `src/pages/UnlockPage.tsx`).

## Quick start

**Prerequisites:** [Node.js](https://nodejs.org/) 24 (the version used in CI) and npm.

```bash
git clone https://github.com/charles2ke/Advantage.git
cd Advantage
npm install
npm run dev
```

The app is served on <http://localhost:5173>.

First run through the app:

1. Open the home page and pick a product.
2. Complete the three step quote wizard and review the premium breakdown.
3. Accept the quote to issue a policy, then view its schedule, renew it or cancel it on the
   **Policies** page.
4. Submit a claim against the policy on the **Claims** page.
5. Visit `#/admin` to rename the platform, change the pricing rules, or back up, restore or clear
   the stored data.

All data lives in your browser's local storage; clearing site data resets the platform, so download
a backup from the admin portal first if you want to keep it.

## Scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Type check and build the production bundle into `dist/` |
| `npm run preview` | Serve the production build |
| `npm run lint` | Lint the source with oxlint |
| `npm test` | Run the unit and component tests with Vitest |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run test:e2e` | Run the Playwright end to end tests (builds and previews the app) |
| `npm run build:server` | Bundle the backend API into `dist-server/` |
| `npm run start:server` | Start the bundled backend API (see [Backend API](#backend-api)) |

## Testing

- **Unit and component tests** (`tests/`) run on Vitest with Testing Library and jsdom. They cover
  the rating engine, policy and claim lifecycles, settings, the state reducer, persistence and
  backups, the integration clients, the accessibility behaviour (skip link, focus on errors, page
  titles) and the pages that use them. `tests/server.test.ts` starts the backend API on a random
  port and checks its routes, authentication, validation, limits and file store.
- **End to end tests** (`e2e/advantage.spec.ts`) run on Playwright against the production build and
  walk the full journey: quote → policy → claim → admin, plus renewal, cancellation, the policy
  schedule, claim attachments, backup and restore, and syncing between tabs. The screenshots in `docs/screenshots` are
  produced by this suite, so they stay in step with the UI.

Playwright needs its browser once per machine:

```bash
npx playwright install --with-deps chromium
```

CI runs `npm run lint`, `npm test`, `npm run build` and `npm run build:server` on every push to `main` before deploying.

## Project structure

```
src/domain       pure business logic: catalogue, rating, policies, claims, settings, dates, formatting
src/integrations clients for the external services the platform calls
src/state        reducer, selectors, React context provider, local storage persistence, encryption and backups
src/components   reusable UI: quote wizard, premium summary, product card and icon, status badge, confirm panel
src/pages        home, quote, policies, policy schedule, claims, admin, account and unlock pages
src/router.ts    minimal hash router so the app deploys as static files
server           optional backend API: routes, request validation and the file store
tests            Vitest unit and component tests
e2e              Playwright end to end tests (screenshots are written to docs/screenshots)
```

## Architecture

- **Pure domain layer.** Everything in `src/domain` is side effect free: ids are passed in by the
  caller, and timestamps are injectable but default to the current date when omitted, so quoting,
  issuing, renewing and claiming remain easy to test.
- **Single reducer.** Every state change goes through the pure reducer in `src/state/appReducer.ts`;
  `src/state/AppProvider.tsx` wires it to React context, mirrors the state into local storage and
  picks up changes that another tab saves there.
- **Static by design.** A minimal hash router (`src/router.ts`) keeps the app deployable as plain
  files on any static host, including GitHub Pages.
- **Isolated integrations.** External calls are confined to `src/integrations` behind a single
  result contract, so the rest of the app never deals with network failures directly.

## Accessibility and UX

The platform is keyboard and screen reader friendly:

- **Skip to main content.** The first control on every page moves focus straight to `<main>`,
  past the navigation.
- **Announced errors.** Validation problems are collected into a single summary
  (`src/components/ErrorSummary.tsx`) that is announced with `role="alert"` and takes focus, so
  the reason a quote or claim was rejected is never missed.
- **A wizard you can revisit.** The quote wizard shows which step you are on and which are
  complete, and completed steps are buttons that take you back with your answers intact.
- **Honest page titles.** The document title follows the route (`Get a quote — Advantage`), so
  tabs, history and bookmarks stay meaningful.
- **Live feedback.** The price panel updates as you answer, empty states explain what to do next,
  and every status is shown as a labelled badge rather than colour alone.
- **Confirm before acting.** Renewing or cancelling a policy and restoring a backup open an inline
  confirmation that takes focus and shows the new price, the refund or the contents of the backup
  first. Backing out returns focus to the control that opened it, and confirming moves focus to
  the result.
- **Printable schedule.** The policy schedule prints without the site navigation and buttons, so it
  can be printed or saved as a PDF from the browser.

## Integrations

Advantage talks to real, keyless public APIs so the platform works end to end as a static site with
no backend and no secrets to manage.

| Integration | Service | Used for |
| --- | --- | --- |
| Address lookup | [postcodes.io](https://postcodes.io/docs) (Ordnance Survey and ONS open data) | Verifying the postcode in the quote wizard and showing its district and region |
| Exchange rates | [Frankfurter](https://www.frankfurter.app/docs) (European Central Bank reference rates) | Showing the price of a quote in another currency |

Each integration lives in `src/integrations` behind a small contract: the client takes the request
and an optional endpoint, timeout, abort signal and `fetch` implementation, and always resolves to
`{ ok: true, data }` or `{ ok: false, error }`. Network errors, timeouts, error statuses and
unexpected payloads are turned into a readable message, so an outage never blocks a quote, and the
tests stub `fetch` instead of touching the network.

Administrators manage them under **Integrations** in the admin portal: each one can be turned off,
pointed at another https endpoint (for example a proxy of your own) and tested with a live
connection check. The configuration is validated and persisted with the rest of the settings.

Adding another integration means adding its client under `src/integrations` and registering it in
`src/integrations/catalog.ts`; the settings, persistence and admin portal pick it up from there.

## Backend API

`server/` holds an optional HTTP API for the platform, written with Node's built-in modules only
(no extra dependencies). It does not replace the browser app, which still keeps its data in local
storage and does not call the API yet; the API is for running the platform from a server.

- **Same rules as the app.** Every change goes through the reducer in `src/state/appReducer.ts`
  and the domain rules in `src/domain`, so quotes, policies, claims, renewals, cancellations and
  settings behave exactly as they do in the browser. The loyalty discount is worked out by the
  server from the policies in force, never taken from the request.
- **Robust.** Changes are applied one at a time, so concurrent requests never share a reference,
  and each change is written to disk (to a new file that is flushed and renamed over the old one)
  before it is acknowledged; if the write fails the change is not applied and the request gets a
  503. A data file that cannot be read stops the server from starting instead of being
  overwritten. `SIGINT` and `SIGTERM` stop new requests and wait for pending saves.
- **Secure.** Every route that returns customer data or changes anything needs the API token in an
  `Authorization` header as a Bearer token, compared in constant time. Request bodies must be JSON,
  are size limited (64 KB, 640 KB for a backup) and are validated field by field; unknown fields in
  quotes, claims and settings are dropped. Each client (each /64 network for IPv6) is limited to 120 requests a minute, responses carry `no-store`,
  `nosniff`, a `default-src 'none'` Content Security Policy and HSTS, only the configured browser
  origins get CORS headers, slow clients are timed out, and errors never include stack traces. The
  data file is created readable by its owner only.
- **Fast.** The state is held in memory, so reads never touch the disk, and policies and claims are
  looked up through the same indexes as the app (`src/state/selectors.ts`).

Run it with:

```bash
npm run build:server
ADVANTAGE_API_TOKEN=$(openssl rand -hex 32) npm run start:server
```

| Variable | Default | Description |
| --- | --- | --- |
| `ADVANTAGE_API_TOKEN` | — (required) | Secret of at least 32 characters that clients send in the `Authorization` header as a Bearer token |
| `ADVANTAGE_DATA_FILE` | `data/advantage.json` | Where the data is kept |
| `ADVANTAGE_ALLOWED_ORIGINS` | none | Comma separated browser origins allowed to call the API |
| `ADVANTAGE_TRUST_PROXY` | off | Set to `1` behind exactly one reverse proxy that appends the client address to `X-Forwarded-For`; the rate limit then uses the last address in it |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | Address to listen on |

The API serves plain HTTP; put it behind a reverse proxy that terminates TLS before exposing it.

| Method and path | Token | Description |
| --- | --- | --- |
| `GET /api/health` | no | Liveness check |
| `GET /api/products` | no | Products on sale |
| `POST /api/quotes/price` | no | Price a quote without saving it (no loyalty discount) |
| `GET /api/quotes`, `POST /api/quotes` | yes | List quotes with their status, or create a quote |
| `POST /api/quotes/:id/accept`, `DELETE /api/quotes/:id` | yes | Buy a quote, or discard it |
| `GET /api/policies?status=&q=` | yes | List and search policies |
| `GET /api/policies/:policyNumber` | yes | A policy and its claims |
| `POST /api/policies/:policyNumber/renew`, `.../cancel` | yes | Renew or cancel a policy |
| `GET /api/claims?status=`, `POST /api/claims` | yes | List claims (`all`, `open`, `settled`, `declined`), or make a claim |
| `POST /api/claims/:reference/advance` | yes | Move a claim on, with `{ "status", "note" }` |
| `GET /api/settings`, `PUT /api/settings` | yes | Read or replace the platform settings |
| `GET /api/backup`, `POST /api/backup` | yes | Download a backup, or restore one (the same format as the admin portal) |

Errors are returned as `{ "errors": [...] }` with the messages the app shows: 400 for a malformed
request, 401 without a valid token, 404 for an unknown record, 409 when the platform rules refuse a
change (for example a quote bought twice), 413 for a body that is too large, 415 for a body that is
not JSON, 422 for invalid details and 429 when the rate limit is reached.

The API keeps one set of data, like the browser app on one device: anyone with the token can see
and change all of it, and the loyalty discount counts every policy in force. It has no customer
accounts yet.

## How the premium is calculated

1. **Base premium** — the product's flat premium plus a rate per 1,000 of the sum insured.
2. **Risk adjustment** — the age band multiplier and every risk answer multiplier applied to the
   base premium.
3. **Optional cover** — each selected extra adds a percentage of the risk adjusted premium.
4. **Excess** — a lower excess loads the premium, a higher excess discounts it.
5. **Loyalty discount** — 5% for each other policy in force, capped at 15%. Lapsed and cancelled
   policies do not count.
6. **Minimum premium, tax and instalments** — the net premium never falls below the product
   minimum, insurance premium tax of 12% is added, and paying monthly carries a 5% loading.

The tax rate, instalment loading, loyalty discount and quote validity are defaults that an
administrator can change in the admin portal; new quotes and renewals are rated with the saved
settings.

## Renewals, cancellations and claims

- **Quotes** can be bought for 30 days (an administrator can change this) and only while the
  product is on sale. Expired quotes are marked as such and can be discarded or quoted again with
  your details filled in.
- **Renewal** opens 30 days before a policy ends and stays open once it has lapsed. The new 12
  months start when the current cover ends, or on the day of renewal for a lapsed policy, and are
  priced again with the current settings, the policyholder's age on the new start date and the
  other policies in force. A policy saved by an earlier version without its risk answers keeps its
  current premium.
- **Cancellation** ends the cover straight away and refunds the unused days of the premium pro
  rata, so cancelling before the cover starts refunds it in full. No refund is due once a claim has
  been made in the current period of cover, unless that claim was declined.
- **Claims** must be for an incident during the period of cover. All the claims in one period of
  cover share its sum insured, apart from declined claims. The settlement is the amount claimed
  less the excess, and is recorded when the claim is settled.

**Known limitation:** a policy holds one period of cover at a time. Renewing replaces the current
period with the new one straight away, so claims can then only be made for incidents in the new
period, and cancelling before the new period starts refunds its premium in full but nothing for
the rest of the current one.

## Deployment

The app is a static site (hash routing, browser local storage) and is published to GitHub Pages by
the `.github/workflows/deploy.yml` workflow on every push to `main`. To enable it, set
**Settings → Pages → Build and deployment → Source** to **GitHub Actions**.

The source should be **GitHub Actions**. With **Deploy from a branch**, GitHub also publishes the
files on `main` as they are, in a **pages build and deployment** run on every push. That unbuilt
copy is a blank page: its `index.html` loads `/src/main.tsx`, which only the dev server can serve.
The workflow still works with a branch source: it warns about the setting, waits for the
**pages build and deployment** runs to finish and then deploys the built app, so the app is
published last. The site is still blank for about a minute after each push until then, so change
the source to **GitHub Actions** to avoid that.

The workflow builds with `BASE_PATH=/<repository name>/` so the assets resolve under the project
page URL. Locally `npm run build` defaults to a base of `/`; set `BASE_PATH` for both the build and
the preview to reproduce the deployed site at <http://localhost:4173/Advantage/>:

```bash
BASE_PATH=/Advantage/ npm run build && BASE_PATH=/Advantage/ npm run preview
```

Any other static host works too: build the app and serve the contents of `dist/`.

## Screenshots

| Quote details | Quote result |
| --- | --- |
| ![Quote details](docs/screenshots/02-quote-details.png) | ![Quote result](docs/screenshots/03-quote-result.png) |

| Policies | Claim submitted |
| --- | --- |
| ![Policies](docs/screenshots/04-policies.png) | ![Claim submitted](docs/screenshots/05-claim-submitted.png) |

| Claim settled | Admin portal |
| --- | --- |
| ![Claim settled](docs/screenshots/06-claim-settled.png) | ![Admin portal](docs/screenshots/07-admin.png) |

| Quote with a converted price | Integrations in the admin portal |
| --- | --- |
| ![Converted price](docs/screenshots/08-integrations.png) | ![Admin integrations](docs/screenshots/09-admin-integrations.png) |

| Policy schedule | Renewal at the new price |
| --- | --- |
| ![Policy schedule](docs/screenshots/10-policy-schedule.png) | ![Renewal](docs/screenshots/11-renewal.png) |

| Cancellation with a refund | Claims filtered by status |
| --- | --- |
| ![Cancellation](docs/screenshots/12-cancellation.png) | ![Claims filtered by status](docs/screenshots/13-claims-filter.png) |

| Backup and restore | Details filled in for a returning customer |
| --- | --- |
| ![Backup and restore](docs/screenshots/14-backup-restore.png) | ![Returning customer](docs/screenshots/15-quote-prefill.png) |

| Claim filled in from its documents | Warning when a change cannot be saved |
| --- | --- |
| ![Claim filled in from its documents](docs/screenshots/16-claim-attachments.png) | ![Warning when a change cannot be saved](docs/screenshots/19-save-warning.png) |

| Dark mode | On a phone |
| --- | --- |
| ![Dark mode](docs/screenshots/17-dark-mode.png) | ![On a phone](docs/screenshots/18-mobile.png) |

| Creating an account | Unlocking the encrypted data |
| --- | --- |
| ![Creating an account](docs/screenshots/20-account.png) | ![Unlocking the encrypted data](docs/screenshots/21-unlock.png) |

| Account with a passkey | |
| --- | --- |
| ![Account with a passkey](docs/screenshots/22-passkeys.png) | |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development, verification and release instructions.

## Security

Advantage stores everything in your browser and calls only public, keyless APIs, so there are no
credentials to manage. Stored data is validated field by field whenever it is loaded or restored,
and claim attachments are never stored, only their name, type and size. The built site sets a
Content Security Policy (`vite.config.ts`) that only lets the site's own scripts and styles run, so
injected markup cannot run code that reads the stored data.

Until an account is created the data is stored unencrypted, so anyone who can use this browser
profile can see it. Creating an account at `#/account` encrypts it (see
[Features](#features)); the unencrypted copy is then removed. The decrypted data and its key are
kept in memory only, so the data is locked again when the page is reloaded or **Lock now** succeeds.
Locking waits for pending saves; if saving fails, download a backup or explicitly discard the
unsaved changes before locking. Know the limits:

- The account lives in this browser only. There is no server, so a forgotten password cannot be
  reset; without it or a passkey the data cannot be recovered. The password cannot be changed yet.
- Passkeys need a browser and passkey provider that support the WebAuthn PRF extension, and work
  only on a domain name (for example `localhost`), not an IP address.
- The account name (shown on the unlock page), the theme choice and backup files are not
  encrypted. Keep downloaded backups somewhere safe.
- Encryption protects data at rest. While the data is unlocked, code running in the page can read
  it, which is what the Content Security Policy guards against.

Use **Clear all data** in the admin portal, or delete the account, on a shared device. To report a
vulnerability, see [SECURITY.md](SECURITY.md).

## Production readiness and limits

This repository is a demonstration application, not an insurance service. The browser app is a
static single-user application; it has no server-side customer accounts, deployment environments,
or server secrets. Browser storage is device-local and is not a substitute for an operational
customer-data platform.

| Checklist area | Status and scope |
| --- | --- |
| Dependencies and known vulnerabilities | Exact direct versions and a committed lockfile; CI audits on every PR and main push; Dependabot checks npm and Actions weekly. |
| CI and test coverage | PR CI runs lint, type checking, unit/component tests, both builds and Chromium end-to-end tests. Tests cover core quote, policy, claim, persistence, encryption, integration and API paths. |
| Secrets | The static app uses no secrets. The optional API token must be supplied through the deployment environment; never put it in browser code or a committed file. |
| Security | API routes have token authentication, input and body validation, rate limits, timeouts and security headers. Follow the private vulnerability reporting instructions in `SECURITY.md`. |
| Configuration | API environment variables and defaults are documented above. Separate staging/production API infrastructure and secret stores are operator responsibilities; the static demo has no environment-specific backend configuration. |
| Observability | The optional API emits structured request/error logs and has a liveness endpoint. External metrics and error tracking are N/A because this repository does not operate a hosted API or collect telemetry. |
| Release process | Releases use versioned package metadata, `CHANGELOG.md` and annotated `v`-prefixed GitHub releases as described in `CONTRIBUTING.md`. |
| Performance and reliability | The API has request timeouts, rate limits, atomic file replacement and graceful shutdown. A production load target or managed deployment is N/A for this demonstration; operators must load-test their own deployment. |
| Production insurance operations | N/A: no real policies are issued, no payment or claims service is connected, and the platform is not approved for real customer data or insurance decisions. |

## License

Released under the [GNU Affero General Public License v3.0](LICENSE).

---

Advantage is a demonstration platform: no real insurance cover is provided and all data stays in
your browser.
