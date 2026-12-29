# Agent Instructions (`Colorado-Startups/resourzeus`)

Knowstor (`Know + Nestor`, Keeper of Guides & Resources; internal slug `resourzeus`) is the open-source AI-powered Hero Agent (topic-agnostic guides and resource directory engine; [`Colorado-Startups/brand@v6.1.0`](https://github.com/Colorado-Startups/brand/releases/tag/v6.1.0), Decision 154), Atlas Mastery HUD, hybrid Cloudflare Static Assets + `/mcp` starter, and free Linux desktop app.

| Rule | Detail |
| --- | --- |
| Language | Strict erasable TypeScript (`Node >= 24` native strip-types, zero runtime npm deps) + thin Rust Tauri 2 shell |
| Boundary | Zero `$99` pricing, Apple/Microsoft store signing secrets, or commercial copy here (commercial kit lives in `resourzeus-app`) |
| Agent | Devin is the Autonomous Agentic Adaptive Developer: owns routine code, comment, testing and refactoring decisions; escalates only unresolved vision, product, billing, major security/privacy, passkey or irreversible decisions |
| Work tracking | Project cards on Board `#41` are session-sized mini-plans for features, improvements and substantial refactors (outcome, scope, dependencies, testable acceptance); Issues are bounded bugs, errors and quick fixes; consolidate duplicates, keep defects canonical in Issues, delete only confirmed-obsolete items |
| AI clients | Canonical allowlist `AI_CLIENTS` from `@colorado-startups/character-kit/registry` (19 clients in `1.7.0`, plus `isAllowedAiClient` PRC guard); China-hosted / PRC platforms and unlisted providers remain blocked |
| Text hygiene | Plain, direct English (non-blocking); zero personal emails or secrets in git |
| Shipping | Branch from `main`, sign off commits (`git commit -s`), pass CI, independent review at head SHA, squash-merge; never push to `main` |
