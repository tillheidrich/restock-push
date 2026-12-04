# restock-push

**Get a phone notification the moment a hard-to-get product is back in stock, through Home Assistant. You still buy it yourself.**

A small self-hosted service for a VPS or NAS. It watches product pages and public restock channels, decides whether a restock matters to you (right product, under budget), and fires a Home Assistant webhook. Home Assistant turns that into an iOS/Android push. Tapping the push opens the retailer's product page.

It was built during the PS5 Digital Edition shortage in late 2026. It is product-agnostic: anything with a product page or a public restock channel works (GPUs, consoles, limited sneakers, concert merch).

> **What this is not.** No auto add-to-cart, no auto-checkout, no CAPTCHA, queue or bot-protection bypass, no proxies, no private retailer APIs. When a source blocks or challenges the service, it stops that source and tells you. The service gets you to the product page a few seconds early; the purchase decision and the click stay with a human.

---

## How it works

```
 ┌──────────────┐   ┌──────────────┐
 │ Product page │   │ Public       │
 │ adapters     │   │ restock      │
 │ (JSON-LD …)  │   │ channel relay│
 └──────┬───────┘   └──────┬───────┘
        │ observation      │ post
        ▼                  ▼
 ┌─────────────────────────────────┐
 │ State machine + price rules     │  SQLite: observations,
 │ dedup · re-arm · stop-on-block  │  events, latency
 └──────────────┬──────────────────┘
                │ alert (title, text, url, level, tag)
                ▼
 ┌─────────────────────────────────┐
 │ Push hub (parallel)             │
 │  • Home Assistant webhook       │
 │  • ntfy (optional)              │
 └──────────────┬──────────────────┘
                ▼
     HA automation → notify.mobile_app_<your_phone>
                ▼
        Tap → retailer product page
```

### 1. Sources

Each source is one product at one shop, with its own adapter, interval and expected condition (new or refurbished).

**Product page adapter (JSON-LD).** Most shops embed schema.org `Product` data. The adapter reads `offers.availability`, `price`, `priceCurrency` and `seller.name`, and maps them to a state:

| State | Meaning |
|---|---|
| `UNKNOWN` | not checked yet |
| `UNAVAILABLE` | shop says sold out |
| `LISTED_ONLY` | page exists, no buyable offer |
| `AVAILABLE_SIGNAL` | an indirect signal says available (for example a "sold out" text disappeared), not confirmed by the shop |
| `SHOP_AVAILABLE` | the shop's own data says buyable |
| `ERROR` | fetch or parse failed |

The push says which kind of "available" it is. A signal is not a confirmation.

**Restock channel relay.** Many restock trackers post to public Telegram channels. The relay reads one channel in two ways, in parallel:

- **Web preview** (`https://t.me/s/<channel>?after=<last_id>`). No account, about 20 KB per request, only new posts. Polls every 15 s, or every 60 s as a safety net while the live path is connected.
- **Live (optional).** An MTProto client with your own Telegram session receives new posts as push, with no polling gap. The service only processes that one channel (Telegram delivers updates for the whole account; everything else is dropped in code). It never sends anything and never marks anything as read.

Every post ID is processed exactly once, whichever path delivers it first. The parser keeps only posts that match your filter (model, country/shop list, price ceiling). If a post contains a tracker shortlink, the service resolves it **once without following it** and builds the direct retailer URL from the target. Your push then opens the shop, not the tracker's redirect.

### 2. Polite fetching

- Minimum interval per source (default 30 s), plus ±20 % jitter, so requests don't land on the same second.
- Sources that share a URL share one response for 25 s instead of fetching the page twice.
- Never two requests to the same source at once.
- Errors back off exponentially (interval × 2ⁿ, capped at 30 min), and `Retry-After` is honoured.
- One fixed, honest User-Agent (`USER_AGENT_CONTACT` can only append a contact URL or e-mail). Respect each shop's terms and `robots.txt`. If a shop's terms forbid automated monitoring, don't add it.
- `Retry-After` is honoured but capped at 30 min, like every other delay.

### 3. Stop-on-block

When a source answers with a bot challenge (`cf-mitigated: challenge` or a challenge page instead of the expected content), `401`/`403`, `429`, or a redirect to a foreign host, the service:

1. marks the source as **blocked** in the database,
2. sends you an "ops" notification ("source stopped: <shop>, reason …"),
3. never retries that source until you reset it by hand in the dashboard.

This applies to product pages, the Telegram web preview and the tracker's shortlink host alike (a blocked shortlink host only switches off link resolution; pushes then open the channel post). There is no circumvention code path. A blocked source stays blocked.

### 4. State machine and dedup

- An alert fires when a source **enters** an available state and its alert key (`source | available | total price`) differs from the last alert.
- The source re-arms only after a confirmed `UNAVAILABLE` / `LISTED_ONLY`. Errors and timeouts never re-arm it, so a flaky shop can't spam you.
- The decision and the state update run synchronously, with no `await` in between, so two parallel observations can't alert twice.
- If two paths report the same shop, they use the same notification `tag`. On the phone the second push replaces the first instead of stacking.
- The relay additionally drops the same shop + product + price within 90 s.

