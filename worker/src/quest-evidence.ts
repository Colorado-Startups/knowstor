// Pure Web Standards explore_resources quest-evidence helper and handler.
// Matches Character Kit CK-2 (site_quest_evidence/v1, v2, ML-DSA-65) wire format.
// Zero node:* imports.

import { isBlockedPrcHost } from "@colorado-startups/character-kit/registry";
import { applySecurityHeaders, readBoundedBody } from "@colorado-startups/character-kit/worker";
import { defaultRateLimitKey, type DirectoryAssetBundle, type PublicMcpRateLimiter } from "./mcp.ts";

export const EXPLORE_RESOURCES_QUEST_ID = "explore_resources";
export const KNOWSTOR_EVIDENCE_ISSUER = "cs:knowstor";
export const RESOURZEUS_EVIDENCE_ISSUER = KNOWSTOR_EVIDENCE_ISSUER;
export const QUEST_EVIDENCE_PATH = "/embed/quest-evidence";
export const QUEST_EVIDENCE_TOKEN_TYPE = "site_quest_evidence/v1";
export const QUEST_EVIDENCE_TOKEN_VERSION = "v2";
export const ML_DSA_65_ALGORITHM = "ML-DSA-65";
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
export const DEFAULT_EVIDENCE_TTL_SECONDS = 300;
export const DEFAULT_MAX_EVIDENCE_LIFETIME_SECONDS = 3600;
export const DEFAULT_EVIDENCE_CLOCK_SKEW_SECONDS = 30;
export const DEFAULT_MAX_EVIDENCE_BYTES = 16_384;
export const DEFAULT_EVIDENCE_REQUEST_BYTES = 16_384;

export const EXPLORE_RESOURCES_ACTIONS = [
  "directory_search",
  "resource_view",
  "guided_path_view",
  "search_resources",
  "guided_path",
  "by_category",
  "by_region",
  "resource_details",
  "directory_coverage",
] as const;

export type ExploreResourcesAction = (typeof EXPLORE_RESOURCES_ACTIONS)[number];

export interface ExploreResourcesEvidenceInput {
  action?: unknown;
  resourceId?: unknown;
  category?: unknown;
  region?: unknown;
  stage?: unknown;
  matchCount?: unknown;
}

export interface QuestEvidenceSigningKey {
  kid: string;
  privateKey: CryptoKey;
}

export interface QuestEvidenceVerifyKey {
  kid: string;
  publicKey: CryptoKey;
  issuers?: readonly string[];
}

export interface QuestEvidenceClaims {
  typ: typeof QUEST_EVIDENCE_TOKEN_TYPE;
  quest_id: typeof EXPLORE_RESOURCES_QUEST_ID;
  sub: string;
  iss: string;
  aud: string | readonly string[];
  evidence: string;
  jti?: string;
  iat: number;
  exp: number;
}

export type VerifyQuestEvidenceResult =
  | {
      ok: true;
      version: typeof QUEST_EVIDENCE_TOKEN_VERSION;
      algorithm: typeof ML_DSA_65_ALGORITHM;
      kid: string;
      claims: QuestEvidenceClaims;
    }
  | {
      ok: false;
      code:
        | "TOKEN_TOO_LARGE"
        | "MALFORMED_TOKEN"
        | "UNSUPPORTED_VERSION"
        | "INVALID_SIGNATURE"
        | "UNKNOWN_KID"
        | "INVALID_PAYLOAD"
        | "INVALID_TOKEN_TYPE"
        | "INVALID_CLAIMS"
        | "LIFETIME_EXCEEDED"
        | "TOKEN_EXPIRED"
        | "TOKEN_FROM_FUTURE"
        | "AUDIENCE_MISMATCH"
        | "ISSUER_MISMATCH"
        | "SUBJECT_MISMATCH"
        | "QUEST_MISMATCH"
        | "UNSUPPORTED_ALGORITHM";
      message: string;
    };

export type QuestEvidenceCallerAuthResult =
  | { ok: true; sub: string }
  | { ok: false; status?: 401 | 403; error?: string };

