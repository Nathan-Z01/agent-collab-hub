import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { DomainError } from "../domain/errors.js";
import type {
  AceActor,
  AceAssignment,
  AceEvent,
  AceEventType,
  AceParticipant,
  AceParticipantRole,
  AcePlan,
  AcePlanApproval,
  AcePresenceStatus,
  AcePulse,
  AceRun,
  AceRunIntent,
  AceSession,
  AceSessionStatus,
  AceSandboxStatus,
} from "./types.js";

type SqlRow = Record<string, SQLInputValue>;

export interface CreateAceSessionInput {
  projectId: string;
  title: string;
  summary: string;
  branch: string;
  baseCommit: string | null;
  taskId: string | null;
  assignedAgentIdentityId: string | null;
  actor: AceActor;
  now: number;
}

export interface UpdateAceSandboxInput {
  projectId: string;
  sessionId: string;
  provider: string | null;
  sandboxId: string | null;
  status: AceSandboxStatus;
  previewUrl: string | null;
  terminalAvailable: boolean;
  eventType: AceEventType;
  actor: AceActor;
  eventPayload?: Record<string, unknown>;
  expectedStatuses?: AceSandboxStatus[];
  expectedOperationToken?: string;
  now: number;
}

export interface QueueAceRunInput {
  projectId: string;
  sessionId: string;
  prompt: string;
  intent: AceRunIntent;
  requestedBy: string;
  requestedByName: string;
  requestedAgentIdentityId: string | null;
  requestedClient: string | null;
  now: number;
}

export class AceRepository {
  private readonly database: DatabaseSync;

