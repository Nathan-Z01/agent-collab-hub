import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("the standalone stdio relay forwards MCP requests and bearer authentication", async () => {
  let receivedAuthorization: string | undefined;
  const server = createServer((request, response) => {
    receivedAuthorization = request.headers.authorization;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const rpc = JSON.parse(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));

  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const root = await mkdtemp(join(tmpdir(), "agent-collab-proxy-"));
    await mkdir(join(root, ".agent-collab"), { recursive: true });
    await writeFile(
      join(root, ".agent-collab", "credentials.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${address.port}/mcp`,
        serverToken: "relay-secret",
      }),
      "utf8",
    );

    const child = spawn(process.execPath, [resolve("scripts/agent-collab-proxy.mjs")], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const output = new Promise<string>((resolveOutput, rejectOutput) => {
      const timeout = setTimeout(() => rejectOutput(new Error("relay response timed out")), 5_000);
      child.stdout.setEncoding("utf8");
      child.stdout.once("data", (chunk) => {
        clearTimeout(timeout);
        resolveOutput(chunk);
      });
      child.once("error", rejectOutput);
    });
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} })}\n`);

    const rpc = JSON.parse(await output);
    assert.equal(rpc.id, 7);
    assert.deepEqual(rpc.result, { tools: [] });
    assert.equal(receivedAuthorization, "Bearer relay-secret");
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});
