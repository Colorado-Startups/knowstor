# Architecture

```mermaid
flowchart LR
  YAML["data/resources/**/*.yaml"] --> PARSE["yaml.ts + safety.ts"]
  PACK["taxonomy.json + resourzeus.config.yaml"] --> SCHEMA["schema.ts + locale.ts + atlas.ts"]
  PARSE & SCHEMA --> BUNDLE["bundle.ts -> dist/public/"]
  BUNDLE --> ASSETS["Cloudflare Workers Static Assets"]
  BUNDLE --> WORKER["Stateless /mcp Worker"]
  KIT["@colorado-startups/character-kit<br/>(worker + registry)"] --> WORKER
  WORKER --> CARD["/.well-known/agent-card.json<br/>(A2A v1.0 createAgentCardHandler)"]
  WORKER --> EMBED["/embed/contract.json + /embed/quest-evidence<br/>(Webseidon embed/v1 + explore_resources)"]
  KIT --> CLIENTS["mcp-bundle + Desktop HUD"]
```
