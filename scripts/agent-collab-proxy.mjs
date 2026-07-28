#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

const configPath = await findConfigPath(process.cwd());
if (!configPath) {
  process.stderr.write("Agent Collab is not configured. Run: agent-collab-hub install\n");
  process.exit(1);
}

const config = JSON.parse(await readFile(configPath, "utf8"));
const headers = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "MCP-Protocol-Version": "2025-06-18",
};
if (optionalText(config.serverToken)) {
  headers.Authorization = `Bearer ${optionalText(config.serverToken)}`;
}
const target = new URL(requiredText(config, "url"));

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inputBuffer += chunk;
  const lines = inputBuffer.split(/\r?\n/);
  inputBuffer = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim()) void forward(line);
  }
});

process.stdin.on("end", () => {
  if (inputBuffer.trim()) void forward(inputBuffer);
});

async function forward(line) {
  let request;
  try {
    request = JSON.parse(line);
    const response = await fetch(target, { method: "POST", headers, body: line });
    const body = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${body}`);
    if (!body.trim() || request.id === undefined) return;
    const message = parseRpcResponse(body, response.headers.get("content-type"));
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch (error) {
    process.stderr.write(`Agent Collab relay error: ${errorMessage(error)}\n`);
    if (request?.id !== undefined) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: `Shared Agent Collab hub unavailable: ${errorMessage(error)}` },
        })}\n`,
      );
    }
  }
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

async function findConfigPath(startDirectory) {
  const configuredPath = process.env.COLLAB_HOOK_CONFIG;
  if (configuredPath) {
    return isAbsolute(configuredPath) ? configuredPath : resolve(startDirectory, configuredPath);
  }
  let current = resolve(startDirectory);
  const root = parse(current).root;
  while (true) {
    const candidate = join(current, ".agent-collab", "credentials.json");
    try {
      await readFile(candidate, "utf8");
      return candidate;
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
    }
    if (current === root) return null;
    current = dirname(current);
  }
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

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
