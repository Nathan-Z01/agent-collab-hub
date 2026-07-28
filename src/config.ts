import { DomainError } from "./domain/errors.js";

export interface AppConfig {
  host: string;
  port: number;
  databasePath: string;
  serverToken: string | null;
  allowedHosts: string[];
  trustProxy: boolean;
  aceSandboxApiUrl: string | null;
  aceSandboxToken: string | null;
  aceSandboxProviderName: string;
  aceSandboxIsolation: "microvm" | "container" | "unknown";
  aceSandboxRequestTimeoutMs: number;
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const host = environment.HOST?.trim() || "127.0.0.1";
  const port = parsePort(environment.PORT);
  const databasePath = environment.COLLAB_DB_PATH?.trim() || ".data/agent-collab.sqlite";
  const serverToken = environment.COLLAB_MCP_TOKEN?.trim() || null;
  const allowedHosts = (environment.ALLOWED_HOSTS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const trustProxy = parseBoolean(environment.TRUST_PROXY, false, "TRUST_PROXY");
  const aceSandboxApiUrl = environment.ACE_SANDBOX_API_URL?.trim() || null;
  const aceSandboxToken = environment.ACE_SANDBOX_TOKEN?.trim() || null;
  const aceSandboxProviderName = environment.ACE_SANDBOX_PROVIDER_NAME?.trim() || "http-sandbox";
  const aceSandboxIsolation = parseIsolation(environment.ACE_SANDBOX_ISOLATION);
  const aceSandboxRequestTimeoutMs = parsePositiveInteger(
    environment.ACE_SANDBOX_REQUEST_TIMEOUT_MS,
    30_000,
    "ACE_SANDBOX_REQUEST_TIMEOUT_MS",
    600_000,
  );

  if (!isLoopback(host) && (!serverToken || serverToken.length < 24)) {
    throw new DomainError(
      "validation_error",
      "COLLAB_MCP_TOKEN with at least 24 characters is required when HOST is not loopback.",
    );
  }

  if (databasePath === ":memory:") {
    throw new DomainError(
      "validation_error",
      "COLLAB_DB_PATH=:memory: is unavailable in ACE mode; use a shared filesystem database path.",
    );
  }

  if (Boolean(aceSandboxApiUrl) !== Boolean(aceSandboxToken)) {
    throw new DomainError(
      "validation_error",
      "ACE_SANDBOX_API_URL and ACE_SANDBOX_TOKEN must be configured together.",
    );
  }
  if (aceSandboxApiUrl) {
    let parsed: URL;
    try {
      parsed = new URL(aceSandboxApiUrl);
    } catch {
      throw new DomainError("validation_error", "ACE_SANDBOX_API_URL must be a valid URL.");
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname))) {
      throw new DomainError(
        "validation_error",
        "ACE_SANDBOX_API_URL must use HTTPS unless the broker is on loopback.",
      );
    }
  }

  return {
    host,
    port,
    databasePath,
    serverToken,
    allowedHosts,
    trustProxy,
    aceSandboxApiUrl,
    aceSandboxToken,
    aceSandboxProviderName,
    aceSandboxIsolation,
    aceSandboxRequestTimeoutMs,
  };
}

function parsePort(value: string | undefined): number {
  const port = value ? Number(value) : 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DomainError("validation_error", "PORT must be an integer from 1 to 65535.");
  }
  return port;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function parseIsolation(value: string | undefined): AppConfig["aceSandboxIsolation"] {
  const isolation = value?.trim().toLowerCase() || "unknown";
  if (isolation !== "microvm" && isolation !== "container" && isolation !== "unknown") {
    throw new DomainError(
      "validation_error",
      "ACE_SANDBOX_ISOLATION must be microvm, container, or unknown.",
    );
  }
  return isolation;
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new DomainError(
      "validation_error",
      `${name} must be a positive integer no greater than ${maximum}.`,
    );
  }
  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
  if (!value) {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  throw new DomainError("validation_error", `${name} must be true or false.`);
}