  constructor(databasePath: string) {
    if (databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.database = new DatabaseSync(databasePath);
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA busy_timeout = 5000");
    if (databasePath !== ":memory:") {
      this.database.exec("PRAGMA journal_mode = WAL");
    }
    this.migrate();
  }

  close(): void {
    this.database.close();
  }

  createSession(input: CreateAceSessionInput): AceSession {
    this.requireProject(input.projectId);
    if (input.taskId) {
      this.requireProjectRecord("tasks", input.taskId, input.projectId, "Task");
    }
    if (input.assignedAgentIdentityId) {
      this.requireProjectRecord(
        "agent_identities",
        input.assignedAgentIdentityId,
        input.projectId,
        "Agent identity",
      );
    }

    const existing = this.database
      .prepare("SELECT id FROM ace_sessions WHERE project_id = ? AND branch = ?")
      .get(input.projectId, input.branch) as SqlRow | undefined;
    if (existing) {
      throw new DomainError("conflict", `ACE branch '${input.branch}' already has a session.`, {
        sessionId: String(existing.id),
      });
    }

    const id = randomUUID();
    const taskId = input.taskId ?? randomUUID();
    try {
      this.transaction(() => {
        if (!input.taskId) {
          this.database
            .prepare(
              `INSERT INTO tasks (
                 id, project_id, title, description, status, claimed_by, base_commit,
                 required_capabilities_json, version, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'queued', NULL, ?, '[]', 1, ?, ?)`,
            )
            .run(
              taskId,
              input.projectId,
              input.title,
              input.summary || `ACE session on ${input.branch}`,
              input.baseCommit,
              input.now,
              input.now,
            );
          this.database
            .prepare(
              `INSERT INTO audit_events (project_id, agent_id, event_type, payload_json, created_at)
               VALUES (?, ?, 'task.created', ?, ?)`,
            )
            .run(
              input.projectId,
              input.actor.kind === "agent" ? input.actor.id : null,
              JSON.stringify({ taskId, source: "ace" }),
              input.now,
            );
        }
        this.database
          .prepare(
            `INSERT INTO ace_sessions (
               id, project_id, title, summary, branch, base_commit, task_id,
               assigned_agent_identity_id, status, sandbox_status, terminal_available,
               version, created_by, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planning', 'unconfigured', 0, 1, ?, ?, ?)`,
          )
          .run(
            id,
            input.projectId,
            input.title,
            input.summary,
            input.branch,
            input.baseCommit,
            taskId,
            input.assignedAgentIdentityId,
            input.actor.id,
            input.now,
            input.now,
          );

        this.insertParticipant(
          id,
          input.actor,
          input.actor.kind === "agent" ? "agent" : "owner",
          "online",
          input.now,
        );
        this.database
          .prepare(
            `INSERT INTO ace_plans (
               session_id, markdown, version, status, approved_version, updated_by, updated_at
             ) VALUES (?, '', 0, 'draft', NULL, ?, ?)`,
          )
          .run(id, input.actor.id, input.now);
        this.insertEvent(input.projectId, id, "session.created", input.actor, {
          title: input.title,
          branch: input.branch,
        }, input.now);
      });
    } catch (error) {
      if (isUniqueConstraint(error)) {
        throw new DomainError("conflict", `ACE branch '${input.branch}' already has a session.`);
      }
      throw error;
    }
    return this.getSession(input.projectId, id);
  }

  listSessions(projectId: string): AceSession[] {
    this.requireProject(projectId);
    const rows = this.database
      .prepare("SELECT * FROM ace_sessions WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId) as SqlRow[];
    return rows.map(mapSession);
  }

  getProjectRepositoryUrl(projectId: string): string | null {
    const row = this.database
      .prepare("SELECT repository_url FROM projects WHERE id = ?")
      .get(projectId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", "Project was not found.");
    }
    return nullableString(row.repository_url);
  }

  getSession(projectId: string, sessionId: string): AceSession {
    const row = this.database
      .prepare("SELECT * FROM ace_sessions WHERE id = ? AND project_id = ?")
      .get(sessionId, projectId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", "ACE session was not found.");
    }
    return mapSession(row);
  }

  updateSessionStatus(
    projectId: string,
    sessionId: string,
    status: AceSessionStatus,
    actor: AceActor,
    now: number,
  ): AceSession {
    this.getSession(projectId, sessionId);
    this.transaction(() => {
      if (status === "completed") {
        const current = this.database
          .prepare(
            `SELECT task_id, sandbox_id, sandbox_status
             FROM ace_sessions WHERE id = ? AND project_id = ?`,
          )
          .get(sessionId, projectId) as SqlRow;
        const pendingRun = this.database
          .prepare(
            `SELECT id FROM ace_runs
             WHERE session_id = ? AND status IN ('queued', 'running') LIMIT 1`,
          )
          .get(sessionId) as SqlRow | undefined;
        if (pendingRun) {
          throw new DomainError(
            "invalid_state",
            "Finish or cancel every queued and running prompt before completing this ACE session.",
            { runId: String(pendingRun.id) },
          );
        }
        const taskId = nullableString(current.task_id);
        if (taskId) {
          const task = this.database
            .prepare("SELECT status FROM tasks WHERE id = ? AND project_id = ?")
            .get(taskId, projectId) as SqlRow | undefined;
          if (!task || !["completed", "cancelled"].includes(String(task.status))) {
            throw new DomainError(
              "invalid_state",
              "Complete or cancel the linked coordination task before completing this ACE session.",
              { taskId },
            );
          }
        }
        const sandboxStatus = String(current.sandbox_status) as AceSandboxStatus;
        if (
          ["provisioning", "running"].includes(sandboxStatus) ||
          (sandboxStatus === "error" && nullableString(current.sandbox_id))
        ) {
          throw new DomainError(
            "invalid_state",
            "Stop or clean up the cloud sandbox before completing this ACE session.",
          );
        }
      }
      this.database
        .prepare(
          `UPDATE ace_sessions
           SET status = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND project_id = ?`,
        )
        .run(status, now, sessionId, projectId);
      this.insertEvent(projectId, sessionId, "session.status", actor, { status }, now);
    });
    return this.getSession(projectId, sessionId);
  }

  updateSandbox(input: UpdateAceSandboxInput): AceSession {
    this.getSession(input.projectId, input.sessionId);
    this.transaction(() => {
      const expectedStatuses = input.expectedStatuses ?? [];
      const statusClause = expectedStatuses.length > 0
        ? ` AND sandbox_status IN (${expectedStatuses.map(() => "?").join(", ")})`
        : "";
      const operationClause = input.expectedOperationToken
        ? " AND sandbox_operation_token = ?"
        : "";
      const updated = this.database
        .prepare(
          `UPDATE ace_sessions
           SET sandbox_provider = ?, sandbox_id = ?, sandbox_status = ?, preview_url = ?,
               terminal_available = ?, sandbox_operation_token = NULL,
               version = version + 1, updated_at = ?
           WHERE id = ? AND project_id = ?${statusClause}${operationClause}`,
        )
        .run(
          input.provider,
          input.sandboxId,
          input.status,
          input.previewUrl,
          input.terminalAvailable ? 1 : 0,
          input.now,
          input.sessionId,
          input.projectId,
          ...expectedStatuses,
          ...(input.expectedOperationToken ? [input.expectedOperationToken] : []),
        );
      if (Number(updated.changes) !== 1) {
        throw new DomainError("invalid_state", "The ACE sandbox changed state concurrently.", {
          current: this.getSession(input.projectId, input.sessionId),
          expectedStatuses,
        });
      }
      this.insertEvent(
        input.projectId,
        input.sessionId,
        input.eventType,
        input.actor,
        input.eventPayload ?? { status: input.status },
        input.now,
      );
    });
    return this.getSession(input.projectId, input.sessionId);
  }

  beginSandboxProvision(
    projectId: string,
    sessionId: string,
    provider: string,
    operationToken: string,
    actor: AceActor,
    now: number,
  ): { session: AceSession; idempotencyKey: string } {
    this.getSession(projectId, sessionId);
    let idempotencyKey = "";
    this.transaction(() => {
      const row = this.database
        .prepare(
          `SELECT sandbox_status, sandbox_id, sandbox_generation, sandbox_provision_key
           FROM ace_sessions WHERE id = ? AND project_id = ?`,
        )
        .get(sessionId, projectId) as SqlRow;
      const status = String(row.sandbox_status) as AceSandboxStatus;
      const sandboxId = nullableString(row.sandbox_id);
      if (!["unconfigured", "stopped", "error"].includes(status)) {
        throw new DomainError("invalid_state", "This ACE session already has an active sandbox.");
      }
      if (status === "error" && sandboxId) {
        throw new DomainError(
          "invalid_state",
          "Clean up the previous sandbox before provisioning a replacement.",
          { sandboxId },
        );
      }
      let generation = Number(row.sandbox_generation ?? 0);
      const existingKey = nullableString(row.sandbox_provision_key);
      if (status === "unconfigured" || status === "stopped" || !existingKey) {
        generation += 1;
        idempotencyKey = `${sessionId}:${generation}`;
      } else {
        idempotencyKey = existingKey;
      }
      const updated = this.database
        .prepare(
          `UPDATE ace_sessions
           SET sandbox_provider = ?, sandbox_id = NULL, sandbox_generation = ?,
               sandbox_provision_key = ?, sandbox_status = 'provisioning',
               sandbox_operation_token = ?,
               preview_url = NULL, terminal_available = 0,
               version = version + 1, updated_at = ?
           WHERE id = ? AND project_id = ? AND sandbox_status = ?`,
        )
        .run(
          provider,
          generation,
          idempotencyKey,
          operationToken,
          now,
          sessionId,
          projectId,
          status,
        );
      if (Number(updated.changes) !== 1) {
        throw new DomainError("invalid_state", "The ACE sandbox changed state concurrently.");
      }
      this.insertEvent(projectId, sessionId, "sandbox.provisioning", actor, {
        provider,
        idempotencyKey,
        generation,
      }, now);
    });
    return { session: this.getSession(projectId, sessionId), idempotencyKey };
  }

  upsertParticipant(
    projectId: string,
    sessionId: string,
    actor: AceActor,
    role: AceParticipantRole,
    presence: AcePresenceStatus,
    now: number,
  ): AceParticipant {
    this.getSession(projectId, sessionId);
    const existing = this.database
      .prepare("SELECT id, presence FROM ace_participants WHERE session_id = ? AND actor_id = ?")
      .get(sessionId, actor.id) as SqlRow | undefined;
    this.transaction(() => {
      this.insertParticipant(sessionId, actor, role, presence, now);
      if (!existing || String(existing.presence) !== presence) {
        this.database
          .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
          .run(now, sessionId);
        this.insertEvent(
          projectId,
          sessionId,
          existing ? "participant.presence" : "participant.joined",
          actor,
          { role, presence },
          now,
        );
      }
    });
    return this.getParticipant(sessionId, actor.id);
  }

  listParticipants(sessionId: string, now: number, onlineWindowMs: number): AceParticipant[] {
    const rows = this.database
      .prepare("SELECT * FROM ace_participants WHERE session_id = ? ORDER BY joined_at")
      .all(sessionId) as SqlRow[];
    return rows.map((row) => {
      const participant = mapParticipant(row);
      if (participant.presence !== "offline" && Number(row.last_seen_at) < now - onlineWindowMs) {
        return { ...participant, presence: "offline" };
      }
      return participant;
    });
  }

  getPlan(sessionId: string): AcePlan {
    const row = this.database
      .prepare("SELECT * FROM ace_plans WHERE session_id = ?")
      .get(sessionId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", "ACE plan was not found.");
    }
    return mapPlan(row);
  }

  updatePlan(
    projectId: string,
    sessionId: string,
    markdown: string,
    expectedVersion: number,
    actor: AceActor,
    now: number,
  ): AcePlan {
    this.getSession(projectId, sessionId);
    const current = this.getPlan(sessionId);
    if (current.version !== expectedVersion) {
      throw new DomainError("conflict", "The ACE plan changed while you were editing it.", {
        current,
      });
    }

    this.transaction(() => {
      const activeImplementation = this.database
        .prepare(
          `SELECT id FROM ace_runs
           WHERE session_id = ? AND status = 'running' AND intent = 'implement' LIMIT 1`,
        )
        .get(sessionId) as SqlRow | undefined;
      if (activeImplementation) {
        throw new DomainError(
          "invalid_state",
          "Cancel or finish the active implementation run before changing its approved plan.",
          { runId: String(activeImplementation.id) },
        );
      }
      const result = this.database
        .prepare(
          `UPDATE ace_plans
           SET markdown = ?, version = version + 1, status = 'draft',
               approved_version = NULL, updated_by = ?, updated_at = ?
           WHERE session_id = ? AND version = ?`,
        )
        .run(markdown, actor.id, now, sessionId, expectedVersion);
      if (Number(result.changes) !== 1) {
        throw new DomainError("conflict", "The ACE plan changed while you were editing it.", {
          current: this.getPlan(sessionId),
        });
      }
      this.database.prepare("DELETE FROM ace_plan_approvals WHERE session_id = ?").run(sessionId);
      const queuedRuns = this.database
        .prepare(
          `SELECT id FROM ace_runs
           WHERE session_id = ? AND status = 'queued' AND intent = 'implement'`,
        )
        .all(sessionId) as SqlRow[];
      this.database
        .prepare(
          `UPDATE ace_runs
           SET status = 'cancelled', error = ?, finished_at = ?
           WHERE session_id = ? AND status = 'queued' AND intent = 'implement'`,
        )
        .run("The shared plan changed before this prompt started.", now, sessionId);
      for (const run of queuedRuns) {
        this.insertEvent(projectId, sessionId, "run.cancelled", actor, {
          runId: String(run.id),
          reason: "The shared plan changed; queue a new implementation prompt after approval.",
        }, now);
      }
      this.database
        .prepare("UPDATE ace_sessions SET version = version + 1, updated_at = ? WHERE id = ?")
        .run(now, sessionId);
      this.insertEvent(projectId, sessionId, "plan.updated", actor, {
        version: expectedVersion + 1,
      }, now);
    });
    return this.getPlan(sessionId);
  }

  approvePlan(
    projectId: string,
    sessionId: string,
    expectedVersion: number,
    actor: AceActor,
    now: number,
  ): { plan: AcePlan; approval: AcePlanApproval } {
    this.getSession(projectId, sessionId);
    const current = this.getPlan(sessionId);
    if (current.version !== expectedVersion) {
      throw new DomainError("conflict", "Only the current ACE plan version can be approved.", {
        current,
      });
    }
    if (!current.markdown.trim()) {
      throw new DomainError("invalid_state", "Write the implementation plan before approving it.");
    }

    this.transaction(() => {
      const updated = this.database
        .prepare(
          `UPDATE ace_plans SET status = 'approved', approved_version = ?, updated_at = ?
           WHERE session_id = ? AND version = ?`,
        )
        .run(expectedVersion, now, sessionId, expectedVersion);
      if (Number(updated.changes) !== 1) {
        throw new DomainError("conflict", "Only the current ACE plan version can be approved.", {
          current: this.getPlan(sessionId),
        });
      }
      this.database
        .prepare(
          `INSERT INTO ace_plan_approvals (
             session_id, actor_id, display_name, plan_version, approved_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id, actor_id, plan_version) DO UPDATE SET
             display_name = excluded.display_name, approved_at = excluded.approved_at`,
        )
        .run(sessionId, actor.id, actor.name, expectedVersion, now);
      this.insertEvent(projectId, sessionId, "plan.approved", actor, {
        version: expectedVersion,
      }, now);
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(now, sessionId);
    });
    return {
      plan: this.getPlan(sessionId),
      approval: this.getApproval(sessionId, actor.id, expectedVersion),
    };
  }

  listApprovals(sessionId: string, planVersion: number): AcePlanApproval[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM ace_plan_approvals
         WHERE session_id = ? AND plan_version = ? ORDER BY approved_at`,
      )
      .all(sessionId, planVersion) as SqlRow[];
    return rows.map(mapApproval);
  }

  appendEvent(
    projectId: string,
    sessionId: string,
    type: AceEventType,
    actor: AceActor,
    payload: Record<string, unknown>,
    now: number,
  ): AceEvent {
    this.getSession(projectId, sessionId);
    return this.transaction(() => {
      const event = this.insertEvent(projectId, sessionId, type, actor, payload, now);
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(now, sessionId);
      return event;
    });
  }

  listEvents(
    projectId: string,
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): AceEvent[] {
    this.getSession(projectId, sessionId);
    const rows = this.database
      .prepare(
        `SELECT * FROM ace_events
         WHERE project_id = ? AND session_id = ? AND sequence > ?
         ORDER BY sequence LIMIT ?`,
      )
      .all(projectId, sessionId, afterSequence, limit) as SqlRow[];
    return rows.map(mapEvent);
  }

  listRecentEvents(projectId: string, sessionId: string, limit: number): AceEvent[] {
    this.getSession(projectId, sessionId);
    const rows = this.database
      .prepare(
        `SELECT * FROM ace_events
         WHERE project_id = ? AND session_id = ?
         ORDER BY sequence DESC LIMIT ?`,
      )
      .all(projectId, sessionId, limit) as SqlRow[];
    return rows.reverse().map(mapEvent);
  }

  queueRun(input: QueueAceRunInput): AceRun {
    const session = this.getSession(input.projectId, input.sessionId);
    if (
      session.assignedAgentIdentityId &&
      input.requestedAgentIdentityId &&
      input.requestedAgentIdentityId !== session.assignedAgentIdentityId
    ) {
      throw new DomainError(
        "conflict",
        "This ACE session is assigned to a different persistent agent identity.",
        { assignedAgentIdentityId: session.assignedAgentIdentityId },
      );
    }
    const targetIdentityId = session.assignedAgentIdentityId ?? input.requestedAgentIdentityId;
    const targetClient = targetIdentityId ? null : input.requestedClient;
    if (targetIdentityId) {
      this.requireProjectRecord(
        "agent_identities",
        targetIdentityId,
        input.projectId,
        "Agent identity",
      );
    }
    const id = randomUUID();
    const actor: AceActor = {
      id: input.requestedBy,
      name: input.requestedByName,
      kind: "human",
    };
    this.transaction(() => {
      const currentSession = this.database
        .prepare("SELECT task_id FROM ace_sessions WHERE id = ? AND project_id = ?")
        .get(input.sessionId, input.projectId) as SqlRow;
      const linkedTaskId = nullableString(currentSession.task_id);
      if (linkedTaskId) {
        const linkedTask = this.database
          .prepare("SELECT status FROM tasks WHERE id = ? AND project_id = ?")
          .get(linkedTaskId, input.projectId) as SqlRow | undefined;
        if (linkedTask && ["completed", "cancelled"].includes(String(linkedTask.status))) {
          const nextTaskId = randomUUID();
          this.database
            .prepare(
              `INSERT INTO tasks (
                 id, project_id, title, description, status, claimed_by, base_commit,
                 required_capabilities_json, version, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'queued', NULL, ?, '[]', 1, ?, ?)`,
            )
            .run(
              nextTaskId,
              input.projectId,
              session.title,
              `ACE follow-up: ${input.prompt.slice(0, 500)}`,
              session.baseCommit,
              input.now,
              input.now,
            );
          this.database
            .prepare(
              `UPDATE ace_sessions
               SET task_id = ?, status = 'planning', version = version + 1, updated_at = ?
               WHERE id = ? AND project_id = ? AND task_id = ?`,
            )
            .run(nextTaskId, input.now, input.sessionId, input.projectId, linkedTaskId);
          this.database
            .prepare(
              `INSERT INTO audit_events (project_id, agent_id, event_type, payload_json, created_at)
               VALUES (?, NULL, 'task.created', ?, ?)`,
            )
            .run(
              input.projectId,
              JSON.stringify({ taskId: nextTaskId, source: "ace-follow-up" }),
              input.now,
            );
          this.insertEvent(
            input.projectId,
            input.sessionId,
            "system.note",
            { id: "ace-task", name: "ACE task bridge", kind: "system" },
            {
              body: "A new coordination task was opened for this follow-up prompt.",
              previousTaskId: linkedTaskId,
              taskId: nextTaskId,
            },
            input.now,
          );
        }
      }
      let planVersion: number | null = null;
      if (input.intent === "implement") {
        const approved = this.database
          .prepare(
            `SELECT version FROM ace_plans
             WHERE session_id = ? AND status = 'approved' AND approved_version = version`,
          )
          .get(input.sessionId) as SqlRow | undefined;
        if (!approved) {
          throw new DomainError(
            "invalid_state",
            "Approve the current ACE plan before queueing implementation.",
          );
        }
        planVersion = Number(approved.version);
      }
      this.database
        .prepare(
          `INSERT INTO ace_runs (
             id, project_id, session_id, prompt, intent, requested_by, requested_by_name,
             requested_agent_identity_id, requested_client, plan_version, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        )
        .run(
          id,
          input.projectId,
          input.sessionId,
          input.prompt,
          input.intent,
          input.requestedBy,
          input.requestedByName,
          targetIdentityId,
          targetClient,
          planVersion,
          input.now,
        );
      this.insertEvent(input.projectId, input.sessionId, "run.queued", actor, {
        runId: id,
        prompt: input.prompt,
        intent: input.intent,
        planVersion,
        requestedAgentIdentityId: targetIdentityId,
        requestedClient: targetClient,
      }, input.now);
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(input.now, input.sessionId);
    });
    return this.getRun(input.projectId, id);
  }