export interface QuestEvidenceHandlerOptions {
  signingKey?: QuestEvidenceSigningKey | null;
  verifyCaller?: ((request: Request) => Promise<QuestEvidenceCallerAuthResult> | QuestEvidenceCallerAuthResult) | null;
  allowedAudiences?: readonly string[];
  issuer?: string;
  ttlSeconds?: number;
  maxBodyBytes?: number;
  rateLimiter?: PublicMcpRateLimiter | null;
  rateLimitKey?: (request: Request) => string;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ACTION_SET = new Set<string>(EXPLORE_RESOURCES_ACTIONS);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const KID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ISSUER_RE = /^[a-z][a-z0-9._:-]{0,127}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_OR_WS_RE = /[\s\u0000-\u001f\u007f]/;
const MAX_EVIDENCE_LENGTH = 512;
const MAX_BUILT_EVIDENCE_LENGTH = 256;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_AUDIENCE_ITEMS = 16;
const MAX_MATCH_COUNT = 10_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasUnsafeKeyRecursive(root: unknown): boolean {
  const visited = new WeakSet<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object") continue;
    if (visited.has(current)) continue;
    visited.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const key of Object.keys(current as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(key)) return true;
      stack.push((current as Record<string, unknown>)[key]);
    }
  }
  return false;
}

function isValidIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_IDENTIFIER_LENGTH &&
    value.trim() === value &&
    !CONTROL_OR_WS_RE.test(value)
  );
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL_RE.test(input) || input.length % 4 === 1) return null;
  const padded = input.replaceAll("-", "+").replaceAll("_", "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  try {
    const binary = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (bytesToBase64Url(bytes) !== input) return null;
    return bytes;
  } catch {
    return null;
  }
}

function generateJti(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

function parseAudienceValue(value: unknown): string | string[] | null {
  if (isValidIdentifier(value)) return value;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AUDIENCE_ITEMS) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (!isValidIdentifier(item)) return null;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function parseExpectedList(expected: string | readonly string[]): string[] | null {
  if (typeof expected === "string") {
    return isValidIdentifier(expected) ? [expected] : null;
  }
  if (!Array.isArray(expected) || expected.length === 0) return null;
  const out: string[] = [];
  for (const item of expected) {
    if (!isValidIdentifier(item)) return null;
    out.push(item);
  }
  return out;
}

function matchesAudience(aud: string | readonly string[], expectedList: readonly string[]): boolean {
  if (typeof aud === "string") return expectedList.includes(aud);
  return aud.some((entry) => expectedList.includes(entry));
}

export function normalizeHttpsOrigin(rawOrigin: string, label: string): string {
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

function evidenceCorsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Accept, Authorization, X-Verified-Session",
  };
}

function evidenceJsonResponse(payload: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return applySecurityHeaders(
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...evidenceCorsHeaders(),
        ...extraHeaders,
      },
    }),
    { cacheControl: "no-store" },
  );
}

/**
 * Checks whether WebCrypto supports FIPS 204 ML-DSA-65 signing and verification in this runtime.
 */
export function isMlDsa65Supported(): boolean {
  const ctor = (globalThis as { SubtleCrypto?: { supports?: (op: string, alg: string) => boolean } }).SubtleCrypto;
  if (typeof ctor?.supports === "function") {
    try {
      return ctor.supports("sign", ML_DSA_65_ALGORITHM) && ctor.supports("verify", ML_DSA_65_ALGORITHM);
    } catch {
      return false;
    }
  }
  return false;
}

function assertMlDsa65Supported(): void {
  if (!isMlDsa65Supported()) {
    throw new Error(
      `WebCrypto ${ML_DSA_65_ALGORITHM} is unavailable in this runtime. Enable webcrypto_modern_algorithms in Workers or use Node.js >= 26.`,
    );
  }
}

/**
 * Builds a deterministic, bounded explore_resources evidence string without reflecting untrusted inputs.
 */
