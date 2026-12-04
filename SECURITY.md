# Security

## Reporting

Please report vulnerabilities privately via GitHub's "Report a vulnerability" (Security tab), not as a public issue.

## Design

restock-push is a single-user tool. It has no user accounts and is not meant to be exposed to the internet.

| Area | Rule |
|---|---|
| Outbound requests | Only `https` to hosts on an allowlist built from `sources.json` (plus `t.me` and the configured shortlink host when the relay is on). Every redirect hop is re-checked. No custom ports, no credentials in URLs, 4 MB response cap, hard timeout. Resolved IPs are not checked (hosts come from the owner's own config). |
| Bot protection | Challenges, 401/403/429 and foreign redirects stop the source permanently until a human re-enables it. There is no circumvention code. |
| Home Assistant | The service only knows one webhook URL, never a long-lived token. Treat the webhook ID like a password. |
| Dashboard | Disabled unless `ADMIN_TOKEN` (≥ 32 chars) is set. Basic Auth with constant-time comparison, strict CSP, cross-site POSTs rejected. Do not publish the port; use an SSH tunnel. |
| Telegram session | Optional. Stored as a `0600` file in the data volume, never logged. It grants full access to that Telegram account: enable two-step verification and log it out when you're done. |
| Third-party content | Shop pages and channel posts are parsed as text/JSON only, HTML is escaped in the dashboard, and push links are limited to `allowedLinkHosts`. |
| Secrets | Only via environment variables. `.env`, sessions and databases are git-ignored; CI runs gitleaks. |
| Supply chain | Lockfile + `npm ci --ignore-scripts`, `npm audit` in CI. GitHub actions are pinned to commit SHAs; the gitleaks image and the Node base image are pinned by tag only (pin digests for your own deployment). The only third-party runtime code is the optional Telegram client GramJS (`telegram`, exact version, ~20 transitive packages), loaded lazily and only when the live path is configured. |

## Out of scope by design

Auto add-to-cart, checkout, CAPTCHA solving, proxy rotation, private retailer APIs.
