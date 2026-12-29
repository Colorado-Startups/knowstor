# Dual MCP & Verification

| Surface | Transport | Tools | Verification |
| --- | --- | --- | --- |
| **Public `/mcp`** | Stateless Streamable HTTP (`DUAL_SPEC_PROTOCOL_VERSIONS`, `512 KiB` cap `413`, `120 req/min` per-IP limit `429` via `@colorado-startups/character-kit/worker`) | `search_resources`, `guided_path`, `by_category`, `by_region`, `resource_details`, `directory_coverage` | `server.json` Cosign OIDC, `.claude-plugin/`, 19-client `@colorado-startups/character-kit/registry` (`^1.7.0`, PRC platforms blocked) Setup ZIP, [Evals Harness](Evals-Harness.md) |
| **Local Builder MCP** | CLI `stdio` + loopback `127.0.0.1` | `inspect_atlas_gaps`, `propose_resource`, `run_harvester`, `audit_freshness`, `stage_pr`, `sync_mcp_clients` | JSON-RPC conformance + click-approved PR staging |
