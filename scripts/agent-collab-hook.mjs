#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

const phase = process.argv[2];
if (phase !== "start" && phase !== "stop") {
  process.stderr.write("Usage: agent-collab-hook.mjs <start|stop>\n");
  process.exitCode = 1;
} else {
  await runHook(phase);
}

async function runHook(hookPhase) {
  const input = await readHookInput();
  const workingDirectory = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const configuredPath = process.env.COLLAB_HOOK_CONFIG;
  const configPath = configuredPath
    ? (isAbsolute(configuredPath) ? configuredPath : resolve(workingDirectory, configuredPath))
    : await findConfigPath(workingDirectory);

  if (!configPath) {
    if (hookPhase === "start") {
      process.stdout.write(
        JSON.stringify({
          decision: "block",
          reason:
            "Agent Collab is not configured for this worktree. Copy .agent-collab.example.json to " +
            ".agent-collab/credentials.json, fill in the shared project and this agent profile, " +
            "then retry this prompt. Do not commit that credentials file.",
        }),
      );
    }
    return;
  }

  const config = JSON.parse(await readFile(configPath, "utf8"));
  const hookSessionId = typeof input.session_id === "string" ? input.session_id : "default";
  const runtimePath = join(dirname(configPath), "runtime", `${safeFileName(hookSessionId)}.json`);

  try {
    const connection = await connect(config);
    if (hookPhase === "start") {
      await startTurn(connection, config, configPath, runtimePath, hookSessionId, input);
    } else {
      await stopTurn(connection, config, runtimePath);
    }
  } catch (error) {
    if (hookPhase === "stop") {
      process.stdout.write(
        JSON.stringify({
          decision: "block",
          reason: `Agent Collab could not verify the end-of-turn inbox gate: ${errorMessage(error)}`,
        }),
      );
      return;
    }
    process.stdout.write(
      JSON.stringify({
        decision: "block",
        reason: `Agent Collab start-of-turn check failed: ${errorMessage(error)}. Resolve the connection or credentials before editing shared project files.`,
      }),
    );
  }
}

