# CLAUDE.md

Guidance for Claude Code in this repository.

## Secret scanning

No secret value goes into git. This repository is public: anything pushed, a closed PR included, stays readable.

- **PR check:** `.github/workflows/secret-scan.yml` runs gitleaks on every pull request over the lines the PR's
  commits add (older history is not scanned, so values still in history do not fail it). Values are redacted in the
  log. A failure means a secret is in the branch: remove it from the branch history (rewrite the PR branch) and tell
  the owner, because a pushed value counts as leaked and needs rotating.
- **Pre-commit hook (opt-in per clone):** the same scan on staged changes. Install once per clone, from the repo root:
  `ln -sf "$(git rev-parse --show-toplevel)/tools/secret-scan/pre-commit" "$(git rev-parse --git-path hooks)/pre-commit"`
  (needs `brew install gitleaks`, 8.30 or later). Run it by hand on demand: `tools/secret-scan/pre-commit`.
- **Allowlist:** `.gitleaks.toml`, the same in every Viraly repo. It covers only values public by design (Sentry DSN;
  the SPA's Mapbox `pk.` token, Dropbox app key, Google browser key and Unsplash access key), each with its reason.
  The PR check reads it from the base branch, so a change to it takes effect after merge. A false positive elsewhere
  (a test fixture, an example in a doc): put `gitleaks:allow` at the end of that line, with a reason.
