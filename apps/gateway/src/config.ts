import * as dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import crypto from "node:crypto";
import { createRequire } from "node:module";

// Single source of truth for the gateway version — read from this workspace's
// package.json instead of hardcoding a string in 3 places (they had drifted:
// app.ts said 1.11.3 while package.json said 1.11.4).
const _require = createRequire(import.meta.url);
export const APP_VERSION: string = (_require("../package.json") as { version?: string }).version ?? "0.0.0";

// Load .env from repo root regardless of cwd (npm run dev -w apps/gateway sets cwd to apps/gateway)
let loadedEnvPath: string | null = null;
try {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const candidates = [
    path.resolve(".env"),
    path.resolve(path.join(process.cwd(), ".env")),
    path.resolve(path.join(__dirname, "../../../.env")),
    path.resolve(path.join(__dirname, "../../.env")),
    path.resolve("/app/.env"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p });
      loadedEnvPath = p;
      break;
    }
  }
  // Fallback to default dotenv (cwd)
  if (!process.env.MASTER_KEY) dotenv.config();
} catch {
  /* ignore: dotenv fallback */
  dotenv.config();
}

export function isValidMasterKey(v: string | undefined): boolean {
  return typeof v === "string"
    && /^fgk-master-[0-9a-f]{32}$/i.test(v)
    && !isObviouslyWeakHex(v.slice("fgk-master-".length));
}
export function isValidEncryptionKey(v: string | undefined): boolean {
  return typeof v === "string"
    && /^[0-9a-f]{64}$/i.test(v)
    && !isObviouslyWeakHex(v);
}
function isObviouslyWeakHex(v: string): boolean {
  if (/^([0-9a-f])\1+$/i.test(v)) return true;
  const normalized = v.toLowerCase();
  const placeholders = [
    "0123456789abcdef0123456789abcdef",
    "abcdef0123456789abcdef0123456789",
    "fedcba9876543210fedcba9876543210",
    "0123456789abcdef".repeat(4),
    "abcdef0123456789".repeat(4),
    "fedcba9876543210".repeat(4),
  ];
  return placeholders.includes(normalized)
    || normalized === "0".repeat(normalized.length);
}
function isPlaceholderMaster(v: string | undefined): boolean { return !isValidMasterKey(v); }
function isPlaceholderEncryption(v: string | undefined): boolean { return !isValidEncryptionKey(v); }

export function validateSecretConfiguration(
  masterKey: string | undefined,
  encryptionKey: string | undefined,
  nodeEnv: string | undefined,
): void {
  if (nodeEnv !== "production") return;
  if (!isValidMasterKey(masterKey)) {
    throw new Error("MASTER_KEY must be a well-formed fgk-master key with 32 hexadecimal characters in production.");
  }
  if (!isValidEncryptionKey(encryptionKey)) {
    throw new Error("ENCRYPTION_KEY must be exactly 64 hexadecimal characters in production.");
  }
}

export function writePrivateAtomic(target: string, contents: string, restrictDirectory = true): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (restrictDirectory && process.platform !== "win32") fs.chmodSync(dir, 0o700);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error("Refusing to replace a symlinked secret file.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, target);
    if (process.platform !== "win32") fs.chmodSync(target, 0o600);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* keep original failure */ }
    throw error;
  }
}

export function gatewayKeyPersistencePath(loadedEnvPath: string | null, dataDir?: string): string {
  const configuredDir = dataDir?.trim();
  if (configuredDir) return path.join(path.resolve(configuredDir), ".gateway-keys.json");
  if (loadedEnvPath) return loadedEnvPath;
  return path.resolve("data/.gateway-keys.json");
}

