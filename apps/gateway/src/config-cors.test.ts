import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  gatewayKeyPersistencePath,
  isValidEncryptionKey,
  isValidMasterKey,
  resolveCorsOrigin,
  validateSecretConfiguration,
  writePrivateAtomic,
} from "./config.js";

/**
 * CORS_ORIGIN fail-fast: production + "*" must throw; wildcard stays allowed
 * in development so local dev behavior is preserved.
 */
describe("config resolveCorsOrigin", () => {
  const savedNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
  });

  it("throws when NODE_ENV=production and origin is * (fail-fast)", () => {
    expect(() => resolveCorsOrigin("*", "production")).toThrow(/CORS_ORIGIN/);
  });

  it("rejects wildcard CORS when development bootstrap key exposure is enabled", () => {
    expect(() => resolveCorsOrigin("*", "development", "1")).toThrow(/bootstrap key exposure/);
    expect(resolveCorsOrigin("http://127.0.0.1:3000", "development", "1")).toBe("http://127.0.0.1:3000");
  });

  it("keeps wildcard in development (local dev behavior preserved)", () => {
    expect(resolveCorsOrigin("*", "development")).toBe("*");
    expect(resolveCorsOrigin(undefined, undefined)).toBe("*");
  });

  it("explicit origin allowed in production", () => {
    expect(resolveCorsOrigin("https://dashboard.example.com", "production")).toBe(
      "https://dashboard.example.com",
    );
  });

  it("rejects malformed explicit origins", () => {
    expect(() => resolveCorsOrigin("https://example.com/path", "production")).toThrow(/single valid http\(s\) origin/);
    expect(() => resolveCorsOrigin("not-an-origin", "production")).toThrow(/single valid http\(s\) origin/);
  });
});

describe("Gateway secret configuration and persistence", () => {
  const master = "fgk-master-c1d2e3f4a5b6c7d8e9f00123456789ab";
  const encryption = "c1d2e3f4a5b6c7d8".repeat(4);

  it("rejects repeated, predictable, and placeholder key values", () => {
    expect(isValidMasterKey("fgk-master-" + "a".repeat(32))).toBe(false);
    expect(isValidMasterKey("fgk-master-" + "0123456789abcdef0123456789abcdef")).toBe(false);
    expect(isValidMasterKey("fgk-master-change-me")).toBe(false);
    expect(isValidEncryptionKey("b".repeat(64))).toBe(false);
    expect(isValidEncryptionKey("0123456789abcdef".repeat(4))).toBe(false);
  });

  it("accepts random-shaped existing keys without claiming entropy proof", () => {
    expect(isValidMasterKey("fgk-master-" + "c1d2e3f4a5b6c7d8e9f00123456789ab")).toBe(true);
    expect(isValidEncryptionKey("c1d2e3f4a5b6c7d8".repeat(4))).toBe(true);
  });

  it("fails closed for missing, placeholder, and malformed production secrets", () => {
    expect(() => validateSecretConfiguration(undefined, encryption, "production")).toThrow(/MASTER_KEY/);
    expect(() => validateSecretConfiguration("fgk-master-change-me", encryption, "production")).toThrow(/MASTER_KEY/);
    expect(() => validateSecretConfiguration(master, "0123456789abcdef", "production")).toThrow(/ENCRYPTION_KEY/);
    expect(() => validateSecretConfiguration(master, encryption, "production")).not.toThrow();
  });

  it("writes key material atomically with owner-only permissions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-secret-test-"));
    const target = path.join(dir, "nested", ".gateway-keys.json");
    try {
      writePrivateAtomic(target, JSON.stringify({ MASTER_KEY: master, ENCRYPTION_KEY: encryption }));
      expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ MASTER_KEY: master, ENCRYPTION_KEY: encryption });
      if (process.platform !== "win32") {
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers Ghost0's configured data directory for persisted keys", () => {
    expect(gatewayKeyPersistencePath("/gateway/.env", "relative/secure-data"))
      .toBe(path.join(process.cwd(), "relative/secure-data", ".gateway-keys.json"));
    expect(gatewayKeyPersistencePath("/gateway/.env"))
      .toBe("/gateway/.env");
  });

  it("persists generated keys in GHOST0_GATEWAY_DATA_DIR and reuses them on restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-restart-test-"));
    const gatewayRoot = path.resolve(process.cwd(), "../..");
    const runGatewayConfig = () => spawnSync(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e", "import('./apps/gateway/src/config.ts')",
    ], {
      cwd: gatewayRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "development",
        MASTER_KEY: "",
        ENCRYPTION_KEY: "",
        EXPOSE_BOOTSTRAP: "0",
        CORS_ORIGIN: "http://127.0.0.1:7373",
        GHOST0_GATEWAY_DATA_DIR: dir,
      },
    });
    try {
      const first = runGatewayConfig();
      expect(first.status, first.stderr).toBe(0);
      const keyFile = path.join(dir, ".gateway-keys.json");
      const firstKeys = fs.readFileSync(keyFile, "utf8");
      const parsed = JSON.parse(firstKeys) as { MASTER_KEY: string; ENCRYPTION_KEY: string };
      expect(parsed.MASTER_KEY).toMatch(/^fgk-master-[a-f0-9]{32}$/i);
      expect(parsed.ENCRYPTION_KEY).toMatch(/^[a-f0-9]{64}$/i);
      const second = runGatewayConfig();
      expect(second.status, second.stderr).toBe(0);
      expect(fs.readFileSync(keyFile, "utf8")).toBe(firstKeys);
      if (process.platform !== "win32") expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
