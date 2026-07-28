import { Router, type NextFunction, type Request, type Response } from "express";
import { z, ZodError } from "zod";

import { DomainError } from "../domain/errors.js";
import type { CollaborationService } from "../services/collaboration-service.js";
import type { AceService } from "./ace-service.js";
import type { AceActor } from "./types.js";
import type { AceWebAuth } from "./web-auth.js";

export interface AceRouterDependencies {
  aceService: AceService;
  collaborationService: CollaborationService;
  auth: AceWebAuth;
  eventStreams?: Set<Response>;
}

const actorSchema = z
  .object({
    id: z.string().min(1).max(160),
    name: z.string().min(1).max(120),
    kind: z.literal("human").default("human"),
  })
  .strict();

const sessionSchema = z
  .object({
    title: z.string().min(1).max(200),
    summary: z.string().max(5_000).optional(),
    branch: z.string().min(1).max(240).optional(),
    baseCommit: z.string().max(80).optional(),
    taskId: z.string().uuid().optional(),
    assignedAgentIdentityId: z.string().uuid().optional(),
    actor: actorSchema,
  })
  .strict();

const statusSchema = z
  .object({
    status: z.enum(["planning", "active", "paused", "review", "completed"]),
    actor: actorSchema,
  })
  .strict();

const participantSchema = z
  .object({
    actor: actorSchema,
    role: z.enum(["owner", "editor", "viewer"]).default("editor"),
    presence: z.enum(["online", "away", "offline"]).default("online"),
  })
  .strict();

const messageSchema = z
  .object({
    actor: actorSchema,
    body: z.string().min(1).max(20_000),
  })
  .strict();

const planSchema = z
  .object({
    actor: actorSchema,
    markdown: z.string().max(128_000),
    expectedVersion: z.number().int().min(0),
  })
  .strict();

const approvalSchema = z
  .object({
    actor: actorSchema,
    expectedVersion: z.number().int().min(1),
  })
  .strict();

const runSchema = z
  .object({
    actor: actorSchema,
    prompt: z.string().min(1).max(50_000),
    intent: z.enum(["plan", "implement", "review"]),
    requestedAgentIdentityId: z.string().uuid().optional(),
    requestedClient: z.string().min(1).max(120).optional(),
  })
  .strict();

const actorOnlySchema = z.object({ actor: actorSchema }).strict();

const commandSchema = z
  .object({
    actor: actorSchema,
    command: z.string().min(1).max(5_000),
    cwd: z.string().max(1_000).default("."),
    timeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
  })
  .strict();