function tryLoadPersistedFallback(): void {
  // If .env missing (Docker without env_file), reuse keys from data/.gateway-keys.json
  if (!isPlaceholderMaster(process.env.MASTER_KEY) && !isPlaceholderEncryption(process.env.ENCRYPTION_KEY)) return;
  const candidates = [
    process.env.GHOST0_GATEWAY_DATA_DIR?.trim()
      ? path.join(path.resolve(process.env.GHOST0_GATEWAY_DATA_DIR.trim()), ".gateway-keys.json")
      : "",
    path.resolve("data/.gateway-keys.json"),
    path.resolve(path.join(process.cwd(), "data/.gateway-keys.json")),
    path.resolve("/app/data/.gateway-keys.json"),
  ];
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    candidates.unshift(path.resolve(path.join(__dirname, "../../../data/.gateway-keys.json")));
    candidates.unshift(path.resolve(path.join(__dirname, "../../data/.gateway-keys.json")));
  } catch { /* ignore: __dirname unavailable */ }
  const ghost0DataDir = process.env.GHOST0_GATEWAY_DATA_DIR?.trim();
  if (ghost0DataDir) {
    const preferred = path.join(path.resolve(ghost0DataDir), ".gateway-keys.json");
    const existingIndex = candidates.indexOf(preferred);
    if (existingIndex >= 0) candidates.splice(existingIndex, 1);
    candidates.unshift(preferred);
  }
  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(p) && !fs.lstatSync(p).isSymbolicLink()) {
        const j = JSON.parse(fs.readFileSync(p, "utf-8")) as Record<string, unknown>;
        if (isPlaceholderMaster(process.env.MASTER_KEY) && isValidMasterKey(j.MASTER_KEY as string)) process.env.MASTER_KEY = j.MASTER_KEY as string;
        if (isPlaceholderEncryption(process.env.ENCRYPTION_KEY) && isValidEncryptionKey(j.ENCRYPTION_KEY as string)) process.env.ENCRYPTION_KEY = j.ENCRYPTION_KEY as string;
        if (!isPlaceholderMaster(process.env.MASTER_KEY) || !isPlaceholderEncryption(process.env.ENCRYPTION_KEY)) {
          if (process.platform !== "win32") fs.chmodSync(p, 0o600);
          console.warn("[config] Restored persisted Gateway key material.");
          break;
        }
      }
    } catch { /* ignore: key file unreadable */ }
  }
}
function ensureKeysAutoGenerated() {
  validateSecretConfiguration(process.env.MASTER_KEY, process.env.ENCRYPTION_KEY, process.env.NODE_ENV);
  let changed = false;
  if (isPlaceholderMaster(process.env.MASTER_KEY)) {
    const gen = `fgk-master-${crypto.randomBytes(16).toString("hex")}`;
    process.env.MASTER_KEY = gen;
    changed = true;
    console.warn("[config] Generated a cryptographically random MASTER_KEY.");
  }
  if (isPlaceholderEncryption(process.env.ENCRYPTION_KEY)) {
    const gen = crypto.randomBytes(32).toString("hex");
    process.env.ENCRYPTION_KEY = gen;
    changed = true;
    console.warn("[config] Generated a cryptographically random ENCRYPTION_KEY.");
  }
  if (changed && loadedEnvPath && !process.env.GHOST0_GATEWAY_DATA_DIR?.trim()) {
    try {
      let content = fs.readFileSync(loadedEnvPath, "utf-8");
      if (process.env.MASTER_KEY) {
        if (content.includes("MASTER_KEY=")) content = content.replace(/^MASTER_KEY=.*$/m, `MASTER_KEY=${process.env.MASTER_KEY}`);
        else content += `\nMASTER_KEY=${process.env.MASTER_KEY}\n`;
      }
      if (process.env.ENCRYPTION_KEY) {
        if (content.includes("ENCRYPTION_KEY=")) content = content.replace(/^ENCRYPTION_KEY=.*$/m, `ENCRYPTION_KEY=${process.env.ENCRYPTION_KEY}`);
        else content += `\nENCRYPTION_KEY=${process.env.ENCRYPTION_KEY}\n`;
      }
      writePrivateAtomic(loadedEnvPath, content, false);
      console.warn("[config] Persisted generated Gateway keys to the environment file.");
    } catch {
      throw new Error("Could not persist generated Gateway keys to the environment file.");
    }
  } else if (changed) {
    // No .env file found (e.g. Docker without env_file) — persist to data dir for next restart
    try {
      const target = gatewayKeyPersistencePath(loadedEnvPath, process.env.GHOST0_GATEWAY_DATA_DIR);
      writePrivateAtomic(target, JSON.stringify({ MASTER_KEY: process.env.MASTER_KEY, ENCRYPTION_KEY: process.env.ENCRYPTION_KEY }, null, 2) + "\n");
      console.warn("[config] Persisted generated Gateway keys to the configured data directory.");
    } catch {
      throw new Error("Could not persist generated Gateway keys to the configured data directory.");
    }
  }
}
tryLoadPersistedFallback();
ensureKeysAutoGenerated();

