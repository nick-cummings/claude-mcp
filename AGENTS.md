# Project instructions

- PR release gates are automated tests and CI only. Do not deploy PRs or add
  manual preview acceptance gates. Manual verification takes place in production
  after an authorized merge and deployment. Keep live smoke tests small.

- Keep the project simple and follow the user's requested functionality.
- Do not add automatic deployment expiration dates, trial windows, scheduled
  shutoffs, or arbitrary workflow and feature limits unless the user requests them.
- Distinguish actual provider/platform constraints from discretionary design
  choices. Document implemented constraints where users configure or encounter them.
- Treat proposed defaults in planning documents as proposals, not permission to
  silently impose new restrictions.
- Keep development access stable across sessions. M0 public probe mode stays
  enabled until the operator explicitly changes its configuration and redeploys.
- Accept ordinary file inputs without requiring test markers. Fixture markers are
  diagnostics; unrelated provider credentials must not disable file inspection.
- Report local, deployed SDK, and native ChatGPT test results separately. Preserve
  dated evidence and do not count SDK success as proof of native file transfer.
