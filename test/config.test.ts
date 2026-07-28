import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { loadConfig } from "../src/config.js";
import { DomainError } from "../src/domain/errors.js";

describe("server configuration", () => {
  test("permits a tokenless loopback-only server", () => {
    const config = loadConfig({ HOST: "127.0.0.1" });
    assert.equal(config.serverToken, null);
    assert.equal(config.port, 8787);
  });

  test("refuses a remotely reachable server without a strong shared token", () => {
    assert.throws(
      () => loadConfig({ HOST: "0.0.0.0", COLLAB_MCP_TOKEN: "too-short" }),
      (error: unknown) => error instanceof DomainError && error.code === "validation_error",
    );
  });

  test("accepts remote mode with a strong token and an allowlist", () => {
    const config = loadConfig({
      HOST: "0.0.0.0",
      COLLAB_MCP_TOKEN: "a-secure-shared-token-value",
      ALLOWED_HOSTS: "collab.internal, LOCALHOST",
    });
    assert.deepEqual(config.allowedHosts, ["collab.internal", "localhost"]);
    assert.equal(config.trustProxy, false);
  });

  test("parses explicit trusted-proxy mode and rejects split in-memory storage", () => {
    assert.equal(loadConfig({ HOST: "127.0.0.1", TRUST_PROXY: "true" }).trustProxy, true);
    assert.throws(
      () => loadConfig({ HOST: "127.0.0.1", TRUST_PROXY: "sometimes" }),
      (error: unknown) => error instanceof DomainError && error.code === "validation_error",
    );
    assert.throws(
      () => loadConfig({ HOST: "127.0.0.1", COLLAB_DB_PATH: ":memory:" }),
      (error: unknown) => error instanceof DomainError && /filesystem database/.test(error.message),
    );
  });

  test("requires sandbox URL and token together and labels the declared isolation", () => {
    assert.throws(
      () => loadConfig({ HOST: "127.0.0.1", ACE_SANDBOX_API_URL: "https://sandbox.test" }),
      (error: unknown) => error instanceof DomainError && error.code === "validation_error",
    );
    const config = loadConfig({
      HOST: "127.0.0.1",
      ACE_SANDBOX_API_URL: "https://sandbox.test",
      ACE_SANDBOX_TOKEN: "sandbox-secret",
      ACE_SANDBOX_PROVIDER_NAME: "firecracker-broker",
      ACE_SANDBOX_ISOLATION: "microvm",
    });
    assert.equal(config.aceSandboxProviderName, "firecracker-broker");
    assert.equal(config.aceSandboxIsolation, "microvm");
  });
});
