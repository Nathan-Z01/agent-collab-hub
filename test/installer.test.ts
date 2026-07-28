import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { installProject } from "../src/installer.js";

const projectId = "11111111-1111-4111-8111-111111111111";

test("installs both clients without overwriting unrelated project configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-collab-install-"));
  await writeFile(join(root, ".gitignore"), "node_modules/\n", "utf8");
  await writeFile(join(root, "AGENTS.md"), "# Existing project rules\n", "utf8");
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { existing: { command: "x" } } }), "utf8");

  const result = await installProject({
    cwd: root,
    url: "https://collab.example",
    serverToken: "a-long-private-shared-server-token",
    projectId,
    name: "backend-agent",
    owner: "Alice",
    client: "Codex",
    branch: "agent/alice/backend",
    capabilities: ["Backend", "testing", "backend"],
  });

  assert.equal(result.preservedIdentity, false);
  const credentials = JSON.parse(await readFile(join(root, ".agent-collab", "credentials.json"), "utf8"));
  assert.equal(credentials.url, "https://collab.example/mcp");
  assert.deepEqual(credentials.capabilities, ["backend", "testing"]);
  assert.equal((await stat(join(root, ".agent-collab", "credentials.json"))).mode & 0o777, 0o600);

  const mcp = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.existing.command, "x");
  assert.equal(mcp.mcpServers["agent-collab"].type, "stdio");

  const codexHooks = JSON.parse(await readFile(join(root, ".codex", "hooks.json"), "utf8"));
  const claudeHooks = JSON.parse(await readFile(join(root, ".claude", "settings.json"), "utf8"));
  assert.match(JSON.stringify(codexHooks), /agent-collab-hook\.mjs start/);
  assert.match(JSON.stringify(claudeHooks), /agent-collab-hook\.mjs stop/);
  assert.match(await readFile(join(root, ".codex", "config.toml"), "utf8"), /mcp_servers\.agent-collab/);
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /Existing project rules/);
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /begin_turn/);
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /get_ace_workspace/);
  assert.equal(await readFile(join(root, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  assert.match(await readFile(join(root, ".gitignore"), "utf8"), /\.agent-collab\//);
});

test("reinstalling preserves a persistent identity only for the same project and branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-collab-reinstall-"));
  await installProject({
    cwd: root,
    url: "https://collab.example/mcp",
    projectId,
    name: "frontend-agent",
    owner: "Bob",
    client: "Claude Code",
    branch: "agent/bob/frontend",
    capabilities: ["frontend"],
  });
  const credentialsPath = join(root, ".agent-collab", "credentials.json");
  const credentials = JSON.parse(await readFile(credentialsPath, "utf8"));
  credentials.identityId = "identity-id";
  credentials.identityKey = "identity-key-value-with-enough-length";
  credentials.agentId = "agent-id";
  credentials.agentKey = "agent-key-value-with-enough-length";
  await writeFile(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });

  const result = await installProject({
    cwd: root,
    url: "https://new-host.example/mcp",
    projectId,
    name: "frontend-agent",
    owner: "Bob",
    client: "Claude Code",
    branch: "agent/bob/frontend",
    capabilities: ["frontend", "review"],
  });

  assert.equal(result.preservedIdentity, true);
  const updated = JSON.parse(await readFile(credentialsPath, "utf8"));
  assert.equal(updated.identityId, "identity-id");
  assert.equal(updated.identityKey, "identity-key-value-with-enough-length");
  assert.equal(updated.url, "https://new-host.example/mcp");
});

test("refuses to install an agent on the default branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-collab-main-"));
  await assert.rejects(
    installProject({
      cwd: root,
      url: "https://collab.example/mcp",
      projectId,
      name: "unsafe-agent",
      owner: "Alice",
      client: "Codex",
      branch: "main",
      capabilities: [],
    }),
    /unique feature branch/,
  );
});
