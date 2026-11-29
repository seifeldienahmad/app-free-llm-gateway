import { describe, it, expect } from "vitest";
import { healthRoute } from "./v1/health.js";
import { resJson, type HealthResponse, type ReadyResponse } from "../lib/types.js";

describe("health route", () => {
  it("GET / exposes only intentional public liveness information", async () => {
    const res = await healthRoute.request("/");
    expect(res.status).toBe(200);
    const data = await resJson<HealthResponse>(res);
    expect(data).toEqual({ status: "ok" });
  });

  it("GET /ready returns ready true", async () => {
    const res = await healthRoute.request("/ready");
    expect(res.status).toBe(200);
    expect(await resJson<ReadyResponse>(res)).toEqual({ ready: true });
  });
});