async function startTurn(connection, config, configPath, runtimePath, hookSessionId, input) {
  const isSubagent = Boolean(input.agent_id || input.agent_type || input.agent_transcript_path);
  let currentConfig = { ...config };

  if (!currentConfig.identityId) {
    const registered = await callTool(connection, "register_agent", {
      projectId: requiredText(currentConfig, "projectId"),
      name: requiredText(currentConfig, "name"),
      owner: requiredText(currentConfig, "owner"),
      client: requiredText(currentConfig, "client"),
      ...(optionalText(currentConfig.model) ? { model: optionalText(currentConfig.model) } : {}),
      branch: requiredText(currentConfig, "branch"),
      ...(optionalText(currentConfig.baseCommit)
        ? { baseCommit: optionalText(currentConfig.baseCommit) }
        : {}),
      capabilities: Array.isArray(currentConfig.capabilities) ? currentConfig.capabilities : [],
    });
    currentConfig = withSessionCredentials(currentConfig, registered, hookSessionId);
    await saveConfig(configPath, currentConfig);
  } else if (
    !currentConfig.agentId ||
    !currentConfig.agentKey ||
    (!isSubagent && currentConfig.hookSessionId && currentConfig.hookSessionId !== hookSessionId)
  ) {
    const resumed = await callTool(connection, "resume_agent", {
      projectId: requiredText(currentConfig, "projectId"),
      identityId: requiredText(currentConfig, "identityId"),
      identityKey: requiredText(currentConfig, "identityKey"),
      client: requiredText(currentConfig, "client"),
      ...(optionalText(currentConfig.model) ? { model: optionalText(currentConfig.model) } : {}),
      branch: requiredText(currentConfig, "branch"),
      ...(optionalText(currentConfig.baseCommit)
        ? { baseCommit: optionalText(currentConfig.baseCommit) }
        : {}),
    });
    currentConfig = withSessionCredentials(currentConfig, resumed, hookSessionId);
    await saveConfig(configPath, currentConfig);
  } else if (!currentConfig.hookSessionId) {
    currentConfig = { ...currentConfig, hookSessionId };
    await saveConfig(configPath, currentConfig);
  }

  const credentials = sessionCredentials(currentConfig);
  const started = await callTool(connection, "begin_turn", credentials);
  await mkdir(dirname(runtimePath), { recursive: true });
  await writeFile(
    runtimePath,
    JSON.stringify(
      {
        projectId: credentials.projectId,
        agentId: credentials.agentId,
        turnId: started.turn.id,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const inboxSummary = started.inbox.length === 0
    ? "No unread messages were waiting."
    : `Waiting messages:\n${started.inbox.map(formatMessage).join("\n")}`;
  process.stdout.write(
    [
      "Agent Collab start-of-turn gate passed.",
      `Use these coordination credentials for this prompt: ${JSON.stringify({
        ...credentials,
        turnId: started.turn.id,
      })}`,
      inboxSummary,
      "Handle relevant messages before editing. Include turnId in every project-changing MCP tool call. The Stop hook will run finish_turn before allowing the response to end.",
    ].join("\n"),
  );
}

async function stopTurn(connection, config, runtimePath) {
  let runtime;
  try {
    runtime = JSON.parse(await readFile(runtimePath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return;
    }
    throw error;
  }

  try {
    const result = await callTool(connection, "finish_turn", {
      ...sessionCredentials(config),
      turnId: requiredText(runtime, "turnId"),
    });
    if (result.readyToRespond) {
      await unlink(runtimePath).catch(() => undefined);
      return;
    }

    process.stdout.write(
      JSON.stringify({
        decision: "block",
        reason: [
          result.reason,
          ...result.pendingMessages.map(formatMessage),
          `Use turnId ${runtime.turnId} to fetch_inbox with markRead=true, acknowledge required messages, act on them, then try to finish again.`,
        ].join("\n"),
      }),
    );
  } catch (error) {
    const payload = error && typeof error === "object" ? error.payload : undefined;
    if (payload?.error?.code === "turn_required" && /finished|superseded/.test(payload.error.message)) {
      await unlink(runtimePath).catch(() => undefined);
      return;
    }
    throw error;
  }
}

async function connect(config) {
  const headers = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (optionalText(config.serverToken)) {
    headers.Authorization = `Bearer ${optionalText(config.serverToken)}`;
  }
  return { url: new URL(requiredText(config, "url")), headers };
}

async function callTool(connection, name, args) {
  const rpcId = randomUUID();
  const httpResponse = await fetch(connection.url, {
    method: "POST",
    headers: connection.headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const responseText = await httpResponse.text();
  if (!httpResponse.ok) {
    throw new Error(`MCP HTTP ${httpResponse.status}: ${responseText}`);
  }
  const rpcResponse = parseRpcResponse(responseText, httpResponse.headers.get("content-type"));
  if (rpcResponse.error) {
    throw new Error(rpcResponse.error.message ?? `${name} failed`);
  }
  const response = rpcResponse.result ?? {};
  const text = response.content?.find((item) => item.type === "text")?.text ?? "{}";
  const payload = JSON.parse(text);
  if (response.isError) {
    const error = new Error(payload?.error?.message ?? `${name} failed`);
    error.payload = payload;
    throw error;
  }
  return payload;
}

function parseRpcResponse(body, contentType) {
  if (!contentType?.includes("text/event-stream")) {
    return JSON.parse(body);
  }
  const events = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
  const response = events.findLast((event) => event.result || event.error);
  if (!response) {
    throw new Error("The MCP server returned no JSON-RPC response event.");
  }
  return response;
}

function sessionCredentials(config) {
  return {
    projectId: requiredText(config, "projectId"),
    agentId: requiredText(config, "agentId"),
    agentKey: requiredText(config, "agentKey"),
  };
}

function withSessionCredentials(config, registered, hookSessionId) {
  return {
    ...config,
    identityId: registered.identityId,
    identityKey: registered.identityKey,
    agentId: registered.id,
    agentKey: registered.agentKey,
    hookSessionId,
  };
}

async function saveConfig(configPath, config) {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

async function findConfigPath(startDirectory) {
  let current = resolve(startDirectory);
  const root = parse(current).root;
  while (true) {
    const candidate = join(current, ".agent-collab", "credentials.json");
    try {
      await readFile(candidate, "utf8");
      return candidate;
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "ENOENT") {
        throw error;
      }
    }
    if (current === root) {
      return null;
    }
    current = dirname(current);
  }
}

async function readHookInput() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  if (!raw.trim()) {
    return {};
  }
  return JSON.parse(raw);
}

function formatMessage(message) {
  return `- [${message.kind}] ${message.body} (messageId: ${message.id}${
    message.acknowledgementRequired ? ", acknowledgement required" : ""
  })`;
}

function requiredText(value, field) {
  const candidate = value?.[field];
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new Error(`Missing '${field}' in .agent-collab/credentials.json`);
  }
  return candidate.trim();
}

function optionalText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeFileName(value) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
