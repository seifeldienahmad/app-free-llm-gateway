import { Hono } from "hono";

export const healthRoute = new Hono();

healthRoute.get("/", (c) => {
  return c.json({ status: "ok" });
});

healthRoute.get("/ready", (c) => c.json({ ready: true }));
