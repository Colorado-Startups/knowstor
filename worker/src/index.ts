// Cloudflare Worker serving /mcp, /.well-known/agent-card.json, /embed/contract.json,
// and /embed/quest-evidence, deferring static pages to ASSETS CDN.
import {
  AGENT_CARD_PATH,
  applySecurityHeaders,
  createRateLimiter,
} from "@colorado-startups/character-kit/worker";
import {
  createEmbedContractHandler,
  createKnowstorAgentCardHandler,
  DEFAULT_ALLOWED_PARENTS,
  DEFAULT_PUBLIC_ORIGIN,
  EMBED_CONTRACT_PATH,
} from "./contracts.ts";
import {
  DEFAULT_MCP_RATE_LIMIT,
  defaultRateLimitKey,
  handlePublicMcpHttp,
  type AtlasAssetReport,
  type DirectoryAssetBundle,
  type PublicMcpOptions,
  type PublicMcpRateLimiter,
} from "./mcp.ts";
import {
  createQuestEvidenceHandler,
  normalizeHttpsOrigin,
  QUEST_EVIDENCE_PATH,
  type QuestEvidenceHandlerOptions,
} from "./quest-evidence.ts";

export interface AssetsFetcher {
  fetch: (input: Request | string | URL) => Promise<Response>;
}

export interface WorkerEnv {
  ASSETS: AssetsFetcher;
}

export interface WorkerFetchOptions extends PublicMcpOptions {
  publicOrigin?: string;
  allowedParents?: readonly string[];
  agentCardRateLimiter?: PublicMcpRateLimiter | null;
  questEvidence?: QuestEvidenceHandlerOptions;
}

const LEGACY_HOST = "resourzeus.coloradostartups.org";
const LEGACY_DIRECT_PATHS = new Set<string>([
  "/mcp",
  AGENT_CARD_PATH,
  EMBED_CONTRACT_PATH,
  QUEST_EVIDENCE_PATH,
]);
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'";

