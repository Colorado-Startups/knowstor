import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRateLimiter } from "@colorado-startups/character-kit/worker";
import worker, { createWorkerFetch, type WorkerEnv } from "../src/index.ts";
import {
  DEFAULT_ALLOWED_PARENTS,
  DEFAULT_PUBLIC_ORIGIN,
  EMBED_CONTRACT_PATH,
  EMBED_CONTRACT_VERSION,
  QUEST_HOOK_CONTRACT_VERSION,
} from "../src/contracts.ts";
import { DEFAULT_MCP_MAX_BODY_BYTES, PUBLIC_MCP_TOOLS, type DirectoryAssetBundle } from "../src/mcp.ts";
import {
  buildExploreResourcesEvidence,
  DEFAULT_MAX_EVIDENCE_BYTES,
  EXPLORE_RESOURCES_QUEST_ID,
  isMlDsa65Supported,
  ML_DSA_65_ALGORITHM,
  ML_DSA_65_SIGNATURE_BYTES,
  QUEST_EVIDENCE_PATH,
  QUEST_EVIDENCE_TOKEN_TYPE,
  QUEST_EVIDENCE_TOKEN_VERSION,
  RESOURZEUS_EVIDENCE_ISSUER,
  signExploreResourcesEvidence,
  verifyExploreResourcesEvidence,
} from "../src/quest-evidence.ts";
import { buildDirectory } from "../../packages/core/bundle.ts";
import { main as cliMain } from "../../packages/core/cli.ts";

function createTestEnv(pubDir: string): { env: WorkerEnv; getFetchCount: () => number } {
  let fetchCount = 0;
  const env: WorkerEnv = {
    ASSETS: {
      async fetch(input: Request | string | URL): Promise<Response> {
        fetchCount += 1;
        const url = input instanceof Request ? new URL(input.url) : new URL(String(input), "https://demo.example");
        const clean = url.pathname === "/" ? "/index.html" : url.pathname;
        const target = path.join(pubDir, clean.replace(/^\/+/, ""));
        if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          return new Response("Not found", { status: 404 });
        }
        const ext = path.extname(target);
        const type = ext === ".json" ? "application/json" : ext === ".html" ? "text/html" : "text/plain";
        return new Response(fs.readFileSync(target, "utf8"), { status: 200, headers: { "content-type": type } });
      },
    },
  };
  return { env, getFetchCount: () => fetchCount };
}