export function buildExploreResourcesEvidence(
  input: ExploreResourcesEvidenceInput,
  bundle?: DirectoryAssetBundle | null,
): { ok: true; evidence: string } | { ok: false; error: string } {
  if (!isPlainObject(input)) {
    return { ok: false, error: "invalid_input" };
  }
  const action = typeof input.action === "string" ? input.action.trim() : "";
  if (!ACTION_SET.has(action)) {
    return { ok: false, error: "invalid_action" };
  }

  const parts: string[] = [`action=${action}`];
  const activeResources = bundle ? (bundle.resources ?? []).filter((r) => r.status === "active") : [];

  if (input.resourceId !== undefined && input.resourceId !== null && input.resourceId !== "") {
    if (typeof input.resourceId !== "string") return { ok: false, error: "invalid_resource_id" };
    const cleanId = input.resourceId.trim().toLowerCase();
    if (!SLUG_RE.test(cleanId)) return { ok: false, error: "invalid_resource_id" };
    if (bundle) {
      const found = activeResources.find((r) => r.id.toLowerCase() === cleanId);
      if (!found) return { ok: false, error: "unknown_or_inactive_resource" };
      parts.push(`resource_id=${found.id.toLowerCase()}`);
    } else {
      parts.push(`resource_id=${cleanId}`);
    }
  }

  if (input.category !== undefined && input.category !== null && input.category !== "") {
    if (typeof input.category !== "string") return { ok: false, error: "invalid_category" };
    const cleanCat = input.category.trim().toLowerCase();
    if (!SLUG_RE.test(cleanCat)) return { ok: false, error: "invalid_category" };
    if (bundle) {
      const known = new Set([
        ...activeResources.map((r) => r.category.toLowerCase()),
        ...Object.keys(bundle.counts?.category ?? {}).map((k) => k.toLowerCase()),
      ]);
      if (known.has(cleanCat)) parts.push(`category=${cleanCat}`);
    } else {
      parts.push(`category=${cleanCat}`);
    }
  }

  if (input.region !== undefined && input.region !== null && input.region !== "") {
    if (typeof input.region !== "string") return { ok: false, error: "invalid_region" };
    const cleanRegion = input.region.trim().toLowerCase();
    if (!SLUG_RE.test(cleanRegion)) return { ok: false, error: "invalid_region" };
    if (bundle) {
      const known = new Set<string>([
        ...(Array.isArray(bundle.broad_regions) ? bundle.broad_regions.map((r) => r.toLowerCase()) : []),
        ...(bundle.default_region ? [bundle.default_region.toLowerCase()] : []),
        ...activeResources.map((r) => r.region.toLowerCase()),
        ...Object.keys(bundle.counts?.region ?? {}).map((k) => k.toLowerCase()),
      ]);
      if (known.has(cleanRegion)) parts.push(`region=${cleanRegion}`);
    } else {
      parts.push(`region=${cleanRegion}`);
    }
  }

  if (input.stage !== undefined && input.stage !== null && input.stage !== "") {
    if (typeof input.stage !== "string") return { ok: false, error: "invalid_stage" };
    const cleanStage = input.stage.trim().toLowerCase();
    if (!SLUG_RE.test(cleanStage)) return { ok: false, error: "invalid_stage" };
    if (bundle) {
      const known = new Set([
        "idea",
        "validate",
        "launch",
        "grow",
        "growth",
        "fundraise",
        "support",
        ...activeResources.map((r) => r.stage.toLowerCase()),
        ...Object.keys(bundle.counts?.stage ?? {}).map((k) => k.toLowerCase()),
      ]);
      if (known.has(cleanStage)) parts.push(`stage=${cleanStage}`);
    } else {
      parts.push(`stage=${cleanStage}`);
    }
  }

  if (input.matchCount !== undefined && input.matchCount !== null) {
    if (
      typeof input.matchCount !== "number" ||
      !Number.isInteger(input.matchCount) ||
      input.matchCount < 0 ||
      input.matchCount > MAX_MATCH_COUNT
    ) {
      return { ok: false, error: "invalid_match_count" };
    }
    parts.push(`matches=${input.matchCount}`);
  }

  const evidence = `${EXPLORE_RESOURCES_QUEST_ID}:${parts.join(";")}`;
  if (evidence.length > MAX_BUILT_EVIDENCE_LENGTH) {
    return { ok: false, error: "evidence_too_long" };
  }
  return { ok: true, evidence };
}