### 5. Price rules

Everything is compared as **total price including shipping**.

| Rule | Default | Effect |
|---|---|---|
| `MAX_PRICE_EUR` | 650 | above this: no alert at all |
| budget new / refurbished | max / new (e.g. 600 / 450) | above budget but under max: quiet "over budget" hint, can be turned off |
| `DEAL_PRICE_EUR` | 500 | at or below: "deal" level (critical push) |
| plausibility floor | 150 | lower prices are treated as parser errors or accessories and ignored |
| product filter | per source | wrong variant (disc instead of digital, Pro, bundles you excluded) → ignored |

Unknown shipping is written into the push text. An unknown price is never treated as fine: it could be above your ceiling, so it only produces a quiet hint.

### 6. Push

The service calls **one Home Assistant webhook**. It holds no long-lived HA token, so it can trigger exactly that automation and nothing else in your house. Payload:

```json
{ "title": "…", "message": "…", "url": "https://shop/…", "level": "deal|normal|hint|ops|test", "tag": "shop-<name>" }
```

ntfy can run in parallel for comparison. The push hub sends to all channels at once and counts the first acceptance.

### 7. Latency measurement

Each check stores `request_start`, `response_received` and `parsed`. Each alert stores `state_changed`, `push_requested` and `push_accepted`, plus detection-to-push in ms. The dashboard shows p50/p95. "Push accepted" means the webhook returned 2xx, **not** that your phone showed it. The real restock start is unknown and is not estimated.

### 8. Safety switches

- `SHADOW_MODE=true`: everything runs and is logged, but no push is sent. Start with this for 24 h.
- `MONITOR_ENABLED=false`: nothing is fetched.
- Dashboard **Stop** button.
- Dashboard **Purchase confirmed** button: stops everything permanently. You got what you wanted, so the bot goes quiet.

---

## Home Assistant setup

Create one automation. Treat the webhook ID like a password: long, random, never posted anywhere.

```yaml
alias: Restock alert
id: restock_alert
mode: queued
triggers:
  - trigger: webhook
    webhook_id: !secret restock_webhook_id   # long random string
    allowed_methods: [POST]
    local_only: false   # needed if the service runs outside your LAN (e.g. via Nabu Casa)
actions:
  - action: notify.mobile_app_your_phone   # ONLY this device
    data:
      title: "{{ trigger.json.title }}"
      message: "{{ trigger.json.message }}"
      data:
        url: "{{ trigger.json.url }}"   # tap opens the product page
        tag: "{{ trigger.json.tag }}"   # same shop replaces the old push
        push:
          interruption-level: >-
            {{ 'critical' if trigger.json.level == 'deal' else 'time-sensitive' }}
          sound:
            name: default
            critical: "{{ 1 if trigger.json.level == 'deal' else 0 }}"
            volume: 1.0
```

Webhook URL for the service: `https://<your-ha-host>/api/webhook/<webhook_id>`.

**Keep it to yourself in a shared household:**

- Use the device-specific `notify.mobile_app_<device>` action, never `notify.notify` or a group.
- Automation runs appear in the logbook for every HA user. Exclude it if you want:
  ```yaml
  logbook:
    exclude:
      entities:
        - automation.restock_alert
  ```
- `critical` needs critical alerts allowed for the Companion app in iOS. Otherwise use `time-sensitive` for both levels.

**Test on the real phone before you rely on it.** Check whether the tap opens Safari or an in-app browser, and whether you are still logged in at the shop there. Check delivery on lock screen, Wi-Fi vs. mobile data, and with a Focus mode on.

---

## Running it

- **Where:** any small VPS or NAS with Docker. Measured: about 50 MB RSS without the Telegram live path, about 85 MB with the Telegram client loaded (Node.js 22, at startup).
- **Container:** the Dockerfile runs the test suite during the build. Mount a volume at `/data` (SQLite and the optional Telegram session).
- **No public port.** The dashboard is behind Basic Auth (`ADMIN_TOKEN`, min. 32 chars). Reach it through an SSH tunnel:
  `ssh -L 8080:<container-ip>:8080 you@your-server`, then open `http://localhost:8080`.
- **Health check:** `GET /health/ready`.
- **Secrets** (`HA_WEBHOOK_URL`, `ADMIN_TOKEN`, Telegram API ID/hash) only as environment variables of your deploy tool or from a password manager. Never in the repo.

### Configuration

All settings are environment variables; `.env.example` lists every one with a comment. The important ones:

