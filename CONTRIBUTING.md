# Contributing

Issues and pull requests are welcome. Advantage is a demonstration platform, not a source of real
insurance cover; do not include real customer data, credentials or other sensitive information in
issues, tests or pull requests.

## Development

Use Node.js 24 and npm, then run:

```bash
npm ci
npm run dev
```

Before opening a pull request, run the checks used by CI:

```bash
npm audit --audit-level=high
npm run lint
npm run typecheck
npm test
npm run build
npm run build:server
npx playwright install chromium
npm run test:e2e
```

Keep business logic in `src/domain` pure, route state changes through
`src/state/appReducer.ts`, and add focused tests alongside the existing suites. Do not commit
generated output from `dist/` or `dist-server/`. The end-to-end suite refreshes the screenshots in
`docs/screenshots/`; include those changes only when the UI changed.

## Dependencies

Keep `package.json` versions exact and commit the matching `package-lock.json`. Dependabot checks
npm packages and GitHub Actions weekly. Review major-version updates for compatibility and require
CI and an audit to pass before merging.

## Releasing

For a release, update the version in `package.json` and `package-lock.json`, add a dated entry to
`CHANGELOG.md`, and run the complete CI checks. Commit the changes, create a matching `v`-prefixed
Git tag (for example `v0.2.0`), push it, and publish GitHub Release notes from the changelog.

## Reporting security issues

Do not open a public issue for a vulnerability. Follow the private reporting instructions in
[`SECURITY.md`](SECURITY.md).