describe("worker/src/mcp & index", () => {
  it("negotiates MCP versions, sets telemetry headers, and executes all 6 tools plus founder_path alias", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-"));
    try {
      await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "Worker Demo"]);
      fs.mkdirSync(path.join(tmp, "data", "resources", "idea"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "data", "resources", "idea", "zebra-idea.yaml"),
        [
          "id: zebra-idea",
          'name: "Zebra Idea Clinic"',
          'url: "https://example.org/idea"',
          "stage: idea",
          "substage: validate",
          "city: Boulder",
          "type: service-provider",
          'description: "Early stage validation clinic for founders."',
          "tags:",
          '  - "starter"',
          "source: first-party",
          "status: active",
          'last_checked: "2026-12-12"',
          "",
        ].join("\n"),
        "utf8",
      );
      const buildRes = buildDirectory({ root: tmp, write: true });
      assert.equal(buildRes.exitCode, 0);
      const { env, getFetchCount } = createTestEnv(path.join(tmp, "dist", "public"));

      // Negotiate 2026-07-28 and 2024-11-05
      for (const version of ["2026-07-28", "2024-11-05"]) {
        const initRes = await worker.fetch(
          new Request("https://demo.example/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", "mcp-protocol-version": version },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } }),
          }),
          env,
        );
        assert.equal(initRes.status, 200);
        assert.equal(initRes.headers.get("mcp-protocol-version"), version);
        assert.equal(initRes.headers.get("mcp-method"), "initialize");
        const payload = (await initRes.json()) as { result: { protocolVersion: string } };
        assert.equal(payload.result.protocolVersion, version);
      }

      // Check server/discover + CORS Mcp-Method/Mcp-Name allow-headers
      const discRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "mcp-protocol-version": "2026-07-28" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "server/discover" }),
        }),
        env,
      );
      assert.equal(discRes.status, 200);
      assert.match(discRes.headers.get("access-control-allow-headers") ?? "", /Mcp-Method/);
      assert.match(discRes.headers.get("access-control-allow-headers") ?? "", /Mcp-Name/);
      const discBody = (await discRes.json()) as {
        result: { resultType: string; cacheScope: string; ttlMs: number; supportedVersions: string[]; _meta: Record<string, { name: string }> };
      };
      assert.equal(discBody.result.resultType, "complete");
      assert.equal(discBody.result.cacheScope, "public");
      assert.equal(discBody.result.ttlMs, 300_000);
      assert.ok(discBody.result.supportedVersions.includes("2026-07-28"));
      assert.equal(discBody.result._meta["io.modelcontextprotocol/serverInfo"]?.name, "knowstor");

      // Check guided_path roadmap stage ordering (idea before support regardless of name order)
      const rootDemoRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "guided_path", arguments: {} } }),
        }),
        env,
      );
      const demoPath = (await rootDemoRes.json()) as { result: { structuredContent: { resources: Array<{ stage: string }> } } };
      const stages = demoPath.result.structuredContent.resources.map((r) => r.stage);
      assert.deepEqual(stages, ["idea", "support"]);

      // Check 6 read-only tools + annotations
      const listRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
        env,
      );
      const listBody = (await listRes.json()) as { result: { tools: typeof PUBLIC_MCP_TOOLS } };
      assert.equal(listBody.result.tools.length, 6);
      for (const t of listBody.result.tools) {
        assert.equal(typeof t.title, "string");
        assert.ok(t.title.trim().length > 0);
        assert.equal(t.title, t.annotations.title);
        assert.equal(t.annotations.readOnlyHint, true);
        assert.equal(t.annotations.destructiveHint, false);
      }

      // Call search_resources, founder_path alias, and directory_coverage
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [
        { name: "search_resources", args: { query: "Starter" } },
        { name: "founder_path", args: { stage: "support" } },
        { name: "by_category", args: { category: "communities-and-spaces" } },
        { name: "by_region", args: { region: "statewide" } },
        { name: "resource_details", args: { id: "starter-hub" } },
        { name: "directory_coverage", args: { include_bounties: true } },
      ];
      for (const c of calls) {
        const res = await worker.fetch(
          new Request("https://demo.example/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: c.name,
              method: "tools/call",
              params: { name: c.name, arguments: c.args },
            }),
          }),
          env,
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("mcp-method"), "tools/call");
        assert.equal(res.headers.get("mcp-name"), c.name);
        const body = (await res.json()) as { result: { isError: boolean } };
        assert.equal(body.result.isError, false);
      }

      // Multi-word tokenized search matches across name, city, and description
      const multiSearch = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 97,
            method: "tools/call",
            params: { name: "search_resources", arguments: { query: "boulder clinic" } },
          }),
        }),
        env,
      );
      const multiBody = (await multiSearch.json()) as { result: { structuredContent: { total: number; resources: Array<{ id: string }> } } };
      assert.equal(multiBody.result.structuredContent.total, 1);
      assert.equal(multiBody.result.structuredContent.resources[0]?.id, "zebra-idea");

      // Zero-canary reflection across invalid tool, URI, method, and filter paths
      const canary = "CANARY-WORKER-REFLECT-99";
      const canaryRequests = [
        { jsonrpc: "2.0", id: 201, method: "tools/call", params: { name: "resource_details", arguments: { id: canary } } },
        { jsonrpc: "2.0", id: 202, method: "tools/call", params: { name: "by_category", arguments: { category: canary } } },
        { jsonrpc: "2.0", id: 203, method: "tools/call", params: { name: "by_region", arguments: { region: canary } } },
        { jsonrpc: "2.0", id: 204, method: "tools/call", params: { name: "guided_path", arguments: { stage: canary } } },
        { jsonrpc: "2.0", id: 205, method: "tools/call", params: { name: canary, arguments: {} } },
        { jsonrpc: "2.0", id: 206, method: "resources/read", params: { uri: `resourzeus://${canary}` } },
        { jsonrpc: "2.0", id: 207, method: canary },
      ];
      for (const payload of canaryRequests) {
        const res = await worker.fetch(
          new Request("https://demo.example/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
          env,
        );
        const rawText = await res.text();
        const headerValues = [...res.headers.values()].join(" ");
        assert.equal(rawText.toLowerCase().includes(canary.toLowerCase()), false, `body leaked canary for id=${payload.id}`);
        assert.equal(headerValues.toLowerCase().includes(canary.toLowerCase()), false, `headers leaked canary for id=${payload.id}`);
      }

      // Invalid region returns 0 matches (no statewide leak)
      const badRegionRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 208,
            method: "tools/call",
            params: { name: "by_region", arguments: { region: "atlantis" } },
          }),
        }),
        env,
      );
      const badRegionBody = (await badRegionRes.json()) as {
        result: { structuredContent: { region: string; total: number; resources: unknown[] } };
      };
      assert.equal(badRegionBody.result.structuredContent.region, "unknown");
      assert.equal(badRegionBody.result.structuredContent.total, 0);
      assert.deepEqual(badRegionBody.result.structuredContent.resources, []);

      // Invalid tool returns structured isError
      const errRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 99,
            method: "tools/call",
            params: { name: "nonexistent_tool", arguments: {} },
          }),
        }),
        env,
      );
      const errBody = (await errRes.json()) as { result: { isError: boolean } };
      assert.equal(errBody.result.isError, true);

      // GET returns server metadata (200) or 405 if requesting SSE stream
      const getInfo = await worker.fetch(new Request("https://demo.example/mcp", { method: "GET" }), env);
      assert.equal(getInfo.status, 200);
      assert.equal(getInfo.headers.get("access-control-allow-origin"), "*");
      const getSse = await worker.fetch(
        new Request("https://demo.example/mcp", { method: "GET", headers: { accept: "text/event-stream" } }),
        env,
      );
      assert.equal(getSse.status, 405);

      // Notifications include CORS headers; valid non-object JSON returns -32600
      const notif = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }),
        env,
      );
      assert.equal(notif.status, 202);
      assert.equal(notif.headers.get("access-control-allow-origin"), "*");

      for (const badJson of ["null", "[]"]) {
        const badReq = await worker.fetch(
          new Request("https://demo.example/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: badJson,
          }),
          env,
        );
        assert.equal(badReq.status, 400);
        const badPayload = (await badReq.json()) as { error: { code: number } };
        assert.equal(badPayload.error.code, -32600);
      }

      // Non-/mcp static fetches get strict CSP, nosniff, and X-Frame-Options: DENY via applySecurityHeaders
      const staticRes = await worker.fetch(new Request("https://demo.example/"), env);
      assert.equal(staticRes.status, 200);
      assert.match(staticRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      assert.equal(staticRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(staticRes.headers.get("x-frame-options"), "DENY");
      assert.equal(staticRes.headers.get("referrer-policy"), "no-referrer");
      const htmlText = await staticRes.text();
      assert.match(htmlText, /name="description"/);
      assert.match(htmlText, /href="\/favicon\.svg"/);

      const favSvg = await worker.fetch(new Request("https://demo.example/favicon.svg"), env);
      assert.equal(favSvg.status, 200);
      const favIco = await worker.fetch(new Request("https://demo.example/favicon.ico"), env);
      assert.equal(favIco.status, 204);

      // Legacy resourzeus.coloradostartups.org host: 301 web redirect + direct /mcp with Deprecation header
      const legacyWeb = await worker.fetch(new Request("https://resourzeus.coloradostartups.org/resources.json?v=1"), env);
      assert.equal(legacyWeb.status, 301);
      assert.equal(legacyWeb.headers.get("location"), `${DEFAULT_PUBLIC_ORIGIN}/resources.json?v=1`);
      assert.equal(legacyWeb.headers.get("deprecation"), "true");
      assert.match(legacyWeb.headers.get("link") ?? "", /rel="successor-version"/);

      // Leading double slash and trailing-slash publicOrigin stay pinned to normalized origin.
      const slashFetch = createWorkerFetch({ publicOrigin: `${DEFAULT_PUBLIC_ORIGIN}/` });
      const evilPathRes = await slashFetch(new Request("https://resourzeus.coloradostartups.org//evil.example/path"), env);
      assert.equal(evilPathRes.status, 301);
      assert.equal(evilPathRes.headers.get("location"), `${DEFAULT_PUBLIC_ORIGIN}/evil.example/path`);

      const legacyMcp = await worker.fetch(
        new Request("https://resourzeus.coloradostartups.org/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 301, method: "ping" }),
        }),
        env,
      );
      assert.equal(legacyMcp.status, 200);
      assert.equal(legacyMcp.headers.get("deprecation"), "true");
      assert.equal(legacyMcp.headers.get("link"), `<${DEFAULT_PUBLIC_ORIGIN}/mcp>; rel="successor-version"`);

      // Legacy host serves discovery and embed endpoints directly with CORS + Deprecation + Link (no 301 CORS break)
      for (const directPath of ["/.well-known/agent-card.json", EMBED_CONTRACT_PATH]) {
        const legacyGet = await worker.fetch(new Request(`https://resourzeus.coloradostartups.org${directPath}`), env);
        assert.equal(legacyGet.status, 200, directPath);
        assert.equal(legacyGet.headers.get("access-control-allow-origin"), "*", directPath);
        assert.equal(legacyGet.headers.get("deprecation"), "true", directPath);
        assert.equal(legacyGet.headers.get("link"), `<${DEFAULT_PUBLIC_ORIGIN}${directPath}>; rel="successor-version"`, directPath);

        const legacyOpts = await worker.fetch(
          new Request(`https://resourzeus.coloradostartups.org${directPath}`, { method: "OPTIONS" }),
          env,
        );
        assert.equal(legacyOpts.status, 204, directPath);
        assert.equal(legacyOpts.headers.get("access-control-allow-origin"), "*", directPath);
        assert.equal(legacyOpts.headers.get("deprecation"), "true", directPath);
        assert.equal(legacyOpts.headers.get("link"), `<${DEFAULT_PUBLIC_ORIGIN}${directPath}>; rel="successor-version"`, directPath);
      }

      const legacyQuestPost = await worker.fetch(
        new Request(`https://resourzeus.coloradostartups.org${QUEST_EVIDENCE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.91" },
          body: JSON.stringify({ action: "directory_search", aud: "https://coloradostartups.org" }),
        }),
        env,
      );
      assert.equal(legacyQuestPost.status, 501);
      assert.equal(legacyQuestPost.headers.get("access-control-allow-origin"), "*");
      assert.equal(legacyQuestPost.headers.get("deprecation"), "true");
      assert.equal(legacyQuestPost.headers.get("link"), `<${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}>; rel="successor-version"`);

      const legacyQuestOpts = await worker.fetch(
        new Request(`https://resourzeus.coloradostartups.org${QUEST_EVIDENCE_PATH}`, { method: "OPTIONS" }),
        env,
      );
      assert.equal(legacyQuestOpts.status, 204);
      assert.equal(legacyQuestOpts.headers.get("access-control-allow-origin"), "*");
      assert.equal(legacyQuestOpts.headers.get("deprecation"), "true");
      assert.equal(legacyQuestOpts.headers.get("link"), `<${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}>; rel="successor-version"`);

      // Both knowstor:// and legacy resourzeus:// URIs remain readable
      for (const uri of ["knowstor://resources.json", "resourzeus://resources.json"]) {
        const resRead = await worker.fetch(
          new Request(`${DEFAULT_PUBLIC_ORIGIN}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: uri, method: "resources/read", params: { uri } }),
          }),
          env,
        );
        assert.equal(resRead.status, 200);
        const resBody = (await resRead.json()) as { result?: { contents?: Array<{ uri: string }> } };
        assert.equal(resBody.result?.contents?.[0]?.uri, uri);
      }

      // Scheduled heartbeat makes exactly 1 ASSETS subrequest
      const before = getFetchCount();
      await worker.scheduled({}, env);
      assert.equal(getFetchCount() - before, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles international region slugs, aliases, broad regions, and diacritic-tolerant search", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-intl-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "resourzeus.config.yaml"),
        'name: "Euro Startups"\ntopic: startups\nlocale: "fr-FR"\ndefault_region: "eu-wide"\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(tmp, "taxonomy.json"),
        JSON.stringify(
          {
            schema: "colorado-startups.resources.taxonomy/v1",
            topic: "startups",
            locale: "fr-FR",
            default_region: "eu-wide",
            broad_regions: ["eu-wide"],
            categories: {
              funding: { label: "Funding", summary: "Capital.", match: { types: ["investor"], tags: ["seed"] } },
              communities: { label: "Communities", summary: "Groups.", match: { types: ["community"], tags: ["community"] } },
            },
            category_priority: ["funding", "communities"],
            category_order: ["funding", "communities"],
            stages: {
              idea: { label: "Idea", substages: { validate: "Validate" } },
              support: { label: "Support", substages: { organizations: "Organizations" } },
            },
            regions: {
              "ile-de-france": { label: "Île-de-France", cities: ["Paris"], country: "FR", locale: "fr-FR", aliases: ["idf"], corridor: "eu" },
              "de-by": { label: "Bayern", cities: ["München"], country: "DE", locale: "de-DE", aliases: ["bavaria"], corridor: "eu" },
              "eu-wide": { label: "Europe Wide", broad: true, cities: [], corridor: "eu" },
            },
            corridors: { eu: { label: "Europe" } },
          },
          null,
          2,
        ),
        "utf8",
      );
      fs.mkdirSync(path.join(tmp, "data", "resources", "idea"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "data", "resources", "support"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "data", "resources", "idea", "paris-hub.yaml"),
        [
          "id: paris-hub",
          'name: "Paris Founder Hub"',
          'url: "https://paris.example.org/"',
          "stage: idea",
          "substage: validate",
          "city: Paris",
          "type: community",
          'description: "Early stage community in Paris."',
          "tags:",
          '  - "community"',
          "source: first-party",
          "status: active",
          'last_checked: "2026-12-15"',
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(tmp, "data", "resources", "idea", "munich-fund.yaml"),
        [
          "id: munich-fund",
          'name: "Isar Seed Fund"',
          'url: "https://munich.example.org/"',
          "stage: idea",
          "substage: validate",
          'city: "München"',
          "type: investor",
          'description: "Seed fund headquartered in München."',
          "tags:",
          '  - "seed"',
          "source: first-party",
          "status: active",
          'last_checked: "2026-12-15"',
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(tmp, "data", "resources", "support", "eu-grant.yaml"),
        [
          "id: eu-grant",
          'name: "EU Innovation Desk"',
          'url: "https://eu-grant.example.org/"',
          "stage: support",
          "substage: organizations",
          "city: eu-wide",
          "region: eu-wide",
          "type: community",
          'description: "Pan-European innovation support network."',
          "tags:",
          '  - "community"',
          "source: first-party",
          "status: active",
          'last_checked: "2026-12-15"',
          "",
        ].join("\n"),
        "utf8",
      );

      const built = buildDirectory({ root: tmp, write: true });
      assert.equal(built.exitCode, 0, built.errors.join("; "));
      const { env } = createTestEnv(path.join(tmp, "dist", "public"));

      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await worker.fetch(
          new Request("https://demo.example/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: name, method: "tools/call", params: { name, arguments: args } }),
          }),
          env,
        );
        return (await res.text());
      };

      const idfBody = JSON.parse(await call("by_region", { region: "ile-de-france" })) as {
        result: { structuredContent: { region: string; total: number; resources: Array<{ id: string }> } };
      };
      assert.equal(idfBody.result.structuredContent.region, "ile-de-france");
      assert.deepEqual(idfBody.result.structuredContent.resources.map((r) => r.id).sort(), ["eu-grant", "paris-hub"]);

      const aliasBody = JSON.parse(await call("by_region", { region: "IDF" })) as {
        result: { structuredContent: { region: string; total: number; resources: Array<{ id: string }> } };
      };
      assert.equal(aliasBody.result.structuredContent.region, "ile-de-france");
      assert.deepEqual(aliasBody.result.structuredContent.resources.map((r) => r.id).sort(), ["eu-grant", "paris-hub"]);

      const statewideBody = JSON.parse(await call("by_region", { region: "statewide" })) as {
        result: { structuredContent: { region: string; total: number; resources: unknown[] } };
      };
      assert.equal(statewideBody.result.structuredContent.region, "unknown");
      assert.equal(statewideBody.result.structuredContent.total, 0);
      assert.deepEqual(statewideBody.result.structuredContent.resources, []);

      const diacriticBody = JSON.parse(await call("search_resources", { query: "munchen" })) as {
        result: { structuredContent: { total: number; resources: Array<{ id: string }> } };
      };
      assert.equal(diacriticBody.result.structuredContent.total, 1);
      assert.equal(diacriticBody.result.structuredContent.resources[0]?.id, "munich-fund");

      const canary = "CANARY-INTL-REGION-99";
      const canaryRaw = await call("by_region", { region: `ile-de-france-${canary}` });
      assert.equal(canaryRaw.toLowerCase().includes(canary.toLowerCase()), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces 413 bounded body limits and 400 invalid Content-Length on public POST /mcp", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-cap-"));
    try {
      await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "Cap Demo"]);
      const built = buildDirectory({ root: tmp, write: true });
      assert.equal(built.exitCode, 0);
      const { env } = createTestEnv(path.join(tmp, "dist", "public"));

      // Oversized body exceeding default 512 KiB limit returns 413 without reflecting payload.
      const hugePadding = "x".repeat(DEFAULT_MCP_MAX_BODY_BYTES + 64);
      const oversizedPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: hugePadding } });
      const res413 = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.20" },
          body: oversizedPayload,
        }),
        env,
      );
      assert.equal(res413.status, 413);
      assert.equal(res413.headers.get("access-control-allow-origin"), "*");
      const body413 = await res413.text();
      assert.equal(body413.includes("xxxxxxx"), false);

      // Declared Content-Length over cap rejects immediately with 413.
      const declaredRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(DEFAULT_MCP_MAX_BODY_BYTES + 1),
            "cf-connecting-ip": "203.0.113.21",
          },
          body: "{}",
        }),
        env,
      );
      assert.equal(declaredRes.status, 413);

      // Streamed body without Content-Length cancels and returns 413 when exceeding custom maxBodyBytes.
      const smallCapFetch = createWorkerFetch({ maxBodyBytes: 128, rateLimiter: null });
      let cancelled = false;
      let sent = 0;
      const chunk = new TextEncoder().encode("a".repeat(80));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent < 4) {
            sent += 1;
            controller.enqueue(chunk);
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      const streamRes = await smallCapFetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stream,
          // @ts-expect-error Node fetch supports duplex on streaming Request bodies
          duplex: "half",
        }),
        env,
      );
      assert.equal(streamRes.status, 413);
      assert.equal(cancelled, true);

      // Malformed Content-Length returns 400.
      const badLenRes = await worker.fetch(
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "not-a-number",
            "cf-connecting-ip": "203.0.113.22",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
        env,
      );
      assert.equal(badLenRes.status, 400);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces per-IP 429 rate limiting with retry-after on public /mcp", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-rl-"));
    try {
      await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "Rate Limit Demo"]);
      const built = buildDirectory({ root: tmp, write: true });
      assert.equal(built.exitCode, 0);
      const { env } = createTestEnv(path.join(tmp, "dist", "public"));

      const limitedFetch = createWorkerFetch({
        rateLimiter: createRateLimiter({ maxRequests: 3, windowMs: 60_000 }),
      });
      const ping = (ip: string) =>
        new Request("https://demo.example/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });

      for (let i = 0; i < 3; i += 1) {
        assert.equal((await limitedFetch(ping("203.0.113.10"), env)).status, 200);
      }
      const blocked = await limitedFetch(ping("203.0.113.10"), env);
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get("access-control-allow-origin"), "*");
      assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

      // Separate IP stays unaffected.
      assert.equal((await limitedFetch(ping("203.0.113.11"), env)).status, 200);

      // Default worker.fetch enforces 120 req/min per cf-connecting-ip.
      const defaultIp = "203.0.113.42";
      for (let i = 0; i < 120; i += 1) {
        assert.equal((await worker.fetch(ping(defaultIp), env)).status, 200);
      }
      const overDefault = await worker.fetch(ping(defaultIp), env);
      assert.equal(overDefault.status, 429);
      assert.ok(Number(overDefault.headers.get("retry-after")) >= 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves /.well-known/agent-card.json via createAgentCardHandler with ETag, CORS, and rate limiting", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-card-"));
    try {
      await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "Card Demo"]);
      const built = buildDirectory({ root: tmp, write: true });
      assert.equal(built.exitCode, 0);
      const { env } = createTestEnv(path.join(tmp, "dist", "public"));

      const res = await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`), env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      const etag = res.headers.get("etag");
      assert.ok(etag && etag.length > 0);

      const card = (await res.json()) as {
        schemaVersion: string;
        slug: string;
        name: string;
        role: string;
        mcpUrl: string;
        securitySchemes: Record<string, unknown>;
        skills: Array<{ id: string }>;
        handoffTargets: string[];
      };
      assert.equal(card.schemaVersion, "a2a/1.0");
      assert.equal(card.slug, "knowstor");
      assert.equal(card.name, "Knowstor");
      assert.equal(card.role, "Keeper of Guides & Resources");
      assert.equal(card.mcpUrl, `${DEFAULT_PUBLIC_ORIGIN}/mcp`);
      assert.ok(Object.hasOwn(card.securitySchemes, "none"));
      assert.ok(card.handoffTargets.includes("webseidon"));
      const skillIds = new Set(card.skills.map((s) => s.id));
      for (const tool of PUBLIC_MCP_TOOLS) {
        assert.ok(skillIds.has(tool.name), `missing skill ${tool.name}`);
      }
      assert.ok(skillIds.has("webseidon_directory_embed"));

      // Conditional GET returns 304
      const cached = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`, { headers: { "if-none-match": etag } }),
        env,
      );
      assert.equal(cached.status, 304);

      // HEAD returns 200 with empty body, OPTIONS returns 204, POST returns 405
      const head = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`, { method: "HEAD" }),
        env,
      );
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      const opts = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`, { method: "OPTIONS" }),
        env,
      );
      assert.equal(opts.status, 204);
      assert.equal(opts.headers.get("access-control-allow-origin"), "*");
      const post = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`, { method: "POST" }),
        env,
      );
      assert.equal(post.status, 405);
      assert.equal(post.headers.get("allow"), "GET, HEAD, OPTIONS");

      // Tight rate limit returns 429 with retry-after
      const limitedFetch = createWorkerFetch({
        agentCardRateLimiter: createRateLimiter({ maxRequests: 1, windowMs: 60_000 }),
      });
      const cardReq = () =>
        new Request(`${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`, {
          headers: { "cf-connecting-ip": "203.0.113.55" },
        });
      assert.equal((await limitedFetch(cardReq(), env)).status, 200);
      const blocked = await limitedFetch(cardReq(), env);
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get("retry-after"), "60");

      // GET /mcp advertises agent_card and embed_contract discovery links
      const infoRes = await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}/mcp`, { method: "GET" }), env);
      const infoBody = (await infoRes.json()) as { agent_card?: string; embed_contract?: string };
      assert.equal(infoBody.agent_card, "/.well-known/agent-card.json");
      assert.equal(infoBody.embed_contract, EMBED_CONTRACT_PATH);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("publishes Webseidon directory embed contract at /embed/contract.json and updates wrangler run_worker_first", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-embed-"));
    try {
      await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "Embed Demo"]);
      const built = buildDirectory({ root: tmp, write: true });
      assert.equal(built.exitCode, 0);
      const { env } = createTestEnv(path.join(tmp, "dist", "public"));

      const headersFile = fs.readFileSync(path.join(tmp, "dist", "public", "_headers"), "utf8");
      assert.match(headersFile, /X-Frame-Options: DENY/);
      assert.match(headersFile, /\/resources\.json[\s\S]*Access-Control-Allow-Origin: \*/);

      const res = await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}${EMBED_CONTRACT_PATH}`), env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      const etag = res.headers.get("etag");
      assert.ok(etag);

      const contract = (await res.json()) as {
        contractVersion: string;
        sections: Array<{ id: string; mode: string; auth: string; url: string }>;
        allowedParents: string[];
        astro: { zeroThirdPartyScripts: boolean; endpoints: Record<string, string> };
        questHooks: {
          contractVersion: string;
          evidenceIssuer: string;
          questIds: string[];
          signedEvidenceAlg: string;
          tokenType: string;
          tokenVersion: string;
        };
        directory: { activeCount: number };
      };
      assert.equal(contract.contractVersion, EMBED_CONTRACT_VERSION);
      assert.deepEqual(
        contract.sections.map((s) => ({ id: s.id, mode: s.mode, auth: s.auth })),
        [
          { id: "directory-explorer", mode: "fragment", auth: "none" },
          { id: "atlas-coverage", mode: "fragment", auth: "none" },
        ],
      );
      assert.deepEqual(contract.allowedParents, [...DEFAULT_ALLOWED_PARENTS]);
      assert.equal(contract.astro.zeroThirdPartyScripts, true);
      assert.equal(contract.astro.endpoints.resources, `${DEFAULT_PUBLIC_ORIGIN}/resources.json`);
      assert.equal(contract.astro.endpoints.categories, `${DEFAULT_PUBLIC_ORIGIN}/categories.json`);
      assert.equal(contract.astro.endpoints.atlas, `${DEFAULT_PUBLIC_ORIGIN}/atlas.json`);
      assert.equal(contract.astro.endpoints.aiMarkdown, `${DEFAULT_PUBLIC_ORIGIN}/resources-ai.md`);
      assert.equal(contract.astro.endpoints.mcp, `${DEFAULT_PUBLIC_ORIGIN}/mcp`);
      assert.equal(contract.astro.endpoints.agentCard, `${DEFAULT_PUBLIC_ORIGIN}/.well-known/agent-card.json`);
      assert.equal(contract.questHooks.contractVersion, QUEST_HOOK_CONTRACT_VERSION);
      assert.equal(contract.questHooks.evidenceIssuer, RESOURZEUS_EVIDENCE_ISSUER);
      assert.deepEqual(contract.questHooks.questIds, [EXPLORE_RESOURCES_QUEST_ID]);
      assert.equal(contract.questHooks.signedEvidenceAlg, ML_DSA_65_ALGORITHM);
      assert.equal(contract.questHooks.tokenType, QUEST_EVIDENCE_TOKEN_TYPE);
      assert.equal(contract.questHooks.tokenVersion, QUEST_EVIDENCE_TOKEN_VERSION);
      assert.equal(contract.directory.activeCount, 1);

      const cached = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}${EMBED_CONTRACT_PATH}`, { headers: { "if-none-match": etag } }),
        env,
      );
      assert.equal(cached.status, 304);
      assert.equal(
        (await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}${EMBED_CONTRACT_PATH}`, { method: "HEAD" }), env)).status,
        200,
      );
      assert.equal(
        (await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}${EMBED_CONTRACT_PATH}`, { method: "OPTIONS" }), env)).status,
        204,
      );
      assert.equal(
        (await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}${EMBED_CONTRACT_PATH}`, { method: "POST" }), env)).status,
        405,
      );

      const rlFetch = createWorkerFetch({
        rateLimiter: createRateLimiter({ maxRequests: 1, windowMs: 60_000 }),
      });
      const embedReq = () =>
        new Request(`${DEFAULT_PUBLIC_ORIGIN}${EMBED_CONTRACT_PATH}`, {
          headers: { "cf-connecting-ip": "203.0.113.81" },
        });
      assert.equal((await rlFetch(embedReq(), env)).status, 200);
      const embedLimited = await rlFetch(embedReq(), env);
      assert.equal(embedLimited.status, 429);
      const retryAfter = Number(embedLimited.headers.get("retry-after"));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60);

      // Verify wrangler.jsonc scopes run_worker_first for both top-level and env.production
      const wrangler = JSON.parse(fs.readFileSync(path.resolve("worker/wrangler.jsonc"), "utf8")) as {
        assets: { run_worker_first: string[] };
        env: { production: { assets: { run_worker_first: string[] } } };
      };
      for (const list of [wrangler.assets.run_worker_first, wrangler.env.production.assets.run_worker_first]) {
        assert.ok(list.includes("/.well-known/agent-card.json"));
        assert.ok(list.includes(EMBED_CONTRACT_PATH));
        assert.ok(list.includes(QUEST_EVIDENCE_PATH));
        assert.ok(list.includes("/mcp"));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed explore_resources evidence validation and /embed/quest-evidence guards", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-quest-"));
    try {
      await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "Quest Demo"]);
      const built = buildDirectory({ root: tmp, write: true });
      assert.equal(built.exitCode, 0);
      const bundle = JSON.parse(
        fs.readFileSync(path.join(tmp, "dist", "public", "resources.json"), "utf8"),
      ) as DirectoryAssetBundle;
      const { env } = createTestEnv(path.join(tmp, "dist", "public"));

      const good = buildExploreResourcesEvidence(
        { action: "resource_view", resourceId: "starter-hub", region: "statewide", matchCount: 1 },
        bundle,
      );
      assert.deepEqual(good, {
        ok: true,
        evidence: "explore_resources:action=resource_view;resource_id=starter-hub;region=statewide;matches=1",
      });

      const canary = "CANARY-QUEST-REFLECT-88";
      const badAction = buildExploreResourcesEvidence({ action: canary }, bundle);
      assert.equal(badAction.ok, false);
      assert.equal(JSON.stringify(badAction).includes(canary), false);

      const badResource = buildExploreResourcesEvidence({ action: "resource_view", resourceId: canary }, bundle);
      assert.equal(badResource.ok, false);
      assert.equal(JSON.stringify(badResource).includes(canary), false);

      // Default keyless Worker fails closed with 501, rejects GET with 405, OPTIONS 204, oversized 413, rate limit 429
      const opts = await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, { method: "OPTIONS" }), env);
      assert.equal(opts.status, 204);
      const get = await worker.fetch(new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, { method: "GET" }), env);
      assert.equal(get.status, 405);
      const unconfigured = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.77" },
          body: JSON.stringify({ action: "directory_search", aud: "https://coloradostartups.org" }),
        }),
        env,
      );
      assert.equal(unconfigured.status, 501);
      const unconfiguredBody = (await unconfigured.json()) as { error: string; quest_id: string };
      assert.equal(unconfiguredBody.error, "quest_evidence_signing_unconfigured");
      assert.equal(unconfiguredBody.quest_id, EXPLORE_RESOURCES_QUEST_ID);

      const oversized = await worker.fetch(
        new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.78" },
          body: JSON.stringify({ pad: "x".repeat(DEFAULT_MAX_EVIDENCE_BYTES + 100) }),
        }),
        env,
      );
      assert.equal(oversized.status, 413);

      const rlFetch = createWorkerFetch({
        questEvidence: { rateLimiter: createRateLimiter({ maxRequests: 1, windowMs: 60_000 }) },
      });
      const postOnce = () =>
        rlFetch(
          new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.79" },
            body: "{}",
          }),
          env,
        );
      assert.equal((await postOnce()).status, 501);
      assert.equal((await postOnce()).status, 429);

      // Unconditional fail-closed verifyExploreResourcesEvidence checks (Node 24 & 26)
      assert.equal((await verifyExploreResourcesEvidence("", [])).ok, false);
      assert.equal((await verifyExploreResourcesEvidence("a.b.c", [])).ok, false);
      assert.equal((await verifyExploreResourcesEvidence("v1.k1.payload.sig", [])).ok, false);
      assert.equal((await verifyExploreResourcesEvidence("v2.k1.payload.bad!sig", [])).ok, false);
      assert.equal((await verifyExploreResourcesEvidence(`v2.k1.payload.${"A".repeat(16)}`, [])).ok, false);
      const fakeSig = Buffer.alloc(ML_DSA_65_SIGNATURE_BYTES, 1).toString("base64url");
      const unknownKid = await verifyExploreResourcesEvidence(`v2.unknown.payload.${fakeSig}`, []);
      assert.equal(unknownKid.ok, false);
      assert.equal(unknownKid.code, "UNKNOWN_KID");
      const tooLarge = await verifyExploreResourcesEvidence(`v2.k1.${"a".repeat(DEFAULT_MAX_EVIDENCE_BYTES + 10)}.${fakeSig}`, []);
      assert.equal(tooLarge.ok, false);
      assert.equal(tooLarge.code, "TOKEN_TOO_LARGE");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    "signs and verifies ML-DSA-65 explore_resources quest-evidence tokens end-to-end",
    { skip: !isMlDsa65Supported() },
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resourzeus-worker-mldsa-"));
      try {
        await cliMain(["init", "--pack", "startups", "--dir", tmp, "--name", "MLDSA Demo"]);
        const built = buildDirectory({ root: tmp, write: true });
        assert.equal(built.exitCode, 0);
        const { env } = createTestEnv(path.join(tmp, "dist", "public"));

        const keyPair = await globalThis.crypto.subtle.generateKey(
          ML_DSA_65_ALGORITHM as AlgorithmIdentifier,
          true,
          ["sign", "verify"],
        ) as CryptoKeyPair;
        const kid = "rz-test-1";
        const now = 1_800_000_000;
        const token = await signExploreResourcesEvidence(
          {
            sub: "member-42",
            aud: "https://coloradostartups.org",
            evidence: "explore_resources:action=resource_view;resource_id=starter-hub",
          },
          { kid, privateKey: keyPair.privateKey },
          { nowSeconds: now, ttlSeconds: 300 },
        );

        const verified = await verifyExploreResourcesEvidence(
          token,
          [{ kid, publicKey: keyPair.publicKey, issuers: [RESOURZEUS_EVIDENCE_ISSUER] }],
          { expectedAud: "https://coloradostartups.org", expectedSub: "member-42", nowSeconds: now },
        );
        assert.equal(verified.ok, true);
        if (verified.ok) {
          assert.equal(verified.algorithm, ML_DSA_65_ALGORITHM);
          assert.equal(verified.claims.quest_id, EXPLORE_RESOURCES_QUEST_ID);
          assert.equal(verified.claims.iss, RESOURZEUS_EVIDENCE_ISSUER);
        }

        const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
        assert.equal(
          (await verifyExploreResourcesEvidence(tampered, [{ kid, publicKey: keyPair.publicKey }], { nowSeconds: now })).ok,
          false,
        );
        assert.equal(
          (
            await verifyExploreResourcesEvidence(token, [{ kid, publicKey: keyPair.publicKey }], {
              expectedAud: "https://other.example",
              nowSeconds: now,
            })
          ).ok,
          false,
        );
        assert.equal(
          (
            await verifyExploreResourcesEvidence(token, [{ kid, publicKey: keyPair.publicKey }], {
              expectedIss: "cs:other",
              nowSeconds: now,
            })
          ).ok,
          false,
        );
        assert.equal(
          (
            await verifyExploreResourcesEvidence(token, [{ kid, publicKey: keyPair.publicKey }], {
              nowSeconds: now + 600,
            })
          ).ok,
          false,
        );

        // End-to-end HTTP handler test with injected caller verifier and signing key
        const configuredFetch = createWorkerFetch({
          questEvidence: {
            signingKey: { kid, privateKey: keyPair.privateKey },
            verifyCaller: (req) =>
              req.headers.get("authorization") === "Bearer verified-session"
                ? { ok: true, sub: "member-99" }
                : { ok: false, status: 401, error: "unauthorized" },
          },
        });

        const unauthRes = await configuredFetch(
          new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "resource_view", resourceId: "starter-hub", aud: "https://coloradostartups.org" }),
          }),
          env,
        );
        assert.equal(unauthRes.status, 401);
        assert.match(unauthRes.headers.get("www-authenticate") ?? "", /Bearer/);

        const unlistedAudRes = await configuredFetch(
          new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer verified-session" },
            body: JSON.stringify({ action: "resource_view", resourceId: "starter-hub", aud: "https://unlisted.example" }),
          }),
          env,
        );
        assert.equal(unlistedAudRes.status, 400);
        const unlistedAudBody = (await unlistedAudRes.json()) as { error: string };
        assert.equal(unlistedAudBody.error, "invalid_audience");

        // Fail closed when allowedAudiences is explicitly empty and reject invalid/PRC entries.
        const emptyAudFetch = createWorkerFetch({
          questEvidence: {
            signingKey: { kid, privateKey: keyPair.privateKey },
            verifyCaller: () => ({ ok: true, sub: "member-99" }),
            allowedAudiences: [],
          },
        });
        const emptyAudRes = await emptyAudFetch(
          new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "resource_view", resourceId: "starter-hub", aud: "https://coloradostartups.org" }),
          }),
          env,
        );
        assert.equal(emptyAudRes.status, 400);

        assert.throws(() =>
          createWorkerFetch({
            questEvidence: {
              allowedAudiences: ["https://api.deepseek.com"],
            },
          }),
        );

        const issuedRes = await configuredFetch(
          new Request(`${DEFAULT_PUBLIC_ORIGIN}${QUEST_EVIDENCE_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer verified-session" },
            body: JSON.stringify({ action: "resource_view", resourceId: "starter-hub", aud: "https://coloradostartups.org" }),
          }),
          env,
        );
        assert.equal(issuedRes.status, 200);
        assert.equal(issuedRes.headers.get("cache-control"), "no-store");
        const issued = (await issuedRes.json()) as { token: string; quest_id: string; algorithm: string };
        assert.equal(issued.quest_id, EXPLORE_RESOURCES_QUEST_ID);
        assert.equal(issued.algorithm, ML_DSA_65_ALGORITHM);

        const httpVerified = await verifyExploreResourcesEvidence(
          issued.token,
          [{ kid, publicKey: keyPair.publicKey }],
          { expectedAud: "https://coloradostartups.org", expectedSub: "member-99" },
        );
        assert.equal(httpVerified.ok, true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
