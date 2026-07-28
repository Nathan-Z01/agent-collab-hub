import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const rootDirectory = resolve(".");
const serverToken = "http-smoke-token-with-at-least-24-characters";

test("the HTTP server exposes an authenticated ACE workspace and shuts down cleanly", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "agent-collab-http-"));
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", resolve(rootDirectory, "src/http.ts")],
    {
      cwd: rootDirectory,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        COLLAB_DB_PATH: join(temporaryDirectory, "collaboration.sqlite"),
        COLLAB_MCP_TOKEN: serverToken,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const logs = captureLogs(child);
  let exited = false;
  child.once("exit", () => { exited = true; });

  try {
    const health = await waitForHealth(baseUrl, child, logs);
    assert.deepEqual(await health.json(), {
      data: { status: "ok", service: "agent-collab-mcp", version: "0.3.0" },
    });

    const staticResponse = await fetch(`${baseUrl}/ace/`);
    assert.equal(staticResponse.status, 200);
    assert.match(
      staticResponse.headers.get("content-security-policy") ?? "",
      /frame-ancestors 'none'/,
    );
    assert.equal(staticResponse.headers.get("x-frame-options"), "DENY");
    assert.match(await staticResponse.text(), /Agent Collaboration Environment/);

    const malformedJson = await fetch(`${baseUrl}/api/v1/ace/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"token":',
    });
    assert.equal(malformedJson.status, 400);
    const malformedPayload = objectValue(await malformedJson.json(), "malformed JSON response");
    const malformedError = objectValue(malformedPayload.error, "malformed JSON error");
    assert.equal(malformedError.code, "invalid_json");

    const unsupportedCharset = await fetch(`${baseUrl}/api/v1/ace/login`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=iso-8859-1" },
      body: "{}",
    });
    assert.equal(unsupportedCharset.status, 415);
    const charsetPayload = objectValue(
      await unsupportedCharset.json(),
      "unsupported charset response",
    );
    assert.equal(objectValue(charsetPayload.error, "unsupported charset error").code, "unsupported_encoding");

    const project = objectValue(
      await callMcp(baseUrl, "create_project", { name: "ACE HTTP smoke project" }),
      "create_project result",
    );
    const projectId = stringValue(project.id, "project id");

    const login = await fetch(`${baseUrl}/api/v1/ace/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: serverToken }),
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /ace_session=[^;]+; HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = cookieHeader(setCookie);
    const loginPayload = objectValue(await login.json(), "login response");
    const loginData = objectValue(loginPayload.data, "login data");
    const csrfToken = stringValue(loginData.csrfToken, "CSRF token");

    const sessionResponse = await fetch(
      `${baseUrl}/api/v1/projects/${projectId}/ace/sessions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          "x-ace-csrf": csrfToken,
        },
        body: JSON.stringify({
          title: "HTTP smoke session",
          branch: "codex/http-smoke",
          actor: { id: "http-smoke-user", name: "HTTP Smoke", kind: "human" },
        }),
      },
    );
    assert.equal(sessionResponse.status, 201);
    const sessionPayload = objectValue(await sessionResponse.json(), "session response");
    const session = objectValue(sessionPayload.data, "session data");
    const sessionId = stringValue(session.id, "session id");
    assert.equal(session.projectId, projectId);

    const streamController = new AbortController();
    const eventResponse = await fetch(
      `${baseUrl}/api/v1/projects/${projectId}/ace/sessions/${sessionId}/events`,
      {
        headers: { cookie },
        signal: streamController.signal,
      },
    );
    assert.equal(eventResponse.status, 200);
    assert.match(eventResponse.headers.get("content-type") ?? "", /text\/event-stream/);
    const initialReplay = await readEventStream(eventResponse, streamController);
    assert.match(initialReplay, /event: session\.created/);
    assert.match(initialReplay, new RegExp(`"sessionId":"${sessionId}"`));

    const [exitCode, signal] = await stopServer(child, "SIGTERM");
    assert.equal(exitCode, 0, `server did not shut down cleanly:\n${logs.read()}`);
    assert.equal(signal, null);
  } finally {
    if (!exited) {
      await stopServer(child, "SIGTERM").catch(() => {
        child.kill("SIGKILL");
      });
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

async function availablePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
  return port;
}

function captureLogs(child: ChildProcessWithoutNullStreams): { read: () => string } {
  let output = "";
  const append = (chunk: Buffer): void => {
    output = `${output}${String(chunk)}`.slice(-20_000);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  return { read: () => output };
}

async function waitForHealth(
  baseUrl: string,
  child: ChildProcessWithoutNullStreams,
  logs: { read: () => string },
): Promise<Response> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`HTTP server exited during startup:\n${logs.read()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return response;
      }
    } catch {
      // The listener may not be ready yet.
    }
    await delay(50);
  }
  throw new Error(`HTTP server did not become healthy:\n${logs.read()}`);
}

async function callMcp(
  baseUrl: string,
  name: string,
  argumentsValue: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${serverToken}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "http-smoke",
      method: "tools/call",
      params: { name, arguments: argumentsValue },
    }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const rpc = objectValue(parseRpc(body, response.headers.get("content-type")), "MCP response");
  assert.equal(rpc.error, undefined, body);
  const result = objectValue(rpc.result, "MCP result");
  assert.notEqual(result.isError, true, body);
  const content = result.content;
  assert.ok(Array.isArray(content));
  const textContent = content.find(
    (item): item is Record<string, unknown> => isObject(item) && item.type === "text",
  );
  assert.ok(textContent);
  return JSON.parse(stringValue(textContent.text, "MCP text content")) as unknown;
}

function parseRpc(body: string, contentType: string | null): unknown {
  if (!contentType?.includes("text/event-stream")) {
    return JSON.parse(body) as unknown;
  }
  const responses = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()) as unknown)
    .filter(isObject);
  const response = [...responses]
    .reverse()
    .find((candidate) => "result" in candidate || "error" in candidate);
  assert.ok(response, `MCP event stream returned no JSON-RPC response: ${body}`);
  return response;
}

function cookieHeader(setCookie: string): string {
  const cookies = setCookie
    .split(/,\s*(?=[^;,]+=)/)
    .map((value) => value.split(";", 1)[0]?.trim())
    .filter((value): value is string => Boolean(value));
  assert.ok(cookies.some((cookie) => cookie.startsWith("ace_session=")));
  assert.ok(cookies.some((cookie) => cookie.startsWith("ace_csrf=")));
  return cookies.join("; ");
}

async function readEventStream(response: Response, controller: AbortController): Promise<string> {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 5_000);
  try {
    while (!output.includes("event: session.created")) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    if (timedOut) {
      throw new Error(`Timed out waiting for initial ACE event replay: ${String(error)}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => undefined);
    controller.abort();
  }
  return output;
}

async function stopServer(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): Promise<[number | null, NodeJS.Signals | null]> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return [child.exitCode, child.signalCode];
  }
  child.kill(signal);
  const timeout = setTimeout(() => child.kill("SIGKILL"), 7_000);
  try {
    const result = await once(child, "exit") as [number | null, NodeJS.Signals | null];
    if (result[1] === "SIGKILL") {
      throw new Error("HTTP server did not exit after SIGTERM");
    }
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  assert.ok(isObject(value), `${label} must be an object`);
  return value;
}

function stringValue(value: unknown, label: string): string {
  assert.ok(typeof value === "string", `${label} must be a string`);
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
