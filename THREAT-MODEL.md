# Threat Model (`Colorado-Startups/knowstor`)

```mermaid
flowchart LR
  YAML["YAML Corpus + Packs"] --> TS["Pure TS Validator (16 Safety Gates)"]
  TS --> CDN["Cloudflare Static Assets (Unlimited $0)"]
  TS --> MCP["Stateless /mcp (Read-Only 2026-07-28)"]
  APP["OSS Desktop App (Tauri 2)"] -->|"Loopback 127.0.0.1 + Token"| BMCP["Local Builder MCP"]
  APP -->|"PKCE & Device Flow"| API["User GitHub & Cloudflare"]
```

| Asset | Threat | Mitigation |
| --- | --- | --- |
| Public YAML Corpus | Prompt injection or URL phishing in descriptions | 16 deterministic safety self-tests block instructions, URLs, bare domains, and emails |
| Edge Static & `/mcp` | Free Tier `100K`/day Worker exhaustion (`429`) and oversized POST bodies | `run_worker_first` scoped strictly to `["/mcp", "/mcp/", "/.well-known/agent-card.json", "/embed/contract.json", "/embed/quest-evidence", "/favicon.ico"]`; `512 KiB` bounded request body cap (`413` via `readBoundedBody`); per-`cf-connecting-ip` `120 req/min` rate limiting (`429` with `retry-after` via `createRateLimiter`); static responses wrapped with `applySecurityHeaders` (`X-Frame-Options: DENY`, strict CSP, `nosniff`, `no-referrer`); static site & JSON served unlimited `$0` from CDN; legacy `resourzeus.coloradostartups.org` web `301`s run as a `$0` Cloudflare Zone Redirect Rule (excluding `/mcp`, `/mcp/`, `/embed/contract.json`, `/embed/quest-evidence`, and `/.well-known/agent-card.json`, which the Worker serves directly with CORS + `Deprecation` + `Link` headers) |
| Quest Evidence Hook | Forged `explore_resources` completion tokens or unauthorized minting | `/embed/quest-evidence` fails closed (`501`) unless signing key and external caller verifier are injected; zero login, password, or Passkey portals inside Knowstor; `v2` `ML-DSA-65` (`site_quest_evidence/v1`) signature verified before payload JSON decode; `16 KiB` body cap and per-IP rate limiting |
| Desktop Builder MCP | Unauthenticated local port access | Binds strictly to `127.0.0.1` with a random per-session bearer token |
| OS Keyring & IPC | Token extraction via WebView | Tokens never leave Rust to WebView IPC; approval UI runs in an isolated window |
