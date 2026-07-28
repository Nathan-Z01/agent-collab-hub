import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { HttpSandboxProvider } from "../src/ace/sandbox-provider.js";
import { DomainError } from "../src/domain/errors.js";

const provisionRequest = {
  projectId: "project",
  sessionId: "session",
  idempotencyKey: "provision-attempt",
  repositoryUrl: "https://example.test/repository.git",
  branch: "agent/alice/backend",
  baseCommit: null,
};

describe("HTTP sandbox provider boundary", () => {
  test("fails closed on incomplete sandbox capabilities", async () => {
    await withFetch(
      async () => new Response(JSON.stringify({ id: "sandbox", status: "provisioning" })),
      async () => {
        const provider = providerForTest();
        await assert.rejects(
          () => provider.provision(provisionRequest),
          (error: unknown) => error instanceof DomainError && /status/.test(error.message),
        );
      },
    );
  });

  test("caps broker response bodies before parsing them", async () => {
    await withFetch(
      async () => new Response("x".repeat(200), { headers: { "content-length": "200" } }),
      async () => {
        const provider = providerForTest({ maxResponseBytes: 64 });
        await assert.rejects(
          () => provider.provision(provisionRequest),
          (error: unknown) => error instanceof DomainError && /too large/.test(error.message),
        );
      },
    );
  });

  test("accepts an explicit ready sandbox response", async () => {
    await withFetch(
      async () => new Response(JSON.stringify({
        id: "sandbox-1",
        status: "running",
        previewUrl: "https://preview.example.test",
        terminalAvailable: true,
        metadata: { region: "test" },
      })),
      async () => {
        const sandbox = await providerForTest().provision(provisionRequest);
        assert.equal(sandbox.status, "running");
        assert.equal(sandbox.terminalAvailable, true);
        assert.equal(sandbox.previewUrl, "https://preview.example.test/");
      },
    );
  });

  test("rejects a provision response that is already stopped", async () => {
    await withFetch(
      async () => new Response(JSON.stringify({
        id: "sandbox-1",
        status: "stopped",
        previewUrl: "https://stale-preview.example.test",
        terminalAvailable: false,
      })),
      async () => {
        await assert.rejects(
          () => providerForTest().provision(provisionRequest),
          (error: unknown) => error instanceof DomainError && /did not confirm/.test(error.message),
        );
      },
    );
  });

  test("requires stop to confirm the exact requested sandbox", async () => {
    for (const responseBody of [
      { id: "sandbox-1", status: "running", terminalAvailable: true },
      { id: "sandbox-2", status: "stopped", terminalAvailable: false },
    ]) {
      await withFetch(
        async () => new Response(JSON.stringify(responseBody)),
        async () => {
          await assert.rejects(
            () => providerForTest().stop("sandbox-1"),
            (error: unknown) => error instanceof DomainError && /did not confirm/.test(error.message),
          );
        },
      );
    }
  });

  test("discards preview URLs after an exact stop confirmation", async () => {
    await withFetch(
      async () => new Response(JSON.stringify({
        id: "sandbox-1",
        status: "stopped",
        previewUrl: "https://stale-preview.example.test",
        terminalAvailable: false,
      })),
      async () => {
        const stopped = await providerForTest().stop("sandbox-1");
        assert.equal(stopped.status, "stopped");
        assert.equal(stopped.previewUrl, null);
      },
    );
  });
});

function providerForTest(options: { maxResponseBytes?: number } = {}): HttpSandboxProvider {
  return new HttpSandboxProvider({
    baseUrl: "https://sandbox.example.test",
    token: "sandbox-token",
    providerName: "test-broker",
    ...options,
  });
}

async function withFetch(
  implementation: typeof fetch,
  operation: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  try {
    await operation();
  } finally {
    globalThis.fetch = original;
  }
}
