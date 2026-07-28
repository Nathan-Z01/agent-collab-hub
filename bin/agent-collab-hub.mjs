#!/usr/bin/env node

import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8"));
const [command = "help", ...rawArguments] = process.argv.slice(2);

try {
  switch (command) {
    case "serve":
      await serve(parseArguments(rawArguments));
      break;
    case "stdio":
      await importBuiltModule("stdio.js");
      break;
    case "create-project":
      await createProject(parseArguments(rawArguments));
      break;
    case "install":
    case "init":
      await install(parseArguments(rawArguments));
      break;
    case "doctor":
      await doctor(parseArguments(rawArguments));
      break;
    case "version":
    case "--version":
    case "-v":
      process.stdout.write(`${version}\n`);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      throw new Error(`Unknown command '${command}'. Run agent-collab-hub help.`);
  }
} catch (error) {
  process.stderr.write(`Agent Collab: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}

async function serve(arguments_) {
  const publicMode = booleanFlag(arguments_, "public");
  const host = option(arguments_, "host") ?? (publicMode ? "0.0.0.0" : process.env.HOST);
  const dataPath = option(arguments_, "data") ?? process.env.COLLAB_DB_PATH ?? ".data/agent-collab.sqlite";
  const configuredToken = option(arguments_, "token") ?? process.env.COLLAB_MCP_TOKEN;
  const tokenFile = option(arguments_, "token-file") ?? `${resolve(dataPath)}.token`;
  const persistedToken = !configuredToken && host && !isLoopback(host)
    ? await loadOrCreateToken(tokenFile)
    : null;
  const token = configuredToken ?? persistedToken?.token;

  setEnvironment("HOST", host);
  setEnvironment("PORT", option(arguments_, "port"));
  setEnvironment("COLLAB_DB_PATH", dataPath);
  setEnvironment("COLLAB_MCP_TOKEN", token);
  setEnvironment("ALLOWED_HOSTS", option(arguments_, "allowed-hosts"));

  if (persistedToken?.created) {
    process.stderr.write(
      `Shared hub token (saved with private permissions at ${tokenFile}):\n${persistedToken.token}\n\n`,
    );
  } else if (persistedToken) {
    process.stderr.write(`Using the persisted shared hub token from ${tokenFile}.\n`);
  }
  await importBuiltModule("http.js");
}

async function loadOrCreateToken(path) {
  try {
    const token = (await readFile(path, "utf8")).trim();
    if (token.length < 24) throw new Error(`The persisted hub token at ${path} is shorter than 24 characters.`);
    return { token, created: false };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const token = randomBytes(32).toString("hex");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${token}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return { token, created: true };
}

async function createProject(arguments_) {
  const url = normalizeMcpUrl(requiredOption(arguments_, "url", "COLLAB_MCP_URL"));
  const token = option(arguments_, "token") ?? process.env.COLLAB_MCP_TOKEN;
  const name = requiredOption(arguments_, "name", "COLLAB_PROJECT_NAME");
  const repositoryUrl = option(arguments_, "repository");
  const project = await callTool(url, token, "create_project", {
    name,
    ...(repositoryUrl ? { repositoryUrl } : {}),
  });
  process.stdout.write(
    `${JSON.stringify({
      projectId: project.id,
      name: project.name,
      next: "Share projectId, the hub URL, and the hub token privately with your teammate.",
    }, null, 2)}\n`,
  );
}

async function install(arguments_) {
  const { installProject } = await importBuiltModule("installer.js");
  const result = await installProject({
    cwd: option(arguments_, "cwd") ?? process.cwd(),
    url: requiredOption(arguments_, "url", "COLLAB_MCP_URL"),
    serverToken: option(arguments_, "token") ?? process.env.COLLAB_MCP_TOKEN,
    projectId: requiredOption(arguments_, "project", "COLLAB_PROJECT_ID"),
    name: requiredOption(arguments_, "name", "COLLAB_AGENT_NAME"),
    owner: requiredOption(arguments_, "owner", "COLLAB_AGENT_OWNER"),
    client: requiredOption(arguments_, "client", "COLLAB_AGENT_CLIENT"),
    model: option(arguments_, "model") ?? process.env.COLLAB_AGENT_MODEL,
    branch: requiredOption(arguments_, "branch", "COLLAB_AGENT_BRANCH"),
    baseCommit: option(arguments_, "base-commit"),
    capabilities: listOption(arguments_, "capabilities"),
  });
  const client = requiredOption(arguments_, "client", "COLLAB_AGENT_CLIENT");
  const codexRegistration = /codex/i.test(client) && !booleanFlag(arguments_, "skip-client-registration")
    ? await registerCodexRelay(result.root)
    : null;

  process.stdout.write(
    [
      "Agent Collab is installed for this worktree.",
      `Private identity file: ${resolve(result.root, ".agent-collab/credentials.json")}`,
      `Created: ${result.created.join(", ") || "none"}`,
      `Updated: ${result.updated.join(", ") || "none"}`,
      result.preservedIdentity
        ? "The existing persistent agent identity was preserved."
        : "The first Codex or Claude prompt will register this worktree's persistent identity.",
      ...(codexRegistration ? [codexRegistration] : []),
      "Restart the AI client from this project, approve its project hooks/MCP server, and prompt normally.",
    ].join("\n") + "\n",
  );
}

async function registerCodexRelay(root) {
  const available = await runCommand("codex", ["--version"]);
  if (available.code !== 0) {
    throw new Error(
      "The project files were installed, but Codex was not found on PATH. Install Codex and rerun this command, or use --skip-client-registration.",
    );
  }

  await runCommand("codex", ["mcp", "remove", "agent-collab"]);
  const proxyPath = resolve(root, ".agent-collab", "bin", "agent-collab-proxy.mjs");
  const added = await runCommand("codex", ["mcp", "add", "agent-collab", "--", process.execPath, proxyPath]);
  if (added.code !== 0) {
    throw new Error(`The project files were installed, but Codex MCP registration failed: ${added.stderr || added.stdout}`);
  }
  return "Codex MCP registration: agent-collab now points to this worktree's private relay.";
}

async function runCommand(command, args) {
  return await new Promise((resolveCommand) => {
    const child = spawn(command, args, {
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolveCommand({ code: 1, stdout, stderr: error.message }));
    child.on("close", (code) => resolveCommand({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

async function doctor(arguments_) {
  const { diagnoseInstallation } = await importBuiltModule("installer.js");
  const result = await diagnoseInstallation(option(arguments_, "cwd") ?? process.cwd());
  for (const check of result.checks) {
    process.stdout.write(`${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}\n`);
  }
  if (!result.ok) process.exitCode = 1;
}

async function callTool(url, token, name, args) {
  const headers = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": "2025-06-18",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Hub returned HTTP ${response.status}: ${body}`);
  const rpc = parseRpcResponse(body, response.headers.get("content-type"));
  if (rpc.error) throw new Error(rpc.error.message ?? `${name} failed`);
  const text = rpc.result?.content?.find((item) => item.type === "text")?.text ?? "{}";
  const payload = JSON.parse(text);
  if (rpc.result?.isError) throw new Error(payload?.error?.message ?? `${name} failed`);
  return payload;
}

