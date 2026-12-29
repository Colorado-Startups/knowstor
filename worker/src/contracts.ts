// A2A v1.0 Agent Card configuration and Webseidon Directory Embed Contract.
// Pure Web Standards ESM: zero node:* imports.

import { isBlockedPrcHost } from "@colorado-startups/character-kit/registry";
import {
  AGENT_CARD_PATH,
  applySecurityHeaders,
  createAgentCardHandler,
  etagMatches,
  makeServerCardEtag,
  SERVER_CARD_CACHE_CONTROL,
  SERVER_CARD_CORS_HEADERS,
  type AgentCardInput,
} from "@colorado-startups/character-kit/worker";
import { PUBLIC_MCP_TOOLS, type DirectoryAssetBundle } from "./mcp.ts";
import {
  EXPLORE_RESOURCES_ACTIONS,
  EXPLORE_RESOURCES_QUEST_ID,
  ML_DSA_65_ALGORITHM,
  QUEST_EVIDENCE_PATH,
  QUEST_EVIDENCE_TOKEN_TYPE,
  QUEST_EVIDENCE_TOKEN_VERSION,
  RESOURZEUS_EVIDENCE_ISSUER,
} from "./quest-evidence.ts";

export const DEFAULT_PUBLIC_ORIGIN = "https://resourzeus.coloradostartups.org";
export const EMBED_CONTRACT_PATH = "/embed/contract.json";
export const EMBED_CONTRACT_VERSION = "character-kit.embed/v1";
export const QUEST_HOOK_CONTRACT_VERSION = "character-kit.quest-hooks/v1";
export const DEFAULT_ALLOWED_PARENTS = [
  "https://coloradostartups.org",
  "https://webseidon.coloradostartups.org",
] as const;
export const RESOURZEUS_VERSION = "1.0.2";

const JSON_MEDIA_TYPE = "application/json; charset=utf-8";

function normalizeHttpsOrigin(rawOrigin: string, label: string): string {
  const cleaned = String(rawOrigin ?? "").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new TypeError(`${label} must be a valid https:// origin`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
    throw new TypeError(`${label} must be a valid https:// origin without credentials`);
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new TypeError(`${label} must be an HTTPS origin without path, query, or fragment`);
  }
  if (isBlockedPrcHost(parsed.hostname)) {
    throw new TypeError(`${label} cannot target blocked PRC hosts: ${parsed.hostname}`);
  }
  return parsed.origin;
}

function applyCorsHeaders(headers: Headers): Headers {
  for (const [key, value] of SERVER_CARD_CORS_HEADERS) {
    headers.set(key, value);
  }
  return headers;
}

/**
 * Builds the AgentCardInput for Knowstor (resourzeus) served via character-kit createAgentCardHandler.
 */
export function buildResourzeusAgentCardInput(publicOrigin = DEFAULT_PUBLIC_ORIGIN): AgentCardInput {
  const origin = normalizeHttpsOrigin(publicOrigin, "publicOrigin");
  const toolSkills = PUBLIC_MCP_TOOLS.map((tool) => ({
    id: tool.name,
    name: tool.annotations.title,
    description: tool.description,
    tags: ["resourzeus", "knowstor", "directory", "read-only", EXPLORE_RESOURCES_QUEST_ID],
  }));

  return {
    slug: "resourzeus",
    name: "Knowstor",
    role: "Keeper of Guides & Resources",
    description:
      "Knowstor is an open-source AI-powered Hero Agent from Colorado Startups providing read-only access to verified community guides, resource directories, guided paths, and Atlas coverage.",
    version: RESOURZEUS_VERSION,
    a2aUrl: `${origin}/mcp`,
    mcpUrl: `${origin}/mcp`,
    avatarUrl: `${origin}/favicon.svg`,
    protocolBinding: "HTTP+JSON",
    mcpApps: false,
    authSchemes: ["none"],
    skills: [
      ...toolSkills,
      {
        id: "webseidon_directory_embed",
        name: "Webseidon Directory Embed Contract",
        description:
          "Static JSON and Astro fragment contract plus explore_resources signed quest-evidence hooks for Webseidon sites.",
        tags: ["webseidon", "embed", "astro", EXPLORE_RESOURCES_QUEST_ID],
      },
    ],
    handoffTargets: ["webseidon", "leaderbeard", "perkules", "calendriel"],
  };
}

