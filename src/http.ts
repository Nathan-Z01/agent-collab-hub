import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { loadConfig } from "./config.js";
import { DomainError } from "./domain/errors.js";
import { log } from "./logger.js";
import { createMcpServer } from "./mcp/create-server.js";
import { CollaborationService } from "./services/collaboration-service.js";
import { CollaborationRepository } from "./storage/collaboration-repository.js";

const config = loadConfig();
const repository = new CollaborationRepository(config.databasePath);
const service = new CollaborationService(repository);
const app = createMcpExpressApp({ host: config.host });

app.get("/health", (_request: Request, response: Response) => {
  response.json({ data: { status: "ok", service: "agent-collab-mcp", version: "0.1.0" } });
});

app.get("/", (_request: Request, response: Response) => {
  response.json({
    data: {
      name: "Agent Collab MCP",
      mcpEndpoint: "/mcp",
      healthEndpoint: "/health",
      operatorStateEndpoint: "/api/v1/projects/:projectId/state",
    },
  });
});

app.use((request: Request, response: Response, next: NextFunction) => {
  if (config.allowedHosts.length === 0) {
    next();
    return;
  }
  const hostname = (request.headers.host ?? "").split(":")[0]?.toLowerCase() ?? "";
  if (!config.allowedHosts.includes(hostname)) {
    response.status(403).json({ error: { code: "host_not_allowed", message: "Host is not allowed." } });
    return;
  }
  next();
});

const requireServerToken = (request: Request, response: Response, next: NextFunction): void => {
  if (!config.serverToken) {
    next();
    return;
  }
  const authorization = request.headers.authorization;
  const supplied = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!safeTextEqual(supplied, config.serverToken)) {
    response.status(401).json({
      error: { code: "authentication_failed", message: "A valid bearer token is required." },
    });
    return;
  }
  next();
};

app.post("/mcp", requireServerToken, async (request: Request, response: Response) => {
  const server = createMcpServer(service);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  } catch (error) {
    log("error", "MCP request failed", { error: errorMessage(error) });
    if (!response.headersSent) {
      response.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  } finally {
    await transport.close();
    await server.close();
  }
});

app.get("/mcp", requireServerToken, (_request: Request, response: Response) => {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "GET is unavailable for this stateless MCP endpoint." },
    id: null,
  });
});

app.delete("/mcp", requireServerToken, (_request: Request, response: Response) => {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "DELETE is unavailable for this stateless MCP endpoint." },
    id: null,
  });
});

app.get(
  "/api/v1/projects/:projectId/state",
  requireServerToken,
  (request: Request, response: Response) => {
    try {
      const projectIdParameter = request.params.projectId;
      const projectId = Array.isArray(projectIdParameter)
        ? (projectIdParameter[0] ?? "")
        : (projectIdParameter ?? "");
      response.json({ data: service.getProjectStateForOperator(projectId) });
    } catch (error) {
      if (error instanceof DomainError) {
        response.status(error.code === "not_found" ? 404 : 422).json({
          error: { code: error.code, message: error.message, details: error.details },
        });
        return;
      }
      log("error", "Operator state request failed", { error: errorMessage(error) });
      response.status(500).json({
        error: { code: "internal_error", message: "Internal server error." },
      });
    }
  },
);

const httpServer = app.listen(config.port, config.host, () => {
  log("info", "Agent Collab MCP listening", {
    host: config.host,
    port: config.port,
    databasePath: config.databasePath,
    authentication: config.serverToken ? "bearer" : "local-only/no-token",
  });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log("info", "Shutting down Agent Collab MCP", { signal });
    httpServer.close(() => {
      repository.close();
      process.exit(0);
    });
  });
}

function safeTextEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
