# Security Policy

## Reporting a vulnerability

Please report security issues privately using [GitHub Private Vulnerability Reporting](https://github.com/jacks3tr/GHtoGL/security/advisories/new) rather than opening a public issue.

## Security model

- **Git and API credentials (`mirror.sh`):** Tokens are passed to `git` via `GIT_CONFIG_*` environment variables and to `curl` via temporary header files created with `umask 077`. They are never written into remote URLs, process arguments, or `.git/config`.
- **Settings page (`docs/`):** The page consists of static client-side files with no backend. Its Content Security Policy restricts `connect-src` to `https://api.github.com` and `https://gitlab.com` and restricts `script-src` to `'self'`. Repository secrets are sealed in the browser using libsodium-compatible `crypto_box_seal` (`docs/seal.js` with vendored `tweetnacl` and `blakejs`) before transmission to GitHub.
- **Token scope trade-off:** One-click setup uses a broad fine-grained GitHub PAT (`Contents`, `Workflows`, `Secrets`, `Actions`, and `Administration` write across all repositories; `Administration` write includes repository settings and deletion). "Keep me signed in on this device" is off by default; enabling it stores the GitHub token in browser `localStorage` scoped to the hosting origin.
- **Least-privilege option:** For minimal permissions, follow the manual setup in [README.md](README.md), use a read-only `Contents` PAT for `GH_MIRROR_TOKEN`, and pin `uses: jacks3tr/GHtoGL@<commit-sha>` in your workflow instead of `@v1`.