export interface WebseidonEmbedContractOptions {
  publicOrigin?: string;
  allowedParents?: readonly string[];
  bundle?: DirectoryAssetBundle | null;
}

/**
 * Builds the immutable Webseidon Directory Embed Contract (character-kit.embed/v1 + quest-hooks/v1).
 */
export function buildWebseidonEmbedContract(options: WebseidonEmbedContractOptions = {}) {
  const origin = normalizeHttpsOrigin(options.publicOrigin ?? DEFAULT_PUBLIC_ORIGIN, "publicOrigin");
  const parentSources = options.allowedParents ?? DEFAULT_ALLOWED_PARENTS;
  const seenParents = new Set<string>();
  const allowedParents: string[] = [];
  for (const parent of parentSources) {
    const normalized = normalizeHttpsOrigin(parent, "allowedParents[]");
    if (!seenParents.has(normalized)) {
      seenParents.add(normalized);
      allowedParents.push(normalized);
    }
  }
  const bundle = options.bundle ?? null;

  return Object.freeze({
    contractVersion: EMBED_CONTRACT_VERSION,
    character: Object.freeze({
      slug: "resourzeus",
      name: "Knowstor",
      role: "Keeper of Guides & Resources",
      version: RESOURZEUS_VERSION,
      agentCardUrl: `${origin}${AGENT_CARD_PATH}`,
      mcpUrl: `${origin}/mcp`,
    }),
    sections: Object.freeze([
      Object.freeze({
        id: "directory-explorer",
        title: "Knowstor Resource Directory",
        slot: "directory-explorer",
        url: `${origin}/resources.json`,
        mode: "fragment" as const,
        auth: "none" as const,
        minHeightPx: 320,
      }),
      Object.freeze({
        id: "atlas-coverage",
        title: "Knowstor Atlas Coverage",
        slot: "atlas-coverage",
        url: `${origin}/atlas.json`,
        mode: "fragment" as const,
        auth: "none" as const,
        minHeightPx: 240,
      }),
    ]),
    allowedParents: Object.freeze(allowedParents),
    astro: Object.freeze({
      mode: "static-json" as const,
      zeroThirdPartyScripts: true,
      endpoints: Object.freeze({
        resources: `${origin}/resources.json`,
        categories: `${origin}/categories.json`,
        atlas: `${origin}/atlas.json`,
        aiMarkdown: `${origin}/resources-ai.md`,
        mcp: `${origin}/mcp`,
        agentCard: `${origin}${AGENT_CARD_PATH}`,
        embedContract: `${origin}${EMBED_CONTRACT_PATH}`,
      }),
      filters: Object.freeze(["query", "category", "stage", "region"]),
      attribution: bundle?.attribution ?? "Knowstor is an AI-powered Hero Agent built with Colorado Startups.",
    }),
    questHooks: Object.freeze({
      contractVersion: QUEST_HOOK_CONTRACT_VERSION,
      verificationModes: Object.freeze(["signed_evidence", "server_action"] as const),
      signedEvidenceAlg: ML_DSA_65_ALGORITHM,
      evidenceIssuer: RESOURZEUS_EVIDENCE_ISSUER,
      questIds: Object.freeze([EXPLORE_RESOURCES_QUEST_ID] as const),
      tokenType: QUEST_EVIDENCE_TOKEN_TYPE,
      tokenVersion: QUEST_EVIDENCE_TOKEN_VERSION,
      evidenceEndpoint: `${origin}${QUEST_EVIDENCE_PATH}`,
      actions: Object.freeze([...EXPLORE_RESOURCES_ACTIONS]),
    }),
    directory: Object.freeze({
      name: bundle?.name ?? "Knowstor Directory",
      locale: bundle?.locale ?? "en-US",
      defaultRegion: bundle?.default_region ?? "statewide",
      activeCount: bundle?.active_count ?? 0,
      categories: Object.freeze(Object.keys(bundle?.counts?.category ?? {}).sort()),
      regions: Object.freeze(Object.keys(bundle?.counts?.region ?? {}).sort()),
    }),
  });
}

