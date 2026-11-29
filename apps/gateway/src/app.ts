import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { config } from "./config.js";
import { requestLogger } from "./middleware/logger.js";
import { virtualKeyRateLimit } from "./middleware/rate-limit.js";
import { healthRoute } from "./routes/v1/health.js";
import { modelsRoute } from "./routes/v1/models.js";
import { chatRoute } from "./routes/v1/chat.js";
import { embeddingsRoute } from "./routes/v1/embeddings.js";
import { imagesRoute } from "./routes/v1/images.js";
import { audioRoute } from "./routes/v1/audio.js";
import { responsesRoute } from "./routes/v1/responses.js";
import { anthropicRoute } from "./routes/v1/anthropic.js";
import { compareRoute } from "./routes/v1/compare.js";
import { completionsRoute } from "./routes/v1/completions.js";
import { apiRoute } from "./routes/api.js";
import { extractBearer } from "./lib/auth.js";
import { setRequestVk } from "./lib/types.js";
import { isValidVirtualKeyLive } from "./lib/virtual-keys.js";
import { initRedis } from "./lib/redis.js";
import { logger } from "./middleware/logger.js";

export function createApp() {
  const app = new Hono();

  // Init Redis lazily for Vector 2 features
  try { initRedis(); } catch { /* ignore: redis optional */ }

  app.use("*", secureHeaders());
  app.use("*", cors({ origin: config.corsOrigin, allowHeaders: ["Authorization", "Content-Type", "x-router", "x-router-tier", "x-request-id", "X-Session-ID", "X-Parent-Session-ID", "x-session-id", "x-parent-session-id", "anthropic-version", "x-api-key"], maxAge: 86400 }));
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/v1/audio/")) {
      return bodyLimit({ maxSize: 25 * 1024 * 1024 })(c, next);
    }
    return bodyLimit({ maxSize: 10 * 1024 * 1024 })(c, next);
  });
  app.use("*", requestLogger);
  app.use("*", virtualKeyRateLimit);

  // Public bootstrap — expose auto-generated MASTER_KEY for first-time UI binding (local self-hosted)
  // Secure by default (EXPOSE_BOOTSTRAP=0): only enabled when explicitly
  // EXPOSE_BOOTSTRAP=1/true/yes/on (e.g. local `docker compose` first boot).
  // Public deployments MUST keep it disabled (default) — otherwise anyone can
  // fetch MASTER_KEY without auth.
  function isBootstrapExposed(): boolean {
    const v = (process.env.EXPOSE_BOOTSTRAP ?? "0").toLowerCase().trim();
    const enabled = v === "1" || v === "true" || v === "yes" || v === "on";
    // Hard block in production regardless of env — bootstrap leaks MASTER_KEY.
    if (config.nodeEnv === "production") return false;
    return enabled;
  }
  const bootstrapHandler = (c: { json: (o: unknown, s?: number) => unknown }) => {
    if (!isBootstrapExposed()) {
      return (c as unknown as { json: (o: unknown, s?: number) => unknown }).json(
        { error: { message: "Bootstrap disabled", type: "forbidden" } },
        403,
      );
    }
    return (c as unknown as { json: (o: unknown) => unknown }).json({ masterKey: config.masterKey });
  };
  app.get("/api/bootstrap", (c) => {
    const res = bootstrapHandler(c) as Response | Promise<Response>;
    // Never cache the master key
    c.header("Cache-Control", "no-store");
    return res;
  });
  // Alias for convenience
  app.get("/api/config/master", (c) => {
    const res = bootstrapHandler(c) as Response | Promise<Response>;
    c.header("Cache-Control", "no-store");
    return res;
  });

  // Metrics (Prometheus via prom-client) — disabled (404) unless enabled,
  // and admin-gated when enabled: scrape config must send
  // `Authorization: Bearer <admin-key>` (or `x-api-key`).
  app.get("/metrics", async (c) => {
    if (!config.prometheusEnabled) return c.text("prometheus disabled", 404);
    let key = extractBearer(c);
    if (!key) {
      const xKey = c.req.header("x-api-key") || c.req.header("X-API-Key");
      if (xKey) key = xKey.trim();
    }
    const vk = key ? isValidVirtualKeyLive(key) : null;
    if (!vk || vk.role !== "admin") {
      return c.json({ error: { message: "Admin required for /metrics", type: "forbidden" } }, 403);
    }
    const { renderMetrics } = await import("./lib/metrics.js");
    const { getAllStates } = await import("./lib/circuit-breaker.js");
    const { metrics } = await import("./lib/metrics.js");
    // update gauges
    const breakers = getAllStates() as Record<string, { state: string }>;
    for (const [id, st] of Object.entries(breakers)) metrics.circuitOpen(id, st.state === "open" ? 1 : 0);
    return c.text(await renderMetrics(), 200, { "Content-Type": "text/plain; version=0.0.4" });
  });

  // MCP manifest
  app.get("/mcp.json", (c) => {
    if (!config.mcpEnabled) return c.json({ error: "MCP disabled" }, 404);
    return c.json({
      name: "app-auto-llm-free",
      version: config.appVersion,
      tools: [
        { name: "gateway_chat", endpoint: "/v1/chat/completions", method: "POST", description: "Chat completions via gateway" },
        { name: "gateway_compare", endpoint: "/v1/chat/compare", method: "POST", description: "Compare 2-5 models side-by-side" },
        { name: "gateway_list_models", endpoint: "/v1/models", method: "GET" },
        { name: "gateway_provider_health", endpoint: "/api/providers/health", method: "GET" },
      ],
      auth: "Bearer fgk-...",
    });
  });

  // Public
  app.get("/", (c) => c.json({ name: "app-auto-llm-free", version: config.appVersion, docs: "/docs", health: "/v1/health", models: "/v1/models" }));
  app.route("/v1/health", healthRoute);
  // LB-friendly liveness/readiness probes — no auth, no version payload
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/health/ready", (c) => c.json({ ready: true }));
  app.get("/docs", (c) => c.html(`<!doctype html><html><head><title>Gateway Docs</title></head><body><h1>Gateway Docs</h1><p>See <a href="/README.md">README</a> and docs/API.md</p><pre>GET /v1/models\nGET /v1/models/{id}\nPOST /v1/chat/completions\nPOST /v1/completions (legacy text)\nPOST /v1/embeddings\nPOST /v1/images/generations\nPOST /v1/audio/transcriptions\nPOST /v1/audio/speech\nPOST /v1/responses\nPOST /v1/messages (Anthropic)\nGET /v1/health</pre></body></html>`));

  // Auth middleware for /v1/* (except health) — uses virtual-keys + master
  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/v1/health" || c.req.path === "/v1/health/ready") return next();
    // Support both Authorization: Bearer fgk-... and x-api-key: fgk-... (Anthropic style for Claude Code)
    let key = extractBearer(c);
    if (!key) {
      const xKey = c.req.header("x-api-key") || c.req.header("X-API-Key");
      if (xKey) key = xKey.trim();
    }
    const vk = key ? isValidVirtualKeyLive(key) : null;
    if (!vk) {
      return c.json({ error: { message: "Invalid API key", type: "invalid_api_key", code: 401 } }, 401);
    }
    // Model scope: POST /v1/chat checks body model in the route itself; the
    // x-router provider pin is enforced below (removed the dead query-param
    // scope block that computed a violation but never acted on it).
    const pinned = c.req.header("x-router");
    if (pinned && !vk.scopes.providers.includes("*") && !vk.scopes.providers.includes(pinned)) {
      return c.json({ error: { message: `Key not allowed for provider ${pinned}`, type: "insufficient_scope" } }, 403);
    }
    setRequestVk(c, vk);
    return next();
  });

  app.route("/v1/models", modelsRoute);
  app.route("/v1/chat", chatRoute);
  app.route("/v1/chat", compareRoute);
  app.route("/v1/embeddings", embeddingsRoute);
  app.route("/v1/images", imagesRoute);
  app.route("/v1/audio", audioRoute);
  app.route("/v1/responses", responsesRoute);
  app.route("/v1/messages", anthropicRoute);
  app.route("/v1/conversations", responsesRoute);

  // Legacy OpenAI text completions — real translation to chat, non-streaming.
  app.route("/v1/completions", completionsRoute);

  // Admin /api/* — require master or admin virtual key
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/bootstrap" || c.req.path === "/api/config/master") return next();
    const key = extractBearer(c);
    const vk = key ? isValidVirtualKeyLive(key) : null;
    if (!vk) return c.json({ error: { message: "Unauthorized", type: "invalid_api_key" } }, 401);
    // Admin-only surface: trước đây CHỈ /api/keys POST/DELETE + /api/config PUT
    // cần admin — vk role=user vẫn gọi được /sync/boot, /models/live/sync,
    // /models/health/mark, DELETE /models/health, DELETE /cache, /alerts/test…
    // = control plane bị user-key thao tác. Quy tắc: mọi mutation (non-GET)
    // + các GET nhạy cảm (config/keys/logs/quota) đều cần admin; /api/byok*
    // là dữ liệu per-vk nên tự kiểm ownership bên trong route.
    const sensitiveReads = [
      "/api/config", "/api/keys", "/api/logs", "/api/quota",
      // These reads can disclose operational state or actively probe every
      // configured upstream provider using its stored credentials.
      "/api/providers/health", "/api/models/health", "/api/sync",
      "/api/verify", "/api/models/live", "/api/stats", "/api/analytics",
      "/api/routing", "/api/alerts", "/api/cache",
    ];
    const needsAdmin =
      (c.req.method !== "GET" && !c.req.path.startsWith("/api/byok")) ||
      sensitiveReads.some((p) => c.req.path === p || c.req.path.startsWith(p + "/"));
    if (needsAdmin && vk.role !== "admin") {
      return c.json({ error: { message: "Admin required", type: "forbidden" } }, 403);
    }
    setRequestVk(c, vk);
    return next();
  });
  app.route("/api", apiRoute);

  // 404
  app.notFound((c) => c.json({ error: { message: `Not found: ${c.req.path}`, type: "not_found" } }, 404));

  app.onError((err, c) => {
    logger.error({ err, path: c.req.path }, "unhandled error");
    // Generic message — err.message có thể chứa đường dẫn file, SQL, key shape.
    return c.json({ error: { message: "Internal server error", type: "internal_error" } }, 500);
  });

  return app;
}
