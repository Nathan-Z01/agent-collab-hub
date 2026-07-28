import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MANAGED_RULES_START = "<!-- agent-collab:start -->";
const MANAGED_RULES_END = "<!-- agent-collab:end -->";
const MANAGED_CODEX_START = "# agent-collab:start";
const MANAGED_CODEX_END = "# agent-collab:end";
const HOOK_COMMAND = "node .agent-collab/bin/agent-collab-hook.mjs";

export interface InstallOptions {
  cwd: string;
  url: string;
  serverToken?: string;
  projectId: string;
  name: string;
  owner: string;
  client: string;
  model?: string;
  branch: string;
  baseCommit?: string;
  capabilities: string[];
}

export interface InstallResult {
  root: string;
  created: string[];
  updated: string[];
  preservedIdentity: boolean;
}

interface CredentialsFile {
  url: string;
  serverToken?: string;
  projectId: string;
  name: string;
  owner: string;
  client: string;
  model?: string;
  branch: string;
  baseCommit?: string;
  capabilities: string[];
  identityId?: string;
  identityKey?: string;
  agentId?: string;
  agentKey?: string;
  hookSessionId?: string;
}

export async function installProject(options: InstallOptions): Promise<InstallResult> {
  const root = resolve(options.cwd);
  validateInstallOptions(options);

  const created: string[] = [];
  const updated: string[] = [];
  const record = (path: string, existed: boolean): void => {
    (existed ? updated : created).push(path);
  };

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const privateDirectory = join(root, ".agent-collab");
  const binaryDirectory = join(privateDirectory, "bin");
  await mkdir(binaryDirectory, { recursive: true });

  for (const scriptName of ["agent-collab-hook.mjs", "agent-collab-proxy.mjs"]) {
    const destination = join(binaryDirectory, scriptName);
    const existed = await pathExists(destination);
    await copyFile(join(packageRoot, "scripts", scriptName), destination);
    await chmod(destination, 0o755);
    record(relativePath(root, destination), existed);
  }

  const credentialsPath = join(privateDirectory, "credentials.json");
  const previousCredentials = await readJsonFile<CredentialsFile>(credentialsPath);
  const preservedIdentity = Boolean(
    previousCredentials &&
      previousCredentials.projectId === options.projectId &&
      previousCredentials.branch === options.branch &&
      previousCredentials.identityId &&
      previousCredentials.identityKey,
  );
  const credentials: CredentialsFile = {
    url: normalizeMcpUrl(options.url),
    ...(options.serverToken ? { serverToken: options.serverToken } : {}),
    projectId: options.projectId,
    name: options.name,
    owner: options.owner,
    client: options.client,
    ...(options.model ? { model: options.model } : {}),
    branch: options.branch,
    ...(options.baseCommit ? { baseCommit: options.baseCommit } : {}),
    capabilities: uniqueStrings(options.capabilities),
    ...(preservedIdentity
      ? {
          identityId: previousCredentials?.identityId,
          identityKey: previousCredentials?.identityKey,
          agentId: previousCredentials?.agentId,
          agentKey: previousCredentials?.agentKey,
          hookSessionId: previousCredentials?.hookSessionId,
        }
      : {}),
  };
  await writeJsonFile(credentialsPath, credentials, 0o600);
  record(relativePath(root, credentialsPath), Boolean(previousCredentials));

  const codexHooksPath = join(root, ".codex", "hooks.json");
  const codexHooks = await readJsonFile<Record<string, unknown>>(codexHooksPath);
  await writeJsonFile(codexHooksPath, mergeHooks(codexHooks ?? {}, true));
  record(relativePath(root, codexHooksPath), codexHooks !== null);

  const claudeSettingsPath = join(root, ".claude", "settings.json");
  const claudeSettings = await readJsonFile<Record<string, unknown>>(claudeSettingsPath);
  await writeJsonFile(claudeSettingsPath, mergeHooks(claudeSettings ?? {}, false));
  record(relativePath(root, claudeSettingsPath), claudeSettings !== null);

  const claudeMcpPath = join(root, ".mcp.json");
  const claudeMcp = await readJsonFile<Record<string, unknown>>(claudeMcpPath);
  await writeJsonFile(claudeMcpPath, mergeClaudeMcp(claudeMcp ?? {}));
  record(relativePath(root, claudeMcpPath), claudeMcp !== null);

  const codexConfigPath = join(root, ".codex", "config.toml");
  const previousCodexConfig = await readTextFile(codexConfigPath);
  await writeTextFile(codexConfigPath, replaceManagedBlock(previousCodexConfig, codexMcpBlock()));
  record(relativePath(root, codexConfigPath), previousCodexConfig !== null);

  const rulesTemplate = await readFile(join(packageRoot, "templates", "AGENT_RULES.md"), "utf8");
  const agentsPath = join(root, "AGENTS.md");
  const previousAgents = await readTextFile(agentsPath);
  const managedRules = `${MANAGED_RULES_START}\n${rulesTemplate.trim()}\n${MANAGED_RULES_END}`;
  await writeTextFile(agentsPath, replaceManagedBlock(previousAgents, managedRules, MANAGED_RULES_START, MANAGED_RULES_END));
  record(relativePath(root, agentsPath), previousAgents !== null);

  const claudePath = join(root, "CLAUDE.md");
  const previousClaude = await readTextFile(claudePath);
  if (!previousClaude?.split(/\r?\n/).some((line) => line.trim() === "@AGENTS.md")) {
    await writeTextFile(claudePath, `${previousClaude?.trimEnd() ?? ""}${previousClaude ? "\n\n" : ""}@AGENTS.md\n`);
    record(relativePath(root, claudePath), previousClaude !== null);
  }

  const gitignorePath = join(root, ".gitignore");
  const previousGitignore = await readTextFile(gitignorePath);
  const gitignoreLines = previousGitignore?.split(/\r?\n/) ?? [];
  if (!gitignoreLines.includes(".agent-collab/")) {
    await writeTextFile(
      gitignorePath,
      `${previousGitignore?.trimEnd() ?? ""}${previousGitignore ? "\n" : ""}.agent-collab/\n`,
    );
    record(relativePath(root, gitignorePath), previousGitignore !== null);
  }

  return { root, created, updated, preservedIdentity };
}