/**
 * Signs an explore_resources quest-evidence token in Character Kit v2 ML-DSA-65 format.
 */
export async function signExploreResourcesEvidence(
  claims: {
    sub: string;
    aud: string | readonly string[];
    evidence: string;
    iss?: string;
    jti?: string;
  },
  signingKey: QuestEvidenceSigningKey,
  options: { ttlSeconds?: number; nowSeconds?: number; maxTokenBytes?: number } = {},
): Promise<string> {
  assertMlDsa65Supported();
  if (!isPlainObject(claims) || hasUnsafeKeyRecursive(claims)) {
    throw new TypeError("claims must be a safe plain object");
  }
  if (!isPlainObject(signingKey) || typeof signingKey.kid !== "string" || !KID_RE.test(signingKey.kid)) {
    throw new TypeError("signingKey.kid must match /^[A-Za-z0-9_-]{1,64}$/");
  }
  if (!signingKey.privateKey) {
    throw new TypeError("signingKey.privateKey is required");
  }
  if (!isValidIdentifier(claims.sub)) {
    throw new TypeError("claims.sub must be a valid identifier");
  }
  const iss = claims.iss ?? KNOWSTOR_EVIDENCE_ISSUER;
  if (!isValidIdentifier(iss) || !ISSUER_RE.test(iss)) {
    throw new TypeError("claims.iss must be a valid issuer identifier");
  }
  const aud = parseAudienceValue(claims.aud);
  if (!aud) {
    throw new TypeError("claims.aud must be a valid identifier or non-empty identifier array");
  }
  if (
    typeof claims.evidence !== "string" ||
    claims.evidence.trim().length === 0 ||
    claims.evidence.length > MAX_EVIDENCE_LENGTH ||
    CONTROL_RE.test(claims.evidence)
  ) {
    throw new TypeError(`claims.evidence must be a non-empty string up to ${MAX_EVIDENCE_LENGTH} characters`);
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_EVIDENCE_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > DEFAULT_MAX_EVIDENCE_LIFETIME_SECONDS) {
    throw new TypeError(`ttlSeconds must be an integer between 1 and ${DEFAULT_MAX_EVIDENCE_LIFETIME_SECONDS}`);
  }
  const nowSeconds = Math.floor(options.nowSeconds ?? Date.now() / 1000);
  if (!Number.isFinite(nowSeconds)) {
    throw new TypeError("nowSeconds must be finite");
  }

  const jti = claims.jti !== undefined ? claims.jti : generateJti();
  if (!isValidIdentifier(jti)) {
    throw new TypeError("claims.jti must be a valid identifier");
  }

  const payload: QuestEvidenceClaims = {
    typ: QUEST_EVIDENCE_TOKEN_TYPE,
    quest_id: EXPLORE_RESOURCES_QUEST_ID,
    sub: claims.sub,
    iss,
    aud,
    evidence: claims.evidence.trim(),
    jti,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };

  const payloadB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `${QUEST_EVIDENCE_TOKEN_VERSION}.${signingKey.kid}.${payloadB64}`;
  const sig = await globalThis.crypto.subtle.sign(
    ML_DSA_65_ALGORITHM as AlgorithmIdentifier,
    signingKey.privateKey,
    textEncoder.encode(signingInput),
  );
  const token = `${signingInput}.${bytesToBase64Url(new Uint8Array(sig))}`;
  const maxBytes = options.maxTokenBytes ?? DEFAULT_MAX_EVIDENCE_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxTokenBytes must be a positive integer");
  }
  if (token.length > maxBytes || textEncoder.encode(token).byteLength > maxBytes) {
    throw new Error(`Signed quest evidence exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  return token;
}

/**
 * Verifies a v2 ML-DSA-65 explore_resources quest-evidence token.
 * Payload JSON is decoded strictly after cryptographic signature verification succeeds.
 */
export async function verifyExploreResourcesEvidence(
  token: string,
  keyring: ReadonlyArray<QuestEvidenceVerifyKey>,
  options: {
    expectedIss?: string | readonly string[];
    expectedAud?: string | readonly string[];
    expectedSub?: string;
    nowSeconds?: number;
    clockSkewSeconds?: number;
    maxLifetimeSeconds?: number;
    maxTokenBytes?: number;
  } = {},
): Promise<VerifyQuestEvidenceResult> {
  const maxBytes = options.maxTokenBytes ?? DEFAULT_MAX_EVIDENCE_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    return { ok: false, code: "TOKEN_TOO_LARGE", message: "maxTokenBytes must be a positive integer" };
  }
  if (typeof token !== "string" || token.length === 0) {
    return { ok: false, code: "MALFORMED_TOKEN", message: "Evidence token must be a non-empty string" };
  }
  if (token.length > maxBytes || textEncoder.encode(token).byteLength > maxBytes) {
    return { ok: false, code: "TOKEN_TOO_LARGE", message: "Evidence token exceeds maximum allowed size" };
  }

  const parts = token.split(".");
  if (parts.length !== 4) {
    return { ok: false, code: "MALFORMED_TOKEN", message: "Evidence token must have exactly 4 dot-separated segments" };
  }
  const [version, kid, payloadB64, sigB64] = parts;
  if (version !== QUEST_EVIDENCE_TOKEN_VERSION) {
    return { ok: false, code: "UNSUPPORTED_VERSION", message: "Unsupported evidence token version" };
  }
  if (!KID_RE.test(kid) || payloadB64.length === 0 || sigB64.length === 0) {
    return { ok: false, code: "MALFORMED_TOKEN", message: "Evidence token header or segment encoding is invalid" };
  }

  const sigBytes = base64UrlToBytes(sigB64);
  if (!sigBytes) {
    return { ok: false, code: "MALFORMED_TOKEN", message: "Evidence token signature encoding is invalid" };
  }
  if (sigBytes.byteLength !== ML_DSA_65_SIGNATURE_BYTES) {
    return { ok: false, code: "INVALID_SIGNATURE", message: "Invalid ML-DSA-65 signature length" };
  }

  if (!Array.isArray(keyring)) {
    return { ok: false, code: "UNKNOWN_KID", message: "Keyring must be an array" };
  }
  const keyEntry = keyring.find((entry) => entry && entry.kid === kid && entry.publicKey);
  if (!keyEntry) {
    return { ok: false, code: "UNKNOWN_KID", message: "Unknown ML-DSA-65 key id" };
  }
  if (!isMlDsa65Supported()) {
    return { ok: false, code: "UNSUPPORTED_ALGORITHM", message: "WebCrypto ML-DSA-65 is unavailable in this runtime" };
  }

  const signingInput = textEncoder.encode(`${version}.${kid}.${payloadB64}`);
  let signatureValid = false;
  try {
    signatureValid = await globalThis.crypto.subtle.verify(
      ML_DSA_65_ALGORITHM as AlgorithmIdentifier,
      keyEntry.publicKey,
      sigBytes,
      signingInput,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return { ok: false, code: "INVALID_SIGNATURE", message: "Invalid ML-DSA-65 signature" };
  }

  const payloadBytes = base64UrlToBytes(payloadB64);
  if (!payloadBytes) {
    return { ok: false, code: "INVALID_PAYLOAD", message: "Evidence token payload encoding is invalid" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return { ok: false, code: "INVALID_PAYLOAD", message: "Evidence token payload is not valid UTF-8 JSON" };
  }
  if (!isPlainObject(parsed) || hasUnsafeKeyRecursive(parsed)) {
    return { ok: false, code: "INVALID_PAYLOAD", message: "Evidence token payload must be a safe plain object" };
  }
  if (parsed.typ !== QUEST_EVIDENCE_TOKEN_TYPE) {
    return { ok: false, code: "INVALID_TOKEN_TYPE", message: "Unexpected evidence token type" };
  }

  const aud = parseAudienceValue(parsed.aud);
  const { quest_id: questId, sub, iss, evidence, jti, iat, exp } = parsed;
  if (
    typeof questId !== "string" ||
    !isValidIdentifier(sub) ||
    !isValidIdentifier(iss) ||
    !aud ||
    typeof evidence !== "string" ||
    evidence.trim().length === 0 ||
    evidence.length > MAX_EVIDENCE_LENGTH ||
    CONTROL_RE.test(evidence) ||
    (jti !== undefined && !isValidIdentifier(jti)) ||
    typeof iat !== "number" ||
    !Number.isFinite(iat) ||
    typeof exp !== "number" ||
    !Number.isFinite(exp) ||
    exp < iat
  ) {
    return { ok: false, code: "INVALID_CLAIMS", message: "Evidence token claims are missing or malformed" };
  }
  if (questId !== EXPLORE_RESOURCES_QUEST_ID) {
    return { ok: false, code: "QUEST_MISMATCH", message: "Evidence token quest_id does not match explore_resources" };
  }

  const maxLifetime = options.maxLifetimeSeconds ?? DEFAULT_MAX_EVIDENCE_LIFETIME_SECONDS;
  if (!Number.isInteger(maxLifetime) || maxLifetime < 1 || exp - iat > maxLifetime) {
    return { ok: false, code: "LIFETIME_EXCEEDED", message: "Evidence token lifetime exceeds maximum allowed duration" };
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? DEFAULT_EVIDENCE_CLOCK_SKEW_SECONDS;
  if (!Number.isFinite(now) || !Number.isFinite(skew) || skew < 0) {
    return { ok: false, code: "TOKEN_EXPIRED", message: "Invalid verification clock configuration" };
  }
  if (exp <= now - skew) {
    return { ok: false, code: "TOKEN_EXPIRED", message: "Evidence token has expired" };
  }
  if (iat > now + skew) {
    return { ok: false, code: "TOKEN_FROM_FUTURE", message: "Evidence token iat is in the future" };
  }

  const expectedIss = options.expectedIss ?? KNOWSTOR_EVIDENCE_ISSUER;
  const allowedIss = parseExpectedList(expectedIss);
  if (!allowedIss || !allowedIss.includes(iss)) {
    return { ok: false, code: "ISSUER_MISMATCH", message: "Evidence token issuer does not match" };
  }
  if (keyEntry.issuers !== undefined && (!Array.isArray(keyEntry.issuers) || !keyEntry.issuers.includes(iss))) {
    return { ok: false, code: "ISSUER_MISMATCH", message: "Signing key is not authorized for evidence issuer" };
  }

  if (options.expectedAud !== undefined) {
    const allowedAud = parseExpectedList(options.expectedAud);
    if (!allowedAud || !matchesAudience(aud, allowedAud)) {
      return { ok: false, code: "AUDIENCE_MISMATCH", message: "Evidence token audience does not match" };
    }
  }
  if (options.expectedSub !== undefined && sub !== options.expectedSub) {
    return { ok: false, code: "SUBJECT_MISMATCH", message: "Evidence token subject does not match" };
  }

  return {
    ok: true,
    version: QUEST_EVIDENCE_TOKEN_VERSION,
    algorithm: ML_DSA_65_ALGORITHM,
    kid,
    claims: {
      typ: QUEST_EVIDENCE_TOKEN_TYPE,
      quest_id: EXPLORE_RESOURCES_QUEST_ID,
      sub,
      iss,
      aud,
      evidence: evidence.trim(),
      ...(jti !== undefined ? { jti } : {}),
      iat,
      exp,
    },
  };
}

/**
 * Creates a fail-closed Worker handler for /embed/quest-evidence.
 * Never adds login, password, or Passkey portals; requires an injected caller verifier and signing key.
 */
export function createQuestEvidenceHandler(options: QuestEvidenceHandlerOptions = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_EVIDENCE_REQUEST_BYTES;
  const issuer = options.issuer ?? KNOWSTOR_EVIDENCE_ISSUER;
  const allowedAudiences: string[] = [];
  const seenAudiences = new Set<string>();
  for (const raw of options.allowedAudiences ?? []) {
    const safe = normalizeHttpsOrigin(raw, "allowedAudiences[]");
    if (!seenAudiences.has(safe)) {
      seenAudiences.add(safe);
      allowedAudiences.push(safe);
    }
  }
  const allowedAudienceSet = new Set(allowedAudiences);
  const getKey = options.rateLimitKey ?? defaultRateLimitKey;

  return async function handleQuestEvidenceRequest(
    request: Request,
    getBundle: () => Promise<DirectoryAssetBundle | null>,
  ): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname.replace(/\/+$/, "") !== QUEST_EVIDENCE_PATH) {
      return null;
    }

    if (request.method === "OPTIONS") {
      return applySecurityHeaders(
        new Response(null, {
          status: 204,
          headers: {
            allow: "POST, OPTIONS",
            ...evidenceCorsHeaders(),
          },
        }),
        { cacheControl: "no-store" },
      );
    }

    if (request.method !== "POST") {
      return evidenceJsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST, OPTIONS" });
    }

    if (options.rateLimiter) {
      const rate = options.rateLimiter.check(getKey(request));
      if (!rate.allowed) {
        return evidenceJsonResponse(
          { error: "rate_limited", retry_after_seconds: rate.retryAfterSec },
          429,
          { "retry-after": String(rate.retryAfterSec) },
        );
      }
    }

    const bodyRead = await readBoundedBody(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return evidenceJsonResponse({ error: bodyRead.error }, bodyRead.status);
    }

    if (!options.signingKey || typeof options.verifyCaller !== "function") {
      return evidenceJsonResponse(
        {
          error: "quest_evidence_signing_unconfigured",
          quest_id: EXPLORE_RESOURCES_QUEST_ID,
          issuer,
          verification_modes: ["signed_evidence", "server_action"],
        },
        501,
      );
    }

    const auth = await options.verifyCaller(request);
    if (!auth.ok) {
      const status = auth.status === 403 ? 403 : 401;
      const extra: Record<string, string> = status === 401 ? { "www-authenticate": 'Bearer error="invalid_token"' } : {};
      return evidenceJsonResponse({ error: auth.error ?? "unauthorized" }, status, extra);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      return evidenceJsonResponse({ error: "invalid_json" }, 400);
    }
    if (!isPlainObject(parsed) || hasUnsafeKeyRecursive(parsed)) {
      return evidenceJsonResponse({ error: "invalid_request" }, 400);
    }

    let rawAud: string | null = null;
    if (typeof parsed.aud === "string") {
      try {
        rawAud = normalizeHttpsOrigin(parsed.aud, "aud");
      } catch {
        rawAud = null;
      }
    }
    if (!rawAud || allowedAudienceSet.size === 0 || !allowedAudienceSet.has(rawAud)) {
      return evidenceJsonResponse({ error: "invalid_audience" }, 400);
    }

    const bundle = await getBundle();
    const built = buildExploreResourcesEvidence(
      {
        action: parsed.action,
        resourceId: parsed.resourceId,
        category: parsed.category,
        region: parsed.region,
        stage: parsed.stage,
        matchCount: parsed.matchCount,
      },
      bundle,
    );
    if (!built.ok) {
      return evidenceJsonResponse({ error: built.error }, 400);
    }

    if (!isMlDsa65Supported()) {
      return evidenceJsonResponse({ error: "ml_dsa_65_unavailable" }, 501);
    }

    const token = await signExploreResourcesEvidence(
      {
        sub: auth.sub,
        aud: rawAud,
        iss: issuer,
        evidence: built.evidence,
      },
      options.signingKey,
      { ttlSeconds: options.ttlSeconds },
    );

    return evidenceJsonResponse(
      {
        quest_id: EXPLORE_RESOURCES_QUEST_ID,
        token_type: QUEST_EVIDENCE_TOKEN_TYPE,
        version: QUEST_EVIDENCE_TOKEN_VERSION,
        algorithm: ML_DSA_65_ALGORITHM,
        issuer,
        aud: rawAud,
        evidence: built.evidence,
        token,
      },
      200,
    );
  };
}