export function createAceRouter(dependencies: AceRouterDependencies): Router {
  const { aceService, collaborationService, auth } = dependencies;
  const router = Router();

  router.post("/api/v1/ace/login", auth.login);
  router.post("/api/v1/ace/logout", auth.requireAuth, auth.logout);
  router.use("/api/v1/projects/:projectId/ace", auth.requireAuth);

  router.get("/api/v1/projects/:projectId/ace/capabilities", (_request, response) => {
    response.json({ data: { sandbox: aceService.sandboxCapabilities() } });
  });

  router.get(
    "/api/v1/projects/:projectId/ace/sessions",
    asyncRoute(async (request, response) => {
      response.json({ data: aceService.listSessions(parameter(request, "projectId")) });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions",
    asyncRoute(async (request, response) => {
      const input = sessionSchema.parse(request.body);
      const session = aceService.createSession({
        projectId: parameter(request, "projectId"),
        ...input,
      });
      response.status(201).json({ data: session });
    }),
  );

  router.get(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId",
    asyncRoute(async (request, response) => {
      const after = nonNegativeInteger(request.query.after, 0);
      response.json({
        data: aceService.getWorkspace(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          after,
        ),
      });
    }),
  );

  router.patch(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId",
    asyncRoute(async (request, response) => {
      const input = statusSchema.parse(request.body);
      response.json({
        data: aceService.updateSessionStatus(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.status,
          input.actor,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/participants",
    asyncRoute(async (request, response) => {
      const input = participantSchema.parse(request.body);
      response.json({
        data: aceService.joinSession(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.actor,
          input.role,
          input.presence,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/messages",
    asyncRoute(async (request, response) => {
      const input = messageSchema.parse(request.body);
      response.status(201).json({
        data: aceService.postChat(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.actor,
          input.body,
        ),
      });
    }),
  );

  router.put(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/plan",
    asyncRoute(async (request, response) => {
      const input = planSchema.parse(request.body);
      response.json({
        data: aceService.updatePlan(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.markdown,
          input.expectedVersion,
          input.actor,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/plan/approve",
    asyncRoute(async (request, response) => {
      const input = approvalSchema.parse(request.body);
      response.json({
        data: aceService.approvePlan(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.expectedVersion,
          input.actor,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/runs",
    asyncRoute(async (request, response) => {
      const input = runSchema.parse(request.body);
      response.status(202).json({
        data: aceService.queueRun({
          projectId: parameter(request, "projectId"),
          sessionId: parameter(request, "sessionId"),
          ...input,
        }),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/runs/:runId/cancel",
    asyncRoute(async (request, response) => {
      const input = actorOnlySchema.parse(request.body);
      response.json({
        data: aceService.cancelRun(
          parameter(request, "projectId"),
          parameter(request, "runId"),
          input.actor,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/sandbox/provision",
    asyncRoute(async (request, response) => {
      const input = actorOnlySchema.parse(request.body);
      response.status(201).json({
        data: await aceService.provisionSandbox(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.actor,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/sandbox/stop",
    asyncRoute(async (request, response) => {
      const input = actorOnlySchema.parse(request.body);
      response.json({
        data: await aceService.stopSandbox(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.actor,
        ),
      });
    }),
  );

  router.post(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/commands",
    asyncRoute(async (request, response) => {
      const input = commandSchema.parse(request.body);
      response.json({
        data: await aceService.executeCommand(
          parameter(request, "projectId"),
          parameter(request, "sessionId"),
          input.actor,
          input.command,
          input.cwd,
          input.timeoutMs,
        ),
      });
    }),
  );

  router.get(
    "/api/v1/projects/:projectId/ace/pulse",
    asyncRoute(async (request, response) => {
      const projectId = parameter(request, "projectId");
      const coordination = collaborationService.getProjectStateForOperator(projectId);
      response.json({
        data: {
          ...aceService.getPulse(projectId),
          coordination: {
            project: coordination.project,
            identities: coordination.identities,
            agents: coordination.agents,
            tasks: coordination.tasks,
            reservations: coordination.reservations,
            openConflicts: coordination.openConflicts,
            recentProgress: coordination.recentProgress,
          },
        },
      });
    }),
  );

  router.get(
    "/api/v1/projects/:projectId/ace/sessions/:sessionId/events",
    asyncRoute(async (request, response) => {
      const projectId = parameter(request, "projectId");
      const sessionId = parameter(request, "sessionId");
      const after = nonNegativeInteger(
        request.query.after ?? request.headers["last-event-id"],
        0,
      );
      aceService.listEvents(projectId, sessionId, after, 1);
      startEventStream(
        request,
        response,
        aceService,
        projectId,
        sessionId,
        after,
        auth,
        dependencies.eventStreams,
      );
    }),
  );

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof ZodError) {
      response.status(422).json({
        error: { code: "validation_error", message: "Request validation failed.", details: error.issues },
      });
      return;
    }
    if (error instanceof DomainError) {
      response.status(domainStatus(error)).json({
        error: { code: error.code, message: error.message, details: error.details },
      });
      return;
    }
    next(error);
  });

  return router;
}

function startEventStream(
  request: Request,
  response: Response,
  service: AceService,
  projectId: string,
  sessionId: string,
  initialSequence: number,
  auth: AceWebAuth,
  eventStreams?: Set<Response>,
): void {
  response.status(200);
  response.setHeader("Content-Type", "text/event-stream");
  response.setHeader("Cache-Control", "no-cache, no-transform");
  response.setHeader("Connection", "keep-alive");
  response.setHeader("X-Accel-Buffering", "no");
  response.flushHeaders();
  response.write("retry: 1500\n\n");
  eventStreams?.add(response);

  let cursor = initialSequence;
  let polling = false;
  const poll = (): void => {
    if (polling || response.writableEnded) {
      return;
    }
    if (!auth.isAuthorized(request)) {
      response.end();
      return;
    }
    if (response.writableNeedDrain) {
      return;
    }
    polling = true;
    try {
      const events = service.listEvents(projectId, sessionId, cursor, 250);
      for (const event of events) {
        const accepted = response.write(
          `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
        cursor = event.sequence;
        if (!accepted) {
          break;
        }
      }
    } catch {
      if (!response.writableEnded) {
        response.write(
          'event: stream.error\ndata: {"error":{"code":"stream_error","message":"Event replay stopped."}}\n\n',
        );
        response.end();
      }
    } finally {
      polling = false;
    }
  };
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const cleanup = (): void => {
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    pollTimer = null;
    heartbeatTimer = null;
    eventStreams?.delete(response);
    if (!response.writableEnded) {
      response.end();
    }
  };
  request.on("close", cleanup);
  response.on("close", cleanup);
  pollTimer = setInterval(poll, 750);
  heartbeatTimer = setInterval(() => {
    if (!auth.isAuthorized(request)) {
      response.end();
    } else if (!response.writableEnded && !response.writableNeedDrain) {
      response.write(`: keepalive ${Date.now()}\n\n`);
    }
  }, 15_000);
  poll();
}

function asyncRoute(
  handler: (request: Request, response: Response) => Promise<void>,
): (request: Request, response: Response, next: NextFunction) => void {
  return (request, response, next) => {
    void handler(request, response).catch(next);
  };
}

function parameter(request: Request, name: string): string {
  const value = request.params[name];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  const candidate = Array.isArray(value) ? value[0] : value;
  if (candidate === undefined || candidate === "") {
    return fallback;
  }
  const parsed = Number(candidate);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new DomainError("validation_error", "Event cursor must be a non-negative integer.");
  }
  return parsed;
}

function domainStatus(error: DomainError): number {
  switch (error.code) {
    case "authentication_failed":
      return 401;
    case "authorization_failed":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
    case "branch_in_use":
      return 409;
    case "invalid_state":
      return 409;
    case "turn_required":
      return 428;
    case "validation_error":
      return 422;
  }
}

export function humanActor(id: string, name: string): AceActor {
  return { id, name, kind: "human" };
}
