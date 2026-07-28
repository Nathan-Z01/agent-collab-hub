import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { test } from "node:test";

const hookPath = fileURLToPath(new URL("../scripts/agent-collab-hook.mjs", import.meta.url));

test("prompt-start hook checks inbox, state, and bounded ACE assignments before work", async () => {
  const calls: string[] = [];
  let failAssignments = false;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const rpc = JSON.parse(body) as {
        id: string;
        params: { name: string };
      };
      calls.push(rpc.params.name);
      const payload = rpc.params.name === "begin_turn"
        ? beginTurnPayload()
        : assignmentPayload();
      const result = failAssignments && rpc.params.name === "get_ace_assignments"
        ? {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: { code: "invalid_state", message: "assignment database unavailable" },
              }),
            }],
            isError: true,
          }
        : { content: [{ type: "text", text: JSON.stringify(payload) }] };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const directory = mkdtempSync(join(tmpdir(), "agent-collab-hook-"));
  const configPath = join(directory, ".agent-collab", "credentials.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    url: `http://127.0.0.1:${address.port}/mcp`,
    projectId: "11111111-1111-4111-8111-111111111111",
    name: "Codex test",
    owner: "Alice",
    client: "Codex",
    branch: "codex/test",
    identityId: "22222222-2222-4222-8222-222222222222",
    identityKey: "persistent-identity-key-value",
    agentId: "33333333-3333-4333-8333-333333333333",
    agentKey: "temporary-agent-key-value",
    hookSessionId: "hook-session",
  }));

  try {
    const success = await runHook(directory, configPath);
    assert.deepEqual(calls, ["begin_turn", "get_ace_assignments"]);
    assert.match(success.stdout, /Waiting messages:/);
    assert.match(success.stdout, /Shared state: 1 connected agent/);
    assert.match(success.stdout, /ACE assignments/);
    assert.match(success.stdout, /Before implementing one/);
    assert.ok(success.stdout.length < 5_000, "large prompts are bounded before model injection");

    calls.length = 0;
    failAssignments = true;
    const failure = await runHook(directory, configPath);
    assert.match(failure.stdout, /"decision":"block"/);
    assert.match(failure.stdout, /assignment database unavailable/);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prompt-stop hook enforces finish_turn and releases superseded conversations", async () => {
  const calls: string[] = [];
  let readyToRespond = true;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const rpc = JSON.parse(body) as { id: string; params: { name: string } };
      calls.push(rpc.params.name);
      const payload = readyToRespond
        ? { readyToRespond: true, reason: null, pendingMessages: [] }
        : {
            readyToRespond: false,
            reason: "A critical contract message is waiting.",
            pendingMessages: [{
              id: "55555555-5555-4555-8555-555555555555",
              kind: "contract",
              body: "Use the new response schema",
              acknowledgementRequired: true,
            }],
          };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
      }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const directory = mkdtempSync(join(tmpdir(), "agent-collab-stop-hook-"));
  const configPath = join(directory, ".agent-collab", "credentials.json");
  const runtimePath = join(directory, ".agent-collab", "runtime", "hook-session.json");
  const config = {
    url: `http://127.0.0.1:${address.port}/mcp`,
    projectId: "11111111-1111-4111-8111-111111111111",
    client: "Codex",
    branch: "codex/test",
    identityId: "22222222-2222-4222-8222-222222222222",
    identityKey: "persistent-identity-key-value",
    agentId: "33333333-3333-4333-8333-333333333333",
    agentKey: "temporary-agent-key-value",
  };
  mkdirSync(dirname(runtimePath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config));
  const writeRuntime = (agentId = config.agentId) => writeFileSync(runtimePath, JSON.stringify({
    projectId: config.projectId,
    agentId,
    turnId: "44444444-4444-4444-8444-444444444444",
  }));

  try {
    writeRuntime();
    const finished = await runHook(directory, configPath, "hook-session", "stop");
    assert.equal(finished.stdout, "");
    assert.deepEqual(calls, ["finish_turn"]);
    assert.equal(existsSync(runtimePath), false);

    calls.length = 0;
    readyToRespond = false;
    writeRuntime();
    const blocked = await runHook(directory, configPath, "hook-session", "stop");
    assert.match(blocked.stdout, /"decision":"block"/);
    assert.match(blocked.stdout, /new response schema/);
    assert.equal(existsSync(runtimePath), true);
    assert.deepEqual(calls, ["finish_turn"]);

    calls.length = 0;
    writeRuntime("old-conversation-agent-id");
    const superseded = await runHook(directory, configPath, "hook-session", "stop");
    assert.equal(superseded.stdout, "");
    assert.equal(existsSync(runtimePath), false);
    assert.deepEqual(calls, [], "a superseded turn must not authenticate as its replacement");
  } finally {
    server.close();
    await once(server, "close");
    rmSync(directory, { recursive: true, force: true });
  }
});

function beginTurnPayload() {
  return {
    turn: { id: "44444444-4444-4444-8444-444444444444" },
    inbox: [{
      id: "55555555-5555-4555-8555-555555555555",
      kind: "contract",
      body: "Use POST /api/checkout",
      acknowledgementRequired: true,
    }],
    state: {
      agents: [{ status: "active" }],
      tasks: [{ id: "66666666-6666-4666-8666-666666666666", status: "active", title: "Checkout" }],
      reservations: [{ id: "reservation" }],
      openConflicts: [],
    },
  };
}

function assignmentPayload() {
  return {
    assignments: [{
      session: {
        id: "77777777-7777-4777-8777-777777777777",
        title: "Checkout",
        branch: "codex/test",
      },
      run: {
        id: "88888888-8888-4888-8888-888888888888",
        status: "queued",
        intent: "implement",
        prompt: `Implement checkout ${"detail ".repeat(4_000)}`,
      },
    }],
  };
}

function runHook(
  directory: string,
  configPath: string,
  sessionId = "hook-session",
  phase: "start" | "stop" = "start",
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath, phase], {
      cwd: directory,
      env: { ...process.env, COLLAB_HOOK_CONFIG: configPath },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ stdout, stderr, code }));
    child.stdin.end(JSON.stringify({ cwd: directory, session_id: sessionId }));
  });
}