| Variable | Default | Meaning |
|---|---|---|
| `SHADOW_MODE` | `false` | `true` = log everything, push nothing. Start with this. |
| `MAX_PRICE_EUR` / `DEAL_PRICE_EUR` | 650 / 500 | hard ceiling / deal level (totals incl. shipping) |
| `BUDGET_NEW_EUR` / `BUDGET_REFURB_EUR` | max / new | budgets; above budget but under max = quiet hint |
| `MIN_INTERVAL_SEC` | 30 | per-source floor, never below 10 |
| `SOURCES_ENABLE` / `SOURCES_DISABLE` | – | comma-separated IDs, override `sources.json` |
| `RELAY_ENABLED` / `RELAY_CHANNEL` | off | public Telegram channel to read |
| `RELAY_PUSH` | `true` | `false` = only log posts for timing comparison |
| `TG_API_ID` / `TG_API_HASH` | – | optional live path, then `npm run tg-login` once |
| `HA_WEBHOOK_URL` | – | Home Assistant webhook (https) |
| `NTFY_URL` / `NTFY_TOKEN` | – | optional second channel |
| `ADMIN_TOKEN` | – | dashboard password (≥ 32 chars); empty = no dashboard |
| `LOCALE` / `TZ_DISPLAY` | `en-GB` / `Europe/Berlin` | formatting of prices and times in the push |
| `USER_AGENT_CONTACT` | – | optional contact appended to the fixed User-Agent |

Sources and relay rules live in `config/sources.json`. Everything product- or tracker-specific is configuration, not code:

```json
{
  "sources": [
    {
      "id": "example-shop-console",
      "merchant": "Example Shop",
      "model": "Game Console Digital Edition",
      "condition": "new",
      "adapter": "jsonld",
      "url": "https://shop.example/product/game-console-digital-1234567.html",
      "buyUrl": "https://shop.example/product/game-console-digital-1234567.html",
      "include": ["console"],
      "exclude": ["\\bpro\\b", "controller(?!.*bundle)"],
      "sellerPattern": "example shop",
      "shippingEur": 0,
      "intervalSec": 30,
      "enabled": true
    }
  ],
  "relay": {
    "include": ["console"],
    "exclude": ["\\bpro\\b"],
    "restockPattern": "back in stock|wieder verfügbar",
    "soldOutPattern": "sold out|ausverkauft",
    "shopPattern": "Shop:\\s*([A-Za-z0-9 ._-]+)",
    "allowedShopTlds": ["de"],
    "shopNames": { "exampleshop": "Example Shop" },
    "shortlinkPattern": "^https://short\\.example/[A-Za-z0-9_-]{3,32}$",
    "linkRules": [
      { "match": "^https://tracker\\.example/p/exampleshop/de/(\\d{5,9})/?$", "url": "https://shop.example/product/-$1.html" }
    ],
    "allowedLinkHosts": ["shop.example"]
  }
}
```

- `include` / `exclude` are case-insensitive regexes on the product title. All `include` must match, no `exclude` may match. A post without a readable title fails when `include` is set.
- Set your own `restockPattern` / `soldOutPattern` for the channel you follow. Sold-out wording always wins.
- The fetch allowlist is built from the source URLs, plus `t.me` and the shortlink host when the relay is on. Nothing else is ever requested.
- `linkRules` turn a tracker's redirect target into a direct shop link. The result must be on `allowedLinkHosts`, otherwise the push opens the channel post instead.

**Telegram live session warning:** the session file gives full access to that Telegram account. It is stored with mode `0600` in `/data`. Turn on two-step verification, and log the session out under *Settings → Devices* when you're done.

---

## What we learned (one real run, Germany, Dec 2026)

- Restocks at big retailers sometimes last **about one minute**. Polling a product page every few minutes is useless. A restock channel plus a fast push path is what matters.
- In the best case, our own source fired in the **same second** the tracker channel posted. Our push reached the phone **about 16 s before** the tracker channel's own Telegram notification.
- The Telegram web preview is not a live feed. Posts sometimes showed up minutes late. The live MTProto path was far faster, with the web preview as a fallback.
- Large retailers sit behind bot protection. From a datacenter IP the first request already got a challenge. Stop-on-block meant those sources simply turned off, as intended.
- The tap on the push opens the product page, but **a cart is not a reservation**. Being logged in at the shop and having the payment method ready mattered more than shaving off another second.
- Once you've bought one, press **Purchase confirmed**. Don't leave a bot running for nothing.

One run, one person, one product. Treat these numbers as anecdotes, not benchmarks.

---

## Development

```bash
npm ci
npm test        # adapters, rules, monitor, relay, security, dashboard, review regressions (75 tests)
npm run typecheck
```

Stack: TypeScript, Node.js ≥ 22.13 (the Docker image uses 24), `node:sqlite`, no framework. CI runs `npm audit`, typecheck, tests and gitleaks.

The only third-party runtime code is the optional Telegram client [GramJS](https://github.com/gram-js/gramjs) (`telegram` on npm, pinned to an exact version, loaded only when `TG_API_ID`/`TG_API_HASH` are set). It brings about 20 transitive packages; review them if you use the live path, because it handles a full-access session.

Most shops work with the built-in `jsonld` adapter. A shop without JSON-LD needs its own adapter (`(response, source, now) → observation`) plus fixtures. A new adapter must:

- read only public pages the shop's terms allow you to monitor,
- report `blocked` on challenges instead of working around them,
- come with fixture tests for available, sold out, wrong product and challenge.

## Responsible use

Use this to buy **one** product for yourself at retail price. Respect purchase limits. Don't run it against shops that forbid automated access. Don't resell alerts. PRs that add checkout automation, CAPTCHA solving, proxy rotation or private API access will be closed.

## License

MIT
