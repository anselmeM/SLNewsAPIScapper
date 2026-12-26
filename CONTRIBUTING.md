# Contributing

Thanks for contributing to the SLNews Scraper API. This repo follows a strict feature-branch + PR workflow — `master` is the deployable branch and Render deploys it automatically.

## How the gate actually works

GitHub **branch protection** is enabled on `master`: changes land through pull requests, the required checks are `lint-and-typecheck`, `test`, and `audit`, and `enforce_admins` is on. Local Husky hooks also run before commit/push, so the feature-branch + PR workflow is enforced both locally and on GitHub:

| Gate                                                                                    | What it enforces                                                                                          |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| GitHub branch protection (`master`)                                                     | Required PR flow and required checks `lint-and-typecheck`, `test`, `audit`; admins cannot bypass           |
| Local Husky hooks (`pre-commit`, `commit-msg`, `pre-push`)                              | Prettier on staged files, Conventional Commits, no direct push to `master`, tests before push             |
| GitHub Actions CI                                                                       | `lint-and-typecheck`, `test` (coverage thresholds), `integration`, `build`, `docker` (PRs), `audit` on PR |
| PR discipline                                                                           | Every change lands on `master` through a reviewed, squash-merged PR                                       |
| Render `autoDeployTrigger: checksPass`                                                  | `master` deploys only after the GitHub checks for that commit pass                                        |

The feature-branch + PR workflow is therefore mandatory, not optional. Do not push to `master` directly and do not bypass the hooks with `--no-verify` except in a documented emergency.

## Setup

```bash
npm install              # runs prisma generate + husky (hooks)
npm test                 # vitest run (unit suite — database-free)
npm run test:coverage    # unit suite + enforced coverage thresholds (what CI runs)
npm run typecheck        # tsc --noEmit
npm run lint             # oxlint + prettier --check on src/
```

Requires Node.js **>= 22.12** (`.nvmrc` pins Node 22). For a local database, copy `.env.example` to `.env` and apply the committed migration with `npm run db:migrate:deploy` (or `npm run db:push` for a throwaway DB).

The entrypoints validate the environment at startup: `DATABASE_URL` is required, `PORT`/`NODE_ENV` must be valid, and a production HTTP server needs `API_KEY` or `BETTER_AUTH_URL` (missing/invalid values exit `1` before listening; malformed numeric tunables only warn). The scrape worker (`npm run scrape`) and `--scrape-only` validate without requiring API credentials. Request-time auth fails closed.

`npm test` is deliberately database-free (every Prisma call is mocked). The separate real-Postgres integration suite (`npm run test:integration`) validates migrations and real SQL paths and runs in CI's `integration` job; to run it locally, point `DATABASE_URL` at a **disposable** database (it truncates tables), apply migrations, then run the suite:

```bash
export DATABASE_URL="postgresql://postgres@localhost:5432/slnews_test"
npx prisma migrate deploy
npm run test:integration
```

Without `DATABASE_URL` the integration suite skips cleanly (exit 0), so unit runs never require a database.

Hooks are active after install: pre-commit (formats staged files), commit-msg (enforces Conventional Commits), pre-push (blocks direct pushes to `master` + runs the test suite).

## Making a change

1. Start from a fresh `master`:
   ```bash
   git switch master && git pull
   ```
2. Create a branch: `git switch -c <type>/<desc>` — types: `feat` `fix`
   `refactor` `perf` `test` `docs` `ci` `chore` `security` `revert`.
3. Commit atomically with Conventional Commits (subject ≤ 72 chars; explain WHY
   in the body).
4. Run local checks: `npm run lint && npm run typecheck && npm run test:coverage`
   (the coverage run mirrors CI's thresholds; `npm test` is the fast database-free equivalent).
5. Push the branch and open a PR (see template). Wait for CI, then merge with
   **squash** and delete the branch.

## PR checklist

- [ ] Conventional Commits, atomic changes
- [ ] Local checks pass (`npm run lint`, `npm run typecheck`, `npm run test:coverage`)
- [ ] Coverage stays above the thresholds (lines 90 / statements 89 / functions 92 / branches 83)
- [ ] CI green: `lint-and-typecheck`, `test`, `integration`, `build`, `docker` (PRs), `audit`
- [ ] No secrets/PII or debug leftovers
- [ ] Tests added/updated for changed behavior
- [ ] Docs updated if workflow/API/env changed
- [ ] PR < ~400 lines; description explains WHY

## Notes

- Full workflow details: `docs/GIT-WORKFLOW.md`.
- Standing rules for AI agents: `AGENTS.md`.
- API contract notes (v1 = metadata only; legacy `/api` = full text): `AGENTS.md`.
- Lint = **oxlint + Prettier** (ESLint cannot run under TypeScript 7; see `README.md`).
- GitHub Actions are pinned to full commit SHAs and kept current by Dependabot (weekly, `github-actions` ecosystem) — do not revert them to floating tags.
- Licensed under the MIT License — see `LICENSE`.
