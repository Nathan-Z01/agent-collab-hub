import { DomainError } from "./domain/errors.js";

export interface AppConfig {
  host: string;
  port: number;
  databasePath: string;
  serverToken: string | null;
  allowedHosts: string[];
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

  if (!isLoopback(host) && (!serverToken || serverToken.length < 24)) {
    throw new DomainError(
      "validation_error",
      "COLLAB_MCP_TOKEN with at least 24 characters is required when HOST is not loopback.",
    );
  }

  return { host, port, databasePath, serverToken, allowedHosts };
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