/** Default fallback order (single tier). Single source — parseTiers() reuses it. */
export const DEFAULT_FALLBACK_TIER: readonly string[] = [
  "kiraai",
  "pollinations",
  "llm7-io",
  "kilo-code",
  "agnes-ai",
  "ollama-cloud",
  "nvidia-nim",
  "orcarouter",
  "openrouter",
  "unorouter",
  "commandcode",
  "claude-code",
  "codex",
  "groq",
  "cerebras",
  "google-gemini",
  "github-models",
  "modelscope",
  "chutes-ai",
  "sambanova",
  "siliconflow",
  "cohere",
  "mistral-ai",
  "cloudflare-workers-ai",
  "ovhcloud-ai-endpoints",
  "aion-labs",
  "z-ai-zhipu-ai",
  "experientiallabs",
  "opencode",
  "freeai",
  "cline",
  "b-ai",
  "tokenharbor",
  "together",
  "fireworks",
  "novita",
  "deepseek",
  "grok-xai",
  "alibaba-cloud-model-studio",
  "nscale",
  "nebius",
  "ai21-labs",
  "anthropic",
  "routeway",
  "ainative",
  "huggingface",
  "longcat",
  "navy",
  "aihorde",
];

function parseTiers(): string[][] {
  try {
    const raw = process.env.FALLBACK_TIERS;
    if (!raw) return [[...DEFAULT_FALLBACK_TIER]];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return [[...DEFAULT_FALLBACK_TIER]];
    // Validate: array of arrays of non-empty strings, cap size to prevent DoS
    const tiers: string[][] = [];
    for (const tier of parsed) {
      if (!Array.isArray(tier)) return [[...DEFAULT_FALLBACK_TIER]];
      const clean = tier.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 60);
      if (clean.length === 0) return [[...DEFAULT_FALLBACK_TIER]];
      tiers.push(clean);
      if (tiers.length >= 8) break;
    }
    return tiers;
  } catch {
    return [[...DEFAULT_FALLBACK_TIER]];
  }
}

function parseKeys(env: string | undefined): string[] {
  if (!env) return [];
  return env.split(",").map((s) => s.trim()).filter(Boolean);
}

function parseBoolEnv(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

/**
 * Resolve CORS_ORIGIN with a production fail-fast: a wildcard origin exposes
 * the gateway (including admin /api/* responses) to any website. Dev keeps "*"
 * for DX. Exported for testing.
 */
export function resolveCorsOrigin(
  origin: string | undefined,
  nodeEnv: string | undefined,
  exposeBootstrap: string | undefined = process.env.EXPOSE_BOOTSTRAP,
): string {
  const resolved = origin || "*";
  const bootstrapEnabled = /^(1|true|yes|on)$/i.test(exposeBootstrap?.trim() || "");
  if (resolved === "*" && ((nodeEnv || "development") === "production" || bootstrapEnabled)) {
    throw new Error(
      "[config] CORS_ORIGIN=* is not allowed in production or when bootstrap key exposure is enabled; set an explicit frontend origin.",
    );
  }
  if (resolved !== "*") {
    try {
      const parsed = new URL(resolved);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== resolved || parsed.username || parsed.password) {
        throw new Error("invalid origin");
      }
    } catch {
      throw new Error("[config] CORS_ORIGIN must be a single valid http(s) origin without a path, credentials, query, or fragment.");
    }
  }
  return resolved;
}