function parseRpcResponse(body, contentType) {
  if (!contentType?.includes("text/event-stream")) return JSON.parse(body);
  const events = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
  const response = events.findLast((event) => event.result || event.error);
  if (!response) throw new Error("The hub returned no JSON-RPC response event.");
  return response;
}

function parseArguments(values) {
  const parsed = new Map();
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value?.startsWith("--")) throw new Error(`Unexpected argument '${value}'.`);
    const [rawKey, inlineValue] = value.slice(2).split("=", 2);
    if (inlineValue !== undefined) {
      parsed.set(rawKey, inlineValue);
      continue;
    }
    const next = values[index + 1];
    if (next && !next.startsWith("--")) {
      parsed.set(rawKey, next);
      index += 1;
    } else {
      parsed.set(rawKey, true);
    }
  }
  return parsed;
}

function option(arguments_, name) {
  const value = arguments_.get(name);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requiredOption(arguments_, name, environmentName) {
  const value = option(arguments_, name) ?? process.env[environmentName];
  if (!value?.trim()) throw new Error(`--${name} is required (or set ${environmentName}).`);
  return value.trim();
}

function listOption(arguments_, name) {
  const value = option(arguments_, name) ?? process.env.COLLAB_AGENT_CAPABILITIES ?? "";
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function booleanFlag(arguments_, name) {
  return arguments_.get(name) === true;
}

function normalizeMcpUrl(value) {
  const url = new URL(value);
  if (!url.pathname || url.pathname === "/") url.pathname = "/mcp";
  return url.toString();
}

function setEnvironment(name, value) {
  if (value) process.env[name] = value;
}

function isLoopback(host) {
  return ["127.0.0.1", "localhost", "::1"].includes(host);
}

async function importBuiltModule(fileName) {
  try {
    return await import(new URL(`../dist/${fileName}`, import.meta.url));
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error("The built package is missing. Run npm run build, or reinstall Agent Collab Hub.");
    }
    throw error;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function printHelp() {
  process.stdout.write(`Agent Collab Hub ${version}

Connect Codex, Claude Code, and other MCP agents to one shared project coordinator.

Commands:
  serve             Run the shared HTTP hub
  stdio             Run a local stdio hub
  create-project    Create a project on a running hub
  install           Install hooks and MCP adapters into a Git worktree
  doctor            Verify the local installation and hub connection
  version           Print the installed version

Host a shared hub:
  agent-collab-hub serve --public --data ./agent-collab.sqlite

Create the shared project:
  agent-collab-hub create-project --url https://hub.example/mcp --token SECRET --name "My app"

Install each teammate's isolated worktree:
  agent-collab-hub install --url https://hub.example/mcp --token SECRET \\
    --project UUID --name backend-agent --owner "Your name" --client Codex \\
    --branch agent/your-name/backend --capabilities backend,testing,review

All options also support COLLAB_MCP_* and COLLAB_AGENT_* environment variables.
The installer keeps tokens and persistent identity keys in ignored .agent-collab/ files.
`);
}