export interface AgentCardHandlerWrapperOptions {
  publicOrigin?: string;
  cacheControl?: string;
  checkRateLimit?: (
    request: Request,
    info: { slug: string; path: string; runtimeCtx: Record<string, unknown> },
  ) => Promise<boolean> | boolean;
}

/**
 * Wraps character-kit createAgentCardHandler for Knowstor at /.well-known/agent-card.json.
 */
export function createResourzeusAgentCardHandler(options: AgentCardHandlerWrapperOptions = {}) {
  return createAgentCardHandler(buildResourzeusAgentCardInput(options.publicOrigin), {
    path: AGENT_CARD_PATH,
    cacheControl: options.cacheControl ?? SERVER_CARD_CACHE_CONTROL,
    checkRateLimit: options.checkRateLimit,
  });
}

export interface EmbedContractHandlerOptions {
  publicOrigin?: string;
  allowedParents?: readonly string[];
  cacheControl?: string;
  checkRateLimit?: (request: Request) => Promise<boolean> | boolean;
}

/**
 * Creates a Worker handler serving /embed/contract.json with ETag, 304, CORS, and security headers.
 */
export function createEmbedContractHandler(options: EmbedContractHandlerOptions = {}) {
  const cacheControl =
    typeof options.cacheControl === "string" && options.cacheControl.trim()
      ? options.cacheControl.trim()
      : SERVER_CARD_CACHE_CONTROL;

  return async function handleEmbedContractRequest(
    request: Request,
    getBundle: () => Promise<DirectoryAssetBundle | null>,
  ): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname.replace(/\/+$/, "") !== EMBED_CONTRACT_PATH) {
      return null;
    }

    if (typeof options.checkRateLimit === "function") {
      const limited = await options.checkRateLimit(request);
      if (limited) {
        const headers = applyCorsHeaders(
          new Headers([
            ["content-type", JSON_MEDIA_TYPE],
            ["retry-after", "60"],
          ]),
        );
        return applySecurityHeaders(
          new Response(JSON.stringify({ error: "Too many requests. Try again in a minute." }), { status: 429, headers }),
          { cacheControl: "no-store" },
        );
      }
    }

    if (request.method === "OPTIONS") {
      const headers = applyCorsHeaders(new Headers([["cache-control", cacheControl]]));
      return applySecurityHeaders(new Response(null, { status: 204, headers }), { cacheControl });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      const headers = applyCorsHeaders(new Headers([["allow", "GET, HEAD, OPTIONS"]]));
      return applySecurityHeaders(new Response(null, { status: 405, headers }), { cacheControl: "no-store" });
    }

    const bundle = await getBundle();
    const contract = buildWebseidonEmbedContract({
      publicOrigin: options.publicOrigin ?? DEFAULT_PUBLIC_ORIGIN,
      allowedParents: options.allowedParents,
      bundle,
    });
    const body = `${JSON.stringify(contract, null, 2)}\n`;
    const etag = makeServerCardEtag(body);

    const headers = applyCorsHeaders(
      new Headers([
        ["content-type", JSON_MEDIA_TYPE],
        ["cache-control", cacheControl],
        ["etag", etag],
      ]),
    );

    if (etagMatches(request.headers.get("if-none-match"), etag)) {
      return applySecurityHeaders(new Response(null, { status: 304, headers }), { cacheControl });
    }

    return applySecurityHeaders(
      new Response(request.method === "HEAD" ? null : body, { status: 200, headers }),
      { cacheControl },
    );
  };
}