export async function diagnoseInstallation(cwd: string): Promise<{
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}> {
  const root = resolve(cwd);
  const credentialsPath = join(root, ".agent-collab", "credentials.json");
  const credentials = await readJsonFile<CredentialsFile>(credentialsPath);
  const checks = [
    {
      name: "Node.js",
      ok: Number(process.versions.node.split(".")[0]) >= 22,
      detail: `v${process.versions.node}`,
    },
    {
      name: "Credentials",
      ok: credentials !== null,
      detail: credentials ? relativePath(root, credentialsPath) : "Run agent-collab-hub install",
    },
    {
      name: "Codex hooks",
      ok: await pathExists(join(root, ".codex", "hooks.json")),
      detail: ".codex/hooks.json",
    },
    {
      name: "Claude hooks",
      ok: await pathExists(join(root, ".claude", "settings.json")),
      detail: ".claude/settings.json",
    },
    {
      name: "Local MCP relay",
      ok: await pathExists(join(root, ".agent-collab", "bin", "agent-collab-proxy.mjs")),
      detail: ".agent-collab/bin/agent-collab-proxy.mjs",
    },
  ];

  if (credentials) {
    try {
      const healthUrl = new URL(credentials.url);
      healthUrl.pathname = "/health";
      healthUrl.search = "";
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) });
      checks.push({
        name: "Shared hub",
        ok: response.ok,
        detail: response.ok ? healthUrl.toString() : `HTTP ${response.status}`,
      });
    } catch (error) {
      checks.push({
        name: "Shared hub",
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { ok: checks.every((check) => check.ok), checks };
}

function validateInstallOptions(options: InstallOptions): void {
  normalizeMcpUrl(options.url);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(options.projectId)) {
    throw new Error("--project must be the UUID returned by create-project.");
  }
  for (const [name, value] of [
    ["name", options.name],
    ["owner", options.owner],
    ["client", options.client],
    ["branch", options.branch],
  ] as const) {
    if (!value.trim()) throw new Error(`--${name} is required.`);
  }
  if (["main", "master"].includes(options.branch.trim().toLowerCase())) {
    throw new Error("--branch must be a unique feature branch, not main or master.");
  }
}

function normalizeMcpUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("--url must use http or https.");
  if (!url.pathname || url.pathname === "/") url.pathname = "/mcp";
  return url.toString();
}

function mergeHooks(input: Record<string, unknown>, includeStatus: boolean): Record<string, unknown> {
  const hooks = isRecord(input.hooks) ? input.hooks : {};
  return {
    ...input,
    hooks: {
      ...hooks,
      UserPromptSubmit: upsertHook(hooks.UserPromptSubmit, "start", includeStatus ? "Checking the shared-agent inbox" : undefined),
      Stop: upsertHook(hooks.Stop, "stop", includeStatus ? "Checking for new agent messages" : undefined),
    },
  };
}

function upsertHook(value: unknown, phase: "start" | "stop", statusMessage?: string): unknown[] {
  const existing = Array.isArray(value) ? value.filter((entry) => !containsManagedCommand(entry)) : [];
  const hook: Record<string, unknown> = {
    type: "command",
    command: `${HOOK_COMMAND} ${phase}`,
    timeout: 30,
    ...(statusMessage ? { statusMessage } : {}),
  };
  return [...existing, { hooks: [hook] }];
}

function containsManagedCommand(value: unknown): boolean {
  return JSON.stringify(value).includes("agent-collab-hook.mjs");
}

function mergeClaudeMcp(input: Record<string, unknown>): Record<string, unknown> {
  const servers = isRecord(input.mcpServers) ? input.mcpServers : {};
  return {
    ...input,
    mcpServers: {
      ...servers,
      "agent-collab": {
        type: "stdio",
        command: "node",
        args: ["${CLAUDE_PROJECT_DIR}/.agent-collab/bin/agent-collab-proxy.mjs"],
      },
    },
  };
}

function codexMcpBlock(): string {
  return [
    MANAGED_CODEX_START,
    "[mcp_servers.agent-collab]",
    'command = "node"',
    'args = [".agent-collab/bin/agent-collab-proxy.mjs"]',
    MANAGED_CODEX_END,
  ].join("\n");
}

function replaceManagedBlock(
  current: string | null,
  block: string,
  start = MANAGED_CODEX_START,
  end = MANAGED_CODEX_END,
): string {
  const text = current?.trimEnd() ?? "";
  const startIndex = text.indexOf(start);
  const endIndex = text.indexOf(end);
  if (startIndex >= 0 && endIndex >= startIndex) {
    return `${text.slice(0, startIndex)}${block}${text.slice(endIndex + end.length)}`.trimEnd() + "\n";
  }
  return `${text}${text ? "\n\n" : ""}${block}\n`;
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  const text = await readTextFile(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Cannot update ${path}: it is not valid JSON.`);
  }
}

async function writeJsonFile(path: string, value: unknown, mode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { ...(mode ? { mode } : {}) });
  if (mode) await chmod(path, mode);
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeTextFile(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value, "utf8");
}

async function pathExists(path: string): Promise<boolean> {
  return (await readTextFile(path)) !== null;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

function relativePath(root: string, path: string): string {
  return path.slice(root.length + 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