  claimNextRun(
    projectId: string,
    sessionId: string,
    runnerAgentId: string,
    runnerIdentityId: string,
    client: string,
    runnerBranch: string,
    actor: AceActor,
    now: number,
    leaseExpiresAt: number,
  ): AceRun | null {
    const session = this.getSession(projectId, sessionId);
    if (session.branch !== runnerBranch) {
      throw new DomainError(
        "invalid_state",
        `This agent is on '${runnerBranch}', but the ACE workspace uses '${session.branch}'.`,
        { agentBranch: runnerBranch, sessionBranch: session.branch },
      );
    }
    let claimed: AceRun | null = null;
    this.transaction(() => {
      const caller = this.database
        .prepare(
          `SELECT identity_id, branch, status FROM agents
           WHERE id = ? AND project_id = ?`,
        )
        .get(runnerAgentId, projectId) as SqlRow | undefined;
      if (
        !caller ||
        String(caller.identity_id) !== runnerIdentityId ||
        String(caller.branch) !== runnerBranch ||
        String(caller.status) === "offline"
      ) {
        throw new DomainError(
          "authentication_failed",
          "This temporary agent session is no longer active for the ACE branch.",
        );
      }
      this.expireStaleRun(projectId, sessionId, now);
      this.database
        .prepare("DELETE FROM ace_sandbox_operation_leases WHERE session_id = ? AND expires_at <= ?")
        .run(sessionId, now);
      const sandboxOperation = this.database
        .prepare("SELECT operation FROM ace_sandbox_operation_leases WHERE session_id = ?")
        .get(sessionId) as SqlRow | undefined;
      if (sandboxOperation) {
        return;
      }
      const running = this.database
        .prepare("SELECT * FROM ace_runs WHERE session_id = ? AND status = 'running' LIMIT 1")
        .get(sessionId) as SqlRow | undefined;
      if (running) {
        if (nullableString(running.runner_identity_id) === runnerIdentityId) {
          const previousAgentId = nullableString(running.runner_agent_id);
          if (previousAgentId && previousAgentId !== runnerAgentId) {
            const previousAgent = this.database
              .prepare("SELECT status FROM agents WHERE id = ? AND project_id = ?")
              .get(previousAgentId, projectId) as SqlRow | undefined;
            if (previousAgent && String(previousAgent.status) !== "offline") {
              throw new DomainError(
                "conflict",
                "The previous conversation for this identity is still the active ACE runner.",
                { runId: String(running.id), runnerAgentId: previousAgentId },
              );
            }
          }
          const runId = String(running.id);
          this.database
            .prepare(
              `UPDATE ace_runs SET runner_agent_id = ?,
                   lease_expires_at = CASE
                     WHEN cancellation_requested_at IS NULL THEN ?
                     ELSE lease_expires_at
                   END
               WHERE id = ? AND status = 'running' AND runner_identity_id = ?`,
            )
            .run(runnerAgentId, leaseExpiresAt, runId, runnerIdentityId);
          if (previousAgentId !== runnerAgentId) {
            this.insertEvent(projectId, sessionId, "run.progress", actor, {
              runId,
              body: "Persistent agent identity resumed this ACE run in a new conversation.",
              metadata: { resumed: true },
            }, now);
          }
          claimed = this.getRun(projectId, runId);
        }
        return;
      }
      const row = this.database
        .prepare(
          `SELECT * FROM ace_runs
           WHERE project_id = ? AND session_id = ? AND status = 'queued'
             AND (requested_agent_identity_id IS NULL OR requested_agent_identity_id = ?)
             AND (requested_client IS NULL OR lower(requested_client) = lower(?))
           ORDER BY created_at, rowid LIMIT 1`,
        )
        .get(projectId, sessionId, runnerIdentityId, client) as SqlRow | undefined;
      if (!row) {
        return;
      }
      if (String(row.intent) === "implement") {
        const approved = this.database
          .prepare(
            `SELECT session_id FROM ace_plans
             WHERE session_id = ? AND status = 'approved' AND approved_version = version
               AND version = ?`,
          )
          .get(sessionId, nullableNumber(row.plan_version));
        if (!approved) {
          const runId = String(row.id);
          this.database
            .prepare(
              `UPDATE ace_runs SET status = 'cancelled', error = ?, finished_at = ?
               WHERE id = ? AND status = 'queued'`,
            )
            .run("The approved plan changed before this prompt started.", now, runId);
          this.insertEvent(projectId, sessionId, "run.cancelled", actor, {
            runId,
            reason: "The approved plan changed before this prompt started.",
          }, now);
          return;
        }
      }
      if (session.taskId) {
        const task = this.database
          .prepare("SELECT status, claimed_by FROM tasks WHERE id = ? AND project_id = ?")
          .get(session.taskId, projectId) as SqlRow | undefined;
        if (!task) {
          throw new DomainError("not_found", "The task linked to this ACE session was not found.");
        }
        const claimedBy = nullableString(task.claimed_by);
        const taskStatus = String(task.status);
        if (claimedBy && claimedBy !== runnerAgentId) {
          throw new DomainError(
            "conflict",
            "The task linked to this ACE session is owned by another agent.",
            { taskId: session.taskId, claimedBy },
          );
        }
        if (["completed", "cancelled"].includes(taskStatus)) {
          throw new DomainError(
            "invalid_state",
            `The linked task is ${taskStatus} and cannot accept another ACE run.`,
            { taskId: session.taskId },
          );
        }
        if (!claimedBy) {
          const taskClaim = this.database
            .prepare(
              `UPDATE tasks
               SET claimed_by = ?, status = 'claimed', version = version + 1, updated_at = ?
               WHERE id = ? AND project_id = ? AND status = 'queued' AND claimed_by IS NULL`,
            )
            .run(runnerAgentId, now, session.taskId, projectId);
          if (Number(taskClaim.changes) !== 1) {
            throw new DomainError("conflict", "The linked ACE task was claimed concurrently.");
          }
          this.database
            .prepare(
              `INSERT INTO audit_events (project_id, agent_id, event_type, payload_json, created_at)
               VALUES (?, ?, 'task.claimed', ?, ?)`,
            )
            .run(projectId, runnerAgentId, JSON.stringify({ taskId: session.taskId }), now);
        }
      }
      const runId = String(row.id);
      const updated = this.database
        .prepare(
          `UPDATE ace_runs
           SET status = 'running', runner_agent_id = ?, runner_identity_id = ?,
               started_at = ?, lease_expires_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(runnerAgentId, runnerIdentityId, now, leaseExpiresAt, runId);
      if (Number(updated.changes) !== 1) {
        return;
      }
      this.database
        .prepare(
          `UPDATE ace_sessions SET status = 'active', version = version + 1, updated_at = ?
           WHERE id = ? AND status IN ('planning', 'paused', 'review')`,
        )
        .run(now, sessionId);
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(now, sessionId);
      this.insertEvent(projectId, sessionId, "run.started", actor, { runId }, now);
      claimed = this.getRun(projectId, runId);
    });
    return claimed;
  }

  reportRunProgress(
    projectId: string,
    runId: string,
    runnerAgentId: string,
    runnerIdentityId: string,
    actor: AceActor,
    payload: Record<string, unknown>,
    now: number,
    leaseExpiresAt: number,
  ): AceEvent {
    return this.transaction(() => {
      const row = this.database
        .prepare(
          `SELECT r.session_id FROM ace_runs r
           JOIN agents a ON a.id = r.runner_agent_id AND a.project_id = r.project_id
           WHERE r.id = ? AND r.project_id = ? AND r.status = 'running'
             AND r.runner_agent_id = ? AND r.runner_identity_id = ?
             AND a.status != 'offline' AND r.lease_expires_at > ?
             AND r.cancellation_requested_at IS NULL`,
        )
        .get(runId, projectId, runnerAgentId, runnerIdentityId, now) as SqlRow | undefined;
      if (!row) {
        throw new DomainError(
          "invalid_state",
          "Only the active ACE runner can report progress; its lease may have expired or cancellation may be waiting.",
        );
      }
      this.database
        .prepare("UPDATE ace_runs SET runner_agent_id = ?, lease_expires_at = ? WHERE id = ?")
        .run(runnerAgentId, leaseExpiresAt, runId);
      const sessionId = String(row.session_id);
      const event = this.insertEvent(projectId, sessionId, "run.progress", actor, payload, now);
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(now, sessionId);
      return event;
    });
  }

  listRunningRunsForAgent(
    projectId: string,
    runnerAgentId: string,
    runnerIdentityId: string,
  ): AceRun[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM ace_runs
         WHERE project_id = ? AND status = 'running'
           AND (runner_agent_id = ? OR runner_identity_id = ?)
         ORDER BY started_at`,
      )
      .all(projectId, runnerAgentId, runnerIdentityId) as SqlRow[];
    return rows.map(mapRun);
  }

  acquireSandboxOperation(
    projectId: string,
    sessionId: string,
    operationId: string,
    operation: string,
    actor: AceActor,
    now: number,
    expiresAt: number,
  ): void {
    this.getSession(projectId, sessionId);
    this.transaction(() => {
      this.expireStaleRun(projectId, sessionId, now);
      this.database
        .prepare("DELETE FROM ace_sandbox_operation_leases WHERE session_id = ? AND expires_at <= ?")
        .run(sessionId, now);
      const running = this.database
        .prepare("SELECT id FROM ace_runs WHERE session_id = ? AND status = 'running' LIMIT 1")
        .get(sessionId) as SqlRow | undefined;
      if (running) {
        throw new DomainError(
          "conflict",
          "An agent is currently writing in this ACE workspace. Wait or cancel that run first.",
          { runId: String(running.id) },
        );
      }
      try {
        this.database
          .prepare(
            `INSERT INTO ace_sandbox_operation_leases (
               session_id, project_id, operation_id, operation, actor_id, expires_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(sessionId, projectId, operationId, operation, actor.id, expiresAt, now);
      } catch (error) {
        if (!isUniqueConstraint(error)) {
          throw error;
        }
        const current = this.database
          .prepare(
            "SELECT operation, actor_id, expires_at FROM ace_sandbox_operation_leases WHERE session_id = ?",
          )
          .get(sessionId) as SqlRow | undefined;
        throw new DomainError(
          "conflict",
          "Another terminal or sandbox operation is already active in this ACE workspace.",
          { current },
        );
      }
    });
  }

  releaseSandboxOperation(sessionId: string, operationId: string): void {
    this.database
      .prepare(
        "DELETE FROM ace_sandbox_operation_leases WHERE session_id = ? AND operation_id = ?",
      )
      .run(sessionId, operationId);
  }

  recoverExpiredSandboxProvision(
    projectId: string,
    sessionId: string,
    actor: AceActor,
    now: number,
  ): string | null {
    this.getSession(projectId, sessionId);
    return this.transaction(() => {
      const lease = this.database
        .prepare(
          `SELECT operation_id, expires_at FROM ace_sandbox_operation_leases
           WHERE session_id = ? AND operation = 'provision'`,
        )
        .get(sessionId) as SqlRow | undefined;
      if (lease && Number(lease.expires_at) > now) {
        return null;
      }
      const operationId = lease ? String(lease.operation_id) : null;
      if (lease) {
        this.database
          .prepare("DELETE FROM ace_sandbox_operation_leases WHERE session_id = ?")
          .run(sessionId);
      }
      const session = this.database
        .prepare("SELECT sandbox_status FROM ace_sessions WHERE id = ? AND project_id = ?")
        .get(sessionId, projectId) as SqlRow;
      if (String(session.sandbox_status) !== "provisioning") {
        return null;
      }
      const error = "A previous sandbox provisioning attempt stopped before reporting its result.";
      this.database
        .prepare(
          `UPDATE ace_sessions
           SET sandbox_status = 'error', preview_url = NULL, terminal_available = 0,
               sandbox_operation_token = NULL, version = version + 1, updated_at = ?
           WHERE id = ? AND project_id = ? AND sandbox_status = 'provisioning'`,
        )
        .run(now, sessionId, projectId);
      this.insertEvent(projectId, sessionId, "sandbox.error", actor, {
        error,
        recoverable: true,
        ...(operationId ? { operationId } : {}),
      }, now);
      return operationId;
    });
  }

  finishRun(
    projectId: string,
    runId: string,
    runnerAgentId: string,
    runnerIdentityId: string,
    outcome: "completed" | "failed",
    error: string | null,
    actor: AceActor,
    now: number,
  ): AceRun {
    const current = this.getRun(projectId, runId);
    if (
      current.status !== "running" ||
      current.runnerIdentityId !== runnerIdentityId ||
      current.runnerAgentId !== runnerAgentId
    ) {
      throw new DomainError("invalid_state", "Only the agent running this ACE prompt can finish it.");
    }
    this.transaction(() => {
      const updated = this.database
        .prepare(
          `UPDATE ace_runs SET status = ?, runner_agent_id = ?, error = ?, finished_at = ?,
               lease_expires_at = NULL, cancellation_requested_at = NULL
           WHERE id = ? AND status = 'running' AND runner_agent_id = ? AND runner_identity_id = ?
             AND EXISTS (
               SELECT 1 FROM agents a
               WHERE a.id = ? AND a.project_id = ? AND a.status != 'offline'
             )`,
        )
        .run(
          outcome,
          runnerAgentId,
          error,
          now,
          runId,
          runnerAgentId,
          runnerIdentityId,
          runnerAgentId,
          projectId,
        );
      if (Number(updated.changes) !== 1) {
        throw new DomainError("invalid_state", "The ACE run was already finished.");
      }
      this.insertEvent(
        projectId,
        current.sessionId,
        outcome === "completed" ? "run.completed" : "run.failed",
        actor,
        { runId, ...(error ? { error } : {}) },
        now,
      );
      if (outcome === "completed") {
        this.database
          .prepare(
            `UPDATE ace_sessions SET status = 'review', version = version + 1, updated_at = ?
             WHERE id = ? AND status = 'active'`,
          )
          .run(now, current.sessionId);
      }
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(now, current.sessionId);
    });
    return this.getRun(projectId, runId);
  }

  cancelRun(projectId: string, runId: string, actor: AceActor, now: number): AceRun {
    const current = this.getRun(projectId, runId);
    if (current.status !== "queued" && current.status !== "running") {
      throw new DomainError("invalid_state", "Only a queued or running ACE prompt can be cancelled.");
    }
    if (current.status === "running" && current.cancellationRequestedAt) {
      return current;
    }
    this.transaction(() => {
      const updated = current.status === "queued"
        ? this.database
            .prepare(
              `UPDATE ace_runs SET status = 'cancelled', finished_at = ?, lease_expires_at = NULL
               WHERE id = ? AND status = 'queued'`,
            )
            .run(now, runId)
        : this.database
            .prepare(
              `UPDATE ace_runs SET cancellation_requested_at = ?
               WHERE id = ? AND status = 'running' AND cancellation_requested_at IS NULL`,
            )
            .run(now, runId);
      if (Number(updated.changes) !== 1) {
        throw new DomainError("invalid_state", "The ACE run can no longer be cancelled.");
      }
      this.insertEvent(
        projectId,
        current.sessionId,
        current.status === "queued" ? "run.cancelled" : "run.cancellation_requested",
        actor,
        {
          runId,
          ...(current.status === "running"
            ? { reason: "The runner must stop and acknowledge before another writer can start." }
            : {}),
        },
        now,
      );
      this.database
        .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
        .run(now, current.sessionId);
    });
    return this.getRun(projectId, runId);
  }

  getRun(projectId: string, runId: string): AceRun {
    const row = this.database
      .prepare("SELECT * FROM ace_runs WHERE id = ? AND project_id = ?")
      .get(runId, projectId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", "ACE agent run was not found.");
    }
    return mapRun(row);
  }

  listRuns(projectId: string, sessionId: string, limit: number): AceRun[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM ace_runs WHERE project_id = ? AND session_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, sessionId, limit) as SqlRow[];
    return rows.map(mapRun);
  }

  listClaimableRuns(
    projectId: string,
    identityId: string,
    client: string,
    branch: string,
    limit: number,
  ): AceAssignment[] {
    this.requireProjectRecord("agent_identities", identityId, projectId, "Agent identity");
    const activeRows = this.database
      .prepare(
        `SELECT r.* FROM ace_runs r
         JOIN ace_sessions s ON s.id = r.session_id
         WHERE r.project_id = ? AND r.status = 'running' AND s.branch = ?
           AND r.runner_identity_id = ?
         ORDER BY r.started_at LIMIT ?`,
      )
      .all(projectId, branch, identityId, limit) as SqlRow[];
    const remaining = Math.max(0, limit - activeRows.length);
    const queuedRows = remaining === 0 ? [] : this.database
      .prepare(
        `SELECT r.* FROM ace_runs r
         JOIN ace_sessions s ON s.id = r.session_id
         LEFT JOIN ace_plans p ON p.session_id = r.session_id
         WHERE r.project_id = ? AND r.status = 'queued' AND s.branch = ?
           AND (r.requested_agent_identity_id IS NULL OR r.requested_agent_identity_id = ?)
           AND (r.requested_client IS NULL OR lower(r.requested_client) = lower(?))
           AND (
             r.intent != 'implement' OR
             (p.status = 'approved' AND p.approved_version = p.version AND r.plan_version = p.version)
           )
         ORDER BY r.created_at, r.rowid LIMIT ?`,
      )
      .all(projectId, branch, identityId, client, remaining) as SqlRow[];
    return [...activeRows, ...queuedRows].map((row) => {
      const run = mapRun(row);
      return { run, session: this.getSession(projectId, run.sessionId) };
    });
  }

  getPulse(projectId: string, now: number, onlineWindowMs: number): AcePulse {
    this.requireProject(projectId);
    const staleSessionRows = this.database
      .prepare(
        `SELECT DISTINCT session_id AS id FROM ace_runs
         WHERE project_id = ? AND status = 'running'
           AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
      )
      .all(projectId, now) as SqlRow[];
    if (staleSessionRows.length > 0) {
      this.transaction(() => {
        for (const row of staleSessionRows) {
          this.expireStaleRun(projectId, String(row.id), now);
        }
      });
    }
    const sessions = this.listSessions(projectId);
    const presence = this.database
      .prepare(
        `SELECT COUNT(DISTINCT p.actor_id) AS count
         FROM ace_participants p
         JOIN ace_sessions s ON s.id = p.session_id
         WHERE s.project_id = ? AND p.presence != 'offline' AND p.last_seen_at >= ?`,
      )
      .get(projectId, now - onlineWindowMs) as SqlRow;
    const runCounts = this.database
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running
         FROM ace_runs WHERE project_id = ?`,
      )
      .get(projectId) as SqlRow;
    const recentRows = this.database
      .prepare(
        `SELECT sequence, id, project_id, session_id, type, actor_id, actor_name,
                actor_kind, '{}' AS payload_json, created_at
         FROM ace_events WHERE project_id = ?
         ORDER BY sequence DESC LIMIT 30`,
      )
      .all(projectId) as SqlRow[];
    return {
      sessions,
      activeSessionCount: sessions.filter((session) =>
        ["planning", "active", "review"].includes(session.status),
      ).length,
      onlineParticipantCount: Number(presence.count ?? 0),
      queuedRunCount: Number(runCounts.queued ?? 0),
      runningRunCount: Number(runCounts.running ?? 0),
      blockedSessionCount: sessions.filter((session) => session.sandboxStatus === "error").length,
      recentEvents: recentRows.reverse().map(mapEvent),
    };
  }

  private getParticipant(sessionId: string, actorId: string): AceParticipant {
    const row = this.database
      .prepare("SELECT * FROM ace_participants WHERE session_id = ? AND actor_id = ?")
      .get(sessionId, actorId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", "ACE participant was not found.");
    }
    return mapParticipant(row);
  }

  private getApproval(sessionId: string, actorId: string, version: number): AcePlanApproval {
    const row = this.database
      .prepare(
        `SELECT * FROM ace_plan_approvals
         WHERE session_id = ? AND actor_id = ? AND plan_version = ?`,
      )
      .get(sessionId, actorId, version) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", "ACE plan approval was not found.");
    }
    return mapApproval(row);
  }

  private insertParticipant(
    sessionId: string,
    actor: AceActor,
    role: AceParticipantRole,
    presence: AcePresenceStatus,
    now: number,
  ): void {
    this.database
      .prepare(
        `INSERT INTO ace_participants (
           id, session_id, actor_id, display_name, kind, role, client,
           presence, last_seen_at, joined_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, actor_id) DO UPDATE SET
           display_name = excluded.display_name,
           kind = excluded.kind,
           role = CASE
             WHEN ace_participants.role = 'owner' THEN ace_participants.role
             ELSE excluded.role
           END,
           client = excluded.client,
           presence = excluded.presence,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        randomUUID(),
        sessionId,
        actor.id,
        actor.name,
        actor.kind,
        role,
        actor.client ?? null,
        presence,
        now,
        now,
      );
  }

  private insertEvent(
    projectId: string,
    sessionId: string,
    type: AceEventType,
    actor: AceActor,
    payload: Record<string, unknown>,
    now: number,
  ): AceEvent {
    const id = randomUUID();
    const result = this.database
      .prepare(
        `INSERT INTO ace_events (
           id, project_id, session_id, type, actor_id, actor_name, actor_kind,
           payload_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        sessionId,
        type,
        actor.id,
        actor.name,
        actor.kind,
        JSON.stringify(payload),
        now,
      );
    const row = this.database
      .prepare("SELECT * FROM ace_events WHERE sequence = ?")
      .get(Number(result.lastInsertRowid)) as SqlRow;
    return mapEvent(row);
  }

  private requireProject(projectId: string): void {
    const row = this.database.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
    if (!row) {
      throw new DomainError("not_found", "Project was not found.");
    }
  }

  private requireProjectRecord(
    table: "tasks" | "agent_identities",
    id: string,
    projectId: string,
    label: string,
  ): void {
    const row = this.database
      .prepare(`SELECT id FROM ${table} WHERE id = ? AND project_id = ?`)
      .get(id, projectId);
    if (!row) {
      throw new DomainError("not_found", `${label} was not found in this project.`);
    }
  }

  private expireStaleRun(projectId: string, sessionId: string, now: number): void {
    const stale = this.database
      .prepare(
        `SELECT id FROM ace_runs
         WHERE project_id = ? AND session_id = ? AND status = 'running'
           AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
         LIMIT 1`,
      )
      .get(projectId, sessionId, now) as SqlRow | undefined;
    if (!stale) {
      return;
    }
    const runId = String(stale.id);
    const error = "The agent stopped renewing its ACE writer lease.";
    this.database
      .prepare(
        `UPDATE ace_runs
         SET status = 'failed', error = ?, finished_at = ?, lease_expires_at = NULL
         WHERE id = ? AND status = 'running'`,
      )
      .run(error, now, runId);
    this.insertEvent(
      projectId,
      sessionId,
      "run.failed",
      { id: "ace-lease", name: "ACE lease monitor", kind: "system" },
      { runId, error },
      now,
    );
    this.database
      .prepare("UPDATE ace_sessions SET updated_at = ? WHERE id = ?")
      .run(now, sessionId);
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private migrate(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS ace_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_commit TEXT,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        assigned_agent_identity_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
        status TEXT NOT NULL,
        sandbox_provider TEXT,
        sandbox_id TEXT,
        sandbox_generation INTEGER NOT NULL DEFAULT 0,
        sandbox_provision_key TEXT,
        sandbox_operation_token TEXT,
        sandbox_status TEXT NOT NULL,
        preview_url TEXT,
        terminal_available INTEGER NOT NULL,
        version INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(project_id, branch)
      );
      CREATE INDEX IF NOT EXISTS ace_sessions_project_updated_idx
        ON ace_sessions(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS ace_participants (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES ace_sessions(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL,
        client TEXT,
        presence TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        joined_at INTEGER NOT NULL,
        UNIQUE(session_id, actor_id)
      );
      CREATE INDEX IF NOT EXISTS ace_participants_presence_idx
        ON ace_participants(session_id, presence, last_seen_at);

      CREATE TABLE IF NOT EXISTS ace_plans (
        session_id TEXT PRIMARY KEY REFERENCES ace_sessions(id) ON DELETE CASCADE,
        markdown TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        approved_version INTEGER,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ace_plan_approvals (
        session_id TEXT NOT NULL REFERENCES ace_sessions(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        plan_version INTEGER NOT NULL,
        approved_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, actor_id, plan_version)
      );

      CREATE TABLE IF NOT EXISTS ace_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES ace_sessions(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ace_events_session_sequence_idx
        ON ace_events(session_id, sequence);
      CREATE INDEX IF NOT EXISTS ace_events_project_sequence_idx
        ON ace_events(project_id, sequence DESC);

      CREATE TABLE IF NOT EXISTS ace_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES ace_sessions(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        intent TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_by_name TEXT NOT NULL,
        requested_agent_identity_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
        requested_client TEXT,
        plan_version INTEGER,
        status TEXT NOT NULL,
        runner_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        runner_identity_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
        lease_expires_at INTEGER,
        cancellation_requested_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS ace_runs_session_queue_idx
        ON ace_runs(session_id, status, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS ace_runs_one_running_per_session_idx
        ON ace_runs(session_id) WHERE status = 'running';

      CREATE TABLE IF NOT EXISTS ace_sandbox_operation_leases (
        session_id TEXT PRIMARY KEY REFERENCES ace_sessions(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE,
        operation TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ace_sandbox_operation_lease_expiry_idx
        ON ace_sandbox_operation_leases(expires_at);
    `);
    this.ensureRunColumn("plan_version", "INTEGER");
    this.ensureRunColumn("lease_expires_at", "INTEGER");
    this.ensureRunColumn("runner_identity_id", "TEXT REFERENCES agent_identities(id) ON DELETE SET NULL");
    this.ensureRunColumn("cancellation_requested_at", "INTEGER");
    this.ensureSessionColumn("sandbox_generation", "INTEGER NOT NULL DEFAULT 0");
    this.ensureSessionColumn("sandbox_provision_key", "TEXT");
    this.ensureSessionColumn("sandbox_operation_token", "TEXT");
    this.database.exec(`
      UPDATE ace_runs
      SET runner_identity_id = (
        SELECT identity_id FROM agents WHERE agents.id = ace_runs.runner_agent_id
      )
      WHERE runner_identity_id IS NULL AND runner_agent_id IS NOT NULL
    `);
  }

  private ensureRunColumn(
    name: "plan_version" | "lease_expires_at" | "runner_identity_id" | "cancellation_requested_at",
    definition: string,
  ): void {
    const columns = this.database.prepare("PRAGMA table_info(ace_runs)").all() as SqlRow[];
    if (!columns.some((column) => String(column.name) === name)) {
      this.database.exec(`ALTER TABLE ace_runs ADD COLUMN ${name} ${definition}`);
    }
  }

  private ensureSessionColumn(
    name: "sandbox_generation" | "sandbox_provision_key" | "sandbox_operation_token",
    definition: string,
  ): void {
    const columns = this.database.prepare("PRAGMA table_info(ace_sessions)").all() as SqlRow[];
    if (!columns.some((column) => String(column.name) === name)) {
      this.database.exec(`ALTER TABLE ace_sessions ADD COLUMN ${name} ${definition}`);
    }
  }
}

function mapSession(row: SqlRow): AceSession {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    summary: String(row.summary),
    branch: String(row.branch),
    baseCommit: nullableString(row.base_commit),
    taskId: nullableString(row.task_id),
    assignedAgentIdentityId: nullableString(row.assigned_agent_identity_id),
    status: String(row.status) as AceSessionStatus,
    sandboxProvider: nullableString(row.sandbox_provider),
    sandboxId: nullableString(row.sandbox_id),
    sandboxStatus: String(row.sandbox_status) as AceSandboxStatus,
    previewUrl: nullableString(row.preview_url),
    terminalAvailable: Number(row.terminal_available) === 1,
    version: Number(row.version),
    createdBy: String(row.created_by),
    createdAt: toIso(Number(row.created_at)),
    updatedAt: toIso(Number(row.updated_at)),
  };
}

function mapParticipant(row: SqlRow): AceParticipant {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    actorId: String(row.actor_id),
    displayName: String(row.display_name),
    kind: String(row.kind) as AceParticipant["kind"],
    role: String(row.role) as AceParticipantRole,
    client: nullableString(row.client),
    presence: String(row.presence) as AcePresenceStatus,
    lastSeenAt: toIso(Number(row.last_seen_at)),
    joinedAt: toIso(Number(row.joined_at)),
  };
}

function mapPlan(row: SqlRow): AcePlan {
  return {
    sessionId: String(row.session_id),
    markdown: String(row.markdown),
    version: Number(row.version),
    status: String(row.status) as AcePlan["status"],
    approvedVersion: nullableNumber(row.approved_version),
    updatedBy: String(row.updated_by),
    updatedAt: toIso(Number(row.updated_at)),
  };
}

function mapApproval(row: SqlRow): AcePlanApproval {
  return {
    sessionId: String(row.session_id),
    actorId: String(row.actor_id),
    displayName: String(row.display_name),
    planVersion: Number(row.plan_version),
    approvedAt: toIso(Number(row.approved_at)),
  };
}

function mapEvent(row: SqlRow): AceEvent {
  return {
    sequence: Number(row.sequence),
    id: String(row.id),
    projectId: String(row.project_id),
    sessionId: String(row.session_id),
    type: String(row.type) as AceEventType,
    actorId: String(row.actor_id),
    actorName: String(row.actor_name),
    actorKind: String(row.actor_kind) as AceEvent["actorKind"],
    payload: parseObject(row.payload_json),
    createdAt: toIso(Number(row.created_at)),
  };
}

function mapRun(row: SqlRow): AceRun {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    sessionId: String(row.session_id),
    prompt: String(row.prompt),
    intent: String(row.intent) as AceRunIntent,
    requestedBy: String(row.requested_by),
    requestedByName: String(row.requested_by_name),
    requestedAgentIdentityId: nullableString(row.requested_agent_identity_id),
    requestedClient: nullableString(row.requested_client),
    planVersion: nullableNumber(row.plan_version),
    status: String(row.status) as AceRun["status"],
    runnerAgentId: nullableString(row.runner_agent_id),
    runnerIdentityId: nullableString(row.runner_identity_id),
    leaseExpiresAt: nullableIso(row.lease_expires_at),
    cancellationRequestedAt: nullableIso(row.cancellation_requested_at),
    error: nullableString(row.error),
    createdAt: toIso(Number(row.created_at)),
    startedAt: nullableIso(row.started_at),
    finishedAt: nullableIso(row.finished_at),
  };
}

function parseObject(value: SQLInputValue | undefined): Record<string, unknown> {
  if (typeof value !== "string") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function nullableString(value: SQLInputValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: SQLInputValue | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/.test(error.message);
}

function nullableIso(value: SQLInputValue | undefined): string | null {
  const number = nullableNumber(value);
  return number === null ? null : toIso(number);
}

function toIso(value: number): string {
  return new Date(value).toISOString();
}