function withDeprecationHeaders(response: Response, successorUrl: string): Response {
  const headers = new Headers(response.headers);
  headers.set("deprecation", "true");
  headers.set("link", `<${successorUrl}>; rel="successor-version"`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function fetchJsonAsset<T>(env: WorkerEnv, origin: string, assetPath: string): Promise<T> {
  const response = await env.ASSETS.fetch(new URL(assetPath, origin));
  if (!response.ok) {
    throw new Error(`Missing static bundle asset ${assetPath}: HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

async function fetchJsonAssetSafe<T>(env: WorkerEnv, origin: string, assetPath: string): Promise<T | null> {
  try {
    return await fetchJsonAsset<T>(env, origin, assetPath);
  } catch {
    return null;
  }
}

export function createWorkerFetch(options: WorkerFetchOptions = {}) {
  const rateLimiter = options.rateLimiter === undefined ? createRateLimiter(DEFAULT_MCP_RATE_LIMIT) : options.rateLimiter;
  const agentCardRateLimiter =
    options.agentCardRateLimiter === undefined
      ? options.rateLimiter === null
        ? null
        : createRateLimiter(DEFAULT_MCP_RATE_LIMIT)
      : options.agentCardRateLimiter;
  const getKey = options.rateLimitKey ?? defaultRateLimitKey;
  const publicOrigin = normalizeHttpsOrigin(options.publicOrigin ?? DEFAULT_PUBLIC_ORIGIN, "publicOrigin");
  const mcpOptions: PublicMcpOptions = { ...options, rateLimiter, rateLimitKey: getKey };

  const agentCardHandler = createKnowstorAgentCardHandler({
    publicOrigin,
    checkRateLimit: agentCardRateLimiter ? (req) => !agentCardRateLimiter.check(getKey(req)).allowed : undefined,
  });

  const embedContractHandler = createEmbedContractHandler({
    publicOrigin,
    allowedParents: options.allowedParents,
    rateLimiter,
    rateLimitKey: getKey,
  });

  const questEvidenceHandler = createQuestEvidenceHandler({
    allowedAudiences: options.allowedParents ?? DEFAULT_ALLOWED_PARENTS,
    ...options.questEvidence,
    rateLimiter:
      options.questEvidence?.rateLimiter !== undefined ? options.questEvidence.rateLimiter : rateLimiter,
    rateLimitKey: options.questEvidence?.rateLimitKey ?? getKey,
  });

  return async function fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
    const isLegacyHost = url.hostname.toLowerCase() === LEGACY_HOST;

    if (isLegacyHost && !LEGACY_DIRECT_PATHS.has(normalizedPath)) {
      const safePath = url.pathname.replace(/^\/+/, "/");
      const target = `${publicOrigin}${safePath}${url.search}`;
      return applySecurityHeaders(
        new Response(null, {
          status: 301,
          headers: {
            location: target,
            deprecation: "true",
            link: `<${target}>; rel="successor-version"`,
          },
        }),
        { cacheControl: "public, max-age=3600" },
      );
    }

    if (url.pathname === "/favicon.ico" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(null, { status: 204 });
    }
    if (normalizedPath === AGENT_CARD_PATH) {
      const cardResponse = await agentCardHandler(request);
      if (cardResponse) {
        return isLegacyHost ? withDeprecationHeaders(cardResponse, `${publicOrigin}${AGENT_CARD_PATH}`) : cardResponse;
      }
    }
    if (normalizedPath === EMBED_CONTRACT_PATH) {
      const contractResponse = await embedContractHandler(request, () =>
        fetchJsonAssetSafe<DirectoryAssetBundle>(env, url.origin, "/resources.json"),
      );
      if (contractResponse) {
        return isLegacyHost ? withDeprecationHeaders(contractResponse, `${publicOrigin}${EMBED_CONTRACT_PATH}`) : contractResponse;
      }
    }
    if (normalizedPath === QUEST_EVIDENCE_PATH) {
      const evidenceResponse = await questEvidenceHandler(request, () =>
        fetchJsonAssetSafe<DirectoryAssetBundle>(env, url.origin, "/resources.json"),
      );
      if (evidenceResponse) {
        return isLegacyHost ? withDeprecationHeaders(evidenceResponse, `${publicOrigin}${QUEST_EVIDENCE_PATH}`) : evidenceResponse;
      }
    }
    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      const mcpResponse = await handlePublicMcpHttp(
        request,
        {
          getResources: () => fetchJsonAsset<DirectoryAssetBundle>(env, url.origin, "/resources.json"),
          getAtlas: () => fetchJsonAssetSafe<AtlasAssetReport>(env, url.origin, "/atlas.json"),
          getAiMarkdown: async () => {
            const response = await env.ASSETS.fetch(new URL("/resources-ai.md", url.origin));
            return response.ok ? await response.text() : "";
          },
        },
        mcpOptions,
      );
      return isLegacyHost ? withDeprecationHeaders(mcpResponse, `${publicOrigin}/mcp`) : mcpResponse;
    }

    const assetResponse = await env.ASSETS.fetch(request);
    return applySecurityHeaders(assetResponse, { csp: STRICT_CSP, cacheControl: false });
  };
}

export default {
  fetch: createWorkerFetch(),

  async scheduled(_controller: unknown, env: WorkerEnv): Promise<void> {
    // 1-subrequest weekly heartbeat checking that static bundle assets remain readable.
    const check = await env.ASSETS.fetch("https://knowstor.internal/resources.json");
    if (!check.ok) {
      throw new Error(`Scheduled heartbeat failed: HTTP ${check.status}`);
    }
    const data = (await check.json()) as DirectoryAssetBundle;
    if (!data || typeof data.active_count !== "number" || data.active_count < 1) {
      throw new Error("Scheduled heartbeat failed: bundle has 0 active resources");
    }
  },
};