export const config = {
  port: parseInt(process.env.PORT || "7373", 10),
  nodeEnv: process.env.NODE_ENV || "development",
  appVersion: APP_VERSION,
  logLevel: process.env.LOG_LEVEL || "info",
  corsOrigin: resolveCorsOrigin(process.env.CORS_ORIGIN, process.env.NODE_ENV, process.env.EXPOSE_BOOTSTRAP),
  databaseUrl: process.env.DATABASE_URL || "file:./data.db",
  redisUrl: process.env.REDIS_URL || "",
  masterKey: process.env.MASTER_KEY!,
  encryptionKey: process.env.ENCRYPTION_KEY!,
  defaultModel: process.env.DEFAULT_MODEL || "auto",
  fallbackTiers: parseTiers(),
  circuitBreakerThreshold: parseInt(process.env.CIRCUIT_BREAKER_THRESHOLD || "8", 10),
  circuitBreakerCooldownMs: parseInt(process.env.CIRCUIT_BREAKER_COOLDOWN_MS || "20000", 10),
  // Experiential Labs OpenAI-compatible base (used in registry)
  experientialApiBase: process.env.EXPERIENTIAL_API_BASE || "https://api.experientiallabs.ai/v1",
  // Vector 2 flags - validated with safe defaults
  semanticCacheEnabled: parseBoolEnv(process.env.SEMANTIC_CACHE_ENABLED),
  semanticCacheThreshold: (() => {
    const v = parseFloat(process.env.SEMANTIC_THRESHOLD || "0.92");
    if (isNaN(v) || v < 0 || v > 1) {
      console.warn(`[config] Invalid SEMANTIC_THRESHOLD=${process.env.SEMANTIC_THRESHOLD}, fallback to 0.92 (must be 0..1)`);
      return 0.92;
    }
    return v;
  })(),
  semanticCacheTtlSec: (() => {
    const v = parseInt(process.env.CACHE_TTL_S || "3600", 10);
    if (isNaN(v) || v <= 0) {
      console.warn(`[config] Invalid CACHE_TTL_S=${process.env.CACHE_TTL_S}, fallback to 3600`);
      return 3600;
    }
    return Math.min(v, 86400 * 7); // cap 7 days
  })(),
  embeddingModel: (process.env.EMBEDDING_MODEL || "cohere/embed-english-v3.0").split(",")[0].trim(),
  embeddingModels: (process.env.EMBEDDING_MODEL || "cohere/embed-english-v3.0").split(",").map((s) => s.trim()).filter(Boolean),
  embeddingFallbacks: (process.env.EMBEDDING_FALLBACKS || "nvidia-nim/nvidia/nv-embed-v1,cloudflare-workers-ai/@cf/baai/bge-large-en-v1.5").split(",").map((s) => s.trim()).filter(Boolean),
  compressionEnabled: parseBoolEnv(process.env.COMPRESSION_ENABLED),
  // token budget for compression pipeline (harness 02 Build Context) - default 80% of context
  compressionMaxTokens: (() => {
    const v = parseInt(process.env.COMPRESSION_MAX_TOKENS || "8192", 10);
    if (isNaN(v) || v <= 0) return 8192;
    return Math.min(v, 32000);
  })(),
  // ---- History summarization (replaces destructive drop in historySummarize) ----
  // SUMMARY_MODE=llm: condense older messages via fast provider call (fail-open to extractive).
  // extractive: deterministic per-message truncation, no network. off: verbatim (only budget cap).
  summaryMode: (() => {
    const v = (process.env.SUMMARY_MODE || "llm").trim().toLowerCase();
    return v === "extractive" || v === "off" ? v : "llm";
  })() as "llm" | "extractive" | "off",
  summaryKeepRecent: (() => {
    const v = parseInt(process.env.SUMMARY_KEEP_RECENT || "6", 10);
    if (isNaN(v) || v < 1) return 6;
    return Math.min(v, 20);
  })(),
  summaryMaxTokens: (() => {
    const v = parseInt(process.env.SUMMARY_MAX_TOKENS || "600", 10);
    if (isNaN(v) || v <= 0) return 600;
    return Math.min(v, 4000);
  })(),
  summaryTimeoutMs: (() => {
    const v = parseInt(process.env.SUMMARY_TIMEOUT_MS || "10000", 10);
    if (isNaN(v) || v <= 0) return 10000;
    return Math.min(v, 60000);
  })(),
  summaryModel: (process.env.SUMMARY_MODEL || "free-llm-gateway/auto").trim() || "free-llm-gateway/auto",
  summaryCacheSize: (() => {
    const v = parseInt(process.env.SUMMARY_CACHE_SIZE || "200", 10);
    if (isNaN(v) || v <= 0) return 200;
    return Math.min(v, 2000);
  })(),
  costRoutingEnabled: parseBoolEnv(process.env.COST_ROUTING_ENABLED),
  // configurable weights for cost-router (harness 06 Decide Tools) - env overrides fix doc/code drift
  costWeight: (() => {
    const v = parseFloat(process.env.COST_WEIGHT || "5");
    return isNaN(v) || v < 0 ? 5 : v;
  })(),
  latencyWeight: (() => {
    const v = parseFloat(process.env.LATENCY_WEIGHT || "0.0005");
    return isNaN(v) || v < 0 ? 0.0005 : v;
  })(),
  headroomWeight: (() => {
    const v = parseFloat(process.env.HEADROOM_WEIGHT || "0.3");
    return isNaN(v) || v < 0 ? 0.3 : v;
  })(),
  // success-rate weight: demote providers failing often even before breaker opens
  successWeight: (() => {
    const v = parseFloat(process.env.SUCCESS_WEIGHT || "2");
    return isNaN(v) || v < 0 ? 2 : v;
  })(),
  // semantic cache advanced flags (harness 01 Retrieve)
  semanticCacheMaxMemEntries: (() => {
    const v = parseInt(process.env.SEMANTIC_CACHE_MAX_MEM || "1000", 10);
    return isNaN(v) || v <= 0 ? 1000 : Math.min(v, 10000);
  })(),
  semanticCacheScanCap: (() => {
    const v = parseInt(process.env.SEMANTIC_CACHE_SCAN_CAP || "200", 10);
    return isNaN(v) || v <= 0 ? 200 : Math.min(v, 1000);
  })(),
  analyticsRetentionDays: (() => {
    const v = parseInt(process.env.ANALYTICS_RETENTION_DAYS || "30", 10);
    if (isNaN(v) || v <= 0) return 30;
    return Math.min(v, 365);
  })(),
  providerTimeoutMs: (() => {
    const v = parseInt(process.env.PROVIDER_TIMEOUT_MS || "25000", 10);
    return isNaN(v) || v <= 0 ? 25000 : Math.min(v, 120000);
  })(),
  providerTimeoutAutoMs: (() => {
    const v = parseInt(process.env.PROVIDER_TIMEOUT_AUTO_MS || "12000", 10);
    return isNaN(v) || v <= 0 ? 12000 : Math.min(v, 30000);
  })(),
  // Reasoning models (agnes 3.0, deepseek, glm-5.3 etc.) need longer headers timeout — default 60s for large context
  providerTimeoutReasoningMs: (() => {
    const v = parseInt(process.env.PROVIDER_TIMEOUT_REASONING_MS || "60000", 10);
    return isNaN(v) || v <= 0 ? 60000 : Math.min(v, 120000);
  })(),
  providerParallelAuto: (() => {
    const v = parseInt(process.env.PROVIDER_PARALLEL_AUTO || "3", 10);
    return isNaN(v) || v <= 0 ? 3 : Math.min(v, 5);
  })(),
  providerParallelDefault: (() => {
    const v = parseInt(process.env.PROVIDER_PARALLEL_DEFAULT || "2", 10);
    return isNaN(v) || v <= 0 ? 2 : Math.min(v, 5);
  })(),
  // Same-provider retry for TRANSIENT failures (5xx / network error) before
  // falling back to the next provider. Free-tier providers are flaky — a
  // single 502/ECONNRESET usually clears on an immediate retry. 429 (key
  // rotation + cooldown) and 4xx (request's fault) are never retried here.
  providerRetries: (() => {
    const v = parseInt(process.env.PROVIDER_RETRIES || "1", 10);
    return isNaN(v) || v < 0 ? 1 : Math.min(v, 3);
  })(),
  // Same-provider retry backoff (ms) between attempts.
  providerRetryBackoffMs: (() => {
    const v = parseInt(process.env.PROVIDER_RETRY_BACKOFF_MS || "400", 10);
    return isNaN(v) || v < 0 ? 400 : Math.min(v, 5000);
  })(),
  // Early SSE/JSON error peek window (ms). 0 disables the peek. Detects
  // providers that return HTTP 200 but emit an error object as the first
  // body chunk — lets the executor fall back instead of handing the client
  // a broken short stream.
  providerSsePeekMs: (() => {
    const v = parseInt(process.env.PROVIDER_SSE_PEEK_MS || "250", 10);
    return isNaN(v) || v < 0 ? 250 : Math.min(v, 2000);
  })(),
  // ---- Web tools (gateway-hosted web_search + web_fetch) ----
  webToolsEnabled: parseBoolEnv(process.env.WEB_TOOLS_ENABLED),
  webSearchProvider: (process.env.WEB_SEARCH_PROVIDER || "tavily").trim().toLowerCase(),
  tavilyApiKey: (process.env.TAVILY_API_KEY || "").trim(),
  braveApiKey: (process.env.BRAVE_API_KEY || "").trim(),
  serperApiKey: (process.env.SERPER_API_KEY || "").trim(),
  jinaApiKey: (process.env.JINA_API_KEY || "").trim(),
  webFetchTimeoutMs: (() => {
    const v = parseInt(process.env.WEB_FETCH_TIMEOUT_MS || "8000", 10);
    return isNaN(v) || v <= 0 ? 8000 : Math.min(v, 30000);
  })(),
  webFetchMaxBytes: (() => {
    const v = parseInt(process.env.WEB_FETCH_MAX_BYTES || "500000", 10);
    return isNaN(v) || v <= 0 ? 500000 : Math.min(v, 2_000_000);
  })(),
  webSearchMaxResults: (() => {
    const v = parseInt(process.env.WEB_SEARCH_MAX_RESULTS || "5", 10);
    return isNaN(v) || v <= 0 ? 5 : Math.min(v, 10);
  })(),
  webToolsMaxIterations: (() => {
    const v = parseInt(process.env.WEB_TOOLS_MAX_ITERATIONS || "3", 10);
    return isNaN(v) || v <= 0 ? 3 : Math.min(v, 5);
  })(),
  webCacheTtlSec: (() => {
    const v = parseInt(process.env.WEB_CACHE_TTL_S || "3600", 10);
    return isNaN(v) || v <= 0 ? 3600 : Math.min(v, 86400);
  })(),
  // ---- P8 Adaptive Routing ----
  adaptiveRoutingEnabled: parseBoolEnv(process.env.ADAPTIVE_ROUTING_ENABLED),
  adaptiveEmaAlpha: (() => {
    const v = parseFloat(process.env.ADAPTIVE_EMA_ALPHA || "0.3");
    if (isNaN(v) || v <= 0 || v > 1) return 0.3;
    return v;
  })(),
  // ---- P8 Per-model quota ----
  perModelQuotaEnabled: parseBoolEnv(process.env.PER_MODEL_QUOTA_ENABLED),
  // ---- P8 Observability ----
  prometheusEnabled: (() => {
    const v = process.env.PROMETHEUS_ENABLED;
    // Enabled by default for local dev, but /metrics is admin-gated in app.ts
    // (Prometheus scrape must send `Authorization: Bearer <admin-key>`).
    if (v === undefined) return true;
    return parseBoolEnv(v);
  })(),
  // ---- P8 BYOK ----
  byokEnabled: (() => {
    const v = process.env.BYOK_ENABLED;
    if (v === undefined) return true;
    return parseBoolEnv(v);
  })(),
  // ---- P8 Local embedding ----
  localEmbeddingEnabled: parseBoolEnv(process.env.LOCAL_EMBEDDING_ENABLED),
  localEmbeddingModel: (process.env.LOCAL_EMBEDDING_MODEL || "Xenova/bge-small-en-v1.5").trim(),
  // ---- P8 MCP ----
  mcpEnabled: parseBoolEnv(process.env.MCP_ENABLED),
  // ---- P8 Compare ----
  compareMaxConcurrency: (() => {
    const v = parseInt(process.env.COMPARE_MAX_CONCURRENCY || "3", 10);
    return isNaN(v) || v <= 0 ? 3 : Math.min(v, 5);
  })(),
  // ---- P8 Alerts ----
  alertWebhookUrl: (process.env.ALERT_WEBHOOK_URL || "").trim(),
  alertThresholdErrorRate: (() => {
    const v = parseFloat(process.env.ALERT_THRESHOLD_ERROR_RATE || "0.5");
    return isNaN(v) || v < 0 || v > 1 ? 0.5 : v;
  })(),
  providerKeys: {
    // freellms ids use hyphen, config keys use same slug
    "nvidia-nim": parseKeys(process.env.NVIDIA_API_KEYS),
    openrouter: parseKeys(process.env.OPENROUTER_API_KEYS),
    groq: parseKeys(process.env.GROQ_API_KEYS),
    "ollama-cloud": parseKeys(process.env.OLLAMA_CLOUD_API_KEYS),
    "kilo-code": parseKeys(process.env.KILO_CODE_API_KEYS),
    "github-models": parseKeys(process.env.GITHUB_TOKENS),
    cerebras: parseKeys(process.env.CEREBRAS_API_KEYS),
    "ovhcloud-ai-endpoints": parseKeys(process.env.OVHCLOUD_API_KEYS || process.env.OVH_AI_API_KEYS),
    "google-gemini": parseKeys(process.env.GEMINI_API_KEYS),
    "cloudflare-workers-ai": parseKeys(process.env.CLOUDFLARE_API_TOKEN),
    "llm7-io": parseKeys(process.env.LLM7_API_KEYS),
    kiosapi: parseKeys(process.env.KIOS_API_KEYS),
    modelscope: parseKeys(process.env.MODELSCOPE_API_KEYS),
    "chutes-ai": parseKeys(process.env.CHUTES_API_KEYS),
    "z-ai-zhipu-ai": parseKeys(process.env.Z_AI_API_KEYS),
    experientiallabs: parseKeys(process.env.EXPERIENTIAL_API_KEYS || process.env.EXPERIENTIAL_LABS_API_KEYS),
    kiraai: parseKeys(process.env.KIRAAI_API_KEYS || process.env.KIRA_API_KEYS),
    "agnes-ai": parseKeys(process.env.AGNES_API_KEYS),
    "mistral-ai": parseKeys(process.env.MISTRAL_API_KEYS),
    sambanova: parseKeys(process.env.SAMBANOVA_API_KEYS),
    cohere: parseKeys(process.env.COHERE_API_KEYS),
    "grok-xai": parseKeys(process.env.GROK_API_KEYS || process.env.XAI_API_KEYS),
    siliconflow: parseKeys(process.env.SILICONFLOW_API_KEYS),
    "aion-labs": parseKeys(process.env.AION_API_KEYS),
    opencode: parseKeys(process.env.OPENCODE_API_KEYS),
    deepseek: parseKeys(process.env.DEEPSEEK_API_KEYS),
    "alibaba-cloud-model-studio": parseKeys(process.env.ALIBABA_API_KEYS),
    nscale: parseKeys(process.env.NSCALE_API_KEYS),
    nebius: parseKeys(process.env.NEBIUS_API_KEYS),
    "ai21-labs": parseKeys(process.env.AI21_API_KEYS),
    // custom from opencode.json (user)
    orcarouter: parseKeys(process.env.ORCAROUTER_API_KEYS),
    freeai: parseKeys(process.env.FREEAI_API_KEYS),
    cline: parseKeys(process.env.CLINE_API_KEYS),
    "b-ai": parseKeys(process.env.BAI_API_KEYS || process.env.B_AI_API_KEYS),
    tokenharbor: parseKeys(process.env.TOKENHARBOR_API_KEYS || process.env.TOKEN_HARBOR_API_KEYS),
    unorouter: parseKeys(process.env.UNOROUTER_API_KEYS),
    routeway: parseKeys(process.env.ROUTEWAY_API_KEYS),
    ainative: parseKeys(process.env.AINATIVE_API_KEYS),
    navy: parseKeys(process.env.NAVY_API_KEYS),
    aihorde: parseKeys(process.env.AIHORDE_API_KEYS),
    longcat: parseKeys(process.env.LONGCAT_API_KEYS),
    huggingface: parseKeys(process.env.HUGGINGFACE_API_KEYS || process.env.HF_TOKEN),
    commandcode: parseKeys(process.env.COMMANDCODE_API_KEYS || process.env.COMMAND_CODE_API_KEYS || process.env.CMD_API_KEYS),
    anthropic: parseKeys(process.env.ANTHROPIC_API_KEYS || process.env.CLAUDE_API_KEYS),
    "claude-code": parseKeys(process.env.CLAUDE_CODE_API_KEYS || process.env.ANTHROPIC_API_KEYS || process.env.CLAUDE_API_KEYS),
    codex: parseKeys(process.env.CODEX_API_KEYS || process.env.OPENAI_API_KEYS),
    // legacy / scraped
    together: parseKeys(process.env.TOGETHER_API_KEYS),
    fireworks: parseKeys(process.env.FIREWORKS_API_KEYS),
    novita: parseKeys(process.env.NOVITA_API_KEYS),
    pollinations: parseKeys(process.env.POLLINATIONS_API_KEY),
  } as Record<string, string[]>,
};

export const isPostgres = config.databaseUrl.startsWith("postgres");

// Production hardening warnings (fail-open with warn, not crash, to keep DX).
if (config.nodeEnv === "production") {
  // Note: CORS_ORIGIN=* in production now throws in config above (fail-fast),
  // so only the other production warnings remain here.
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    console.warn("[config] WARNING: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS verification — remove in production (use NODE_EXTRA_CA_CERTS)");
  }
  if ((process.env.EXPOSE_BOOTSTRAP ?? "0") !== "0") {
    console.warn("[config] WARNING: EXPOSE_BOOTSTRAP is enabled in production — /api/bootstrap exposes MASTER_KEY. Set EXPOSE_BOOTSTRAP=0");
  }
}
