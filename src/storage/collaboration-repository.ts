import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { DomainError } from "../domain/errors.js";
import { resourcesOverlap } from "../domain/resources.js";
import type {
  Agent,
  AgentIdentity,
  AgentStatus,
  ConflictRecord,
  CoordinationTurn,
  Message,
  MessageKind,
  Plan,
  ProgressStatus,
  ProgressUpdate,
  Project,
  ProjectState,
  Reservation,
  ReservationConflict,
  Task,
  TaskStatus,
} from "../domain/types.js";

type SqlRow = Record<string, SQLInputValue>;

export interface RegisterAgentInput {
  projectId: string;
  name: string;
  owner: string;
  client: string;
  model: string | null;
  branch: string;
  baseCommit: string | null;
  capabilities: string[];
  agentKeyHash: string;
  identityKeyHash: string;
  now: number;
  staleBefore: number;
}

export interface ResumeAgentInput {
  projectId: string;
  identityId: string;
  client: string;
  model: string | null;
  branch: string;
  baseCommit: string | null;
  agentKeyHash: string;
  now: number;
  staleBefore: number;
}

export interface BeginTurnRepositoryResult {
  turn: CoordinationTurn;
  inbox: Message[];
}

export interface FinishTurnRepositoryResult {
  turn: CoordinationTurn;
  readyToRespond: boolean;
  pendingMessages: Message[];
  reason: string | null;
}

export interface CreateTaskInput {
  projectId: string;
  title: string;
  description: string;
  baseCommit: string | null;
  requiredCapabilities: string[];
  now: number;
}

export interface SavePlanInput {
  projectId: string;
  taskId: string;
  agentId: string;
  summary: string;
  resources: string[];
  contracts: string[];
  now: number;
}

export interface ReserveResourcesInput {
  projectId: string;
  agentId: string;
  taskId: string | null;
  resources: string[];
  exclusive: boolean;
  expiresAt: number;
  now: number;
}

export interface ReserveResourcesResult {
  reservations: Reservation[];
  conflicts: ReservationConflict[];
}

export interface SendMessageInput {
  projectId: string;
  fromAgent: string;
  recipients: string[];
  threadId: string;
  kind: MessageKind;
  body: string;
  metadata: Record<string, unknown>;
  acknowledgementRequired: boolean;
  now: number;
}

export interface SaveProgressInput {
  projectId: string;
  taskId: string;
  agentId: string;
  status: ProgressStatus;
  summary: string;
  commitSha: string | null;
  changedResources: string[];
  tests: string[];
  blocker: string | null;
  now: number;
}

export interface CreateConflictInput {
  projectId: string;
  detectedBy: string;
  agentA: string;
  agentB: string;
  taskA: string | null;
  taskB: string | null;
  resources: string[];
  reason: string;
  now: number;
}

export class CollaborationRepository {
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

  createProject(name: string, repositoryUrl: string | null, now: number): Project {
    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO projects (id, name, repository_url, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(id, name, repositoryUrl, now);

    return this.getProject(id);
  }

  getProject(projectId: string): Project {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
      | SqlRow
      | undefined;
    if (!row) {
      throw new DomainError("not_found", `Project '${projectId}' was not found.`);
    }
    return mapProject(row);
  }

  registerAgent(input: RegisterAgentInput): Agent {
    return this.transaction(() => {
      this.database
        .prepare(
          `UPDATE agents
           SET status = 'offline'
           WHERE project_id = ? AND status != 'offline' AND last_seen_at < ?`,
        )
        .run(input.projectId, input.staleBefore);

      const branchOwner = this.database
        .prepare(
          `SELECT id, name, owner FROM agents
           WHERE project_id = ? AND branch = ? AND status != 'offline'
           LIMIT 1`,
        )
        .get(input.projectId, input.branch) as SqlRow | undefined;

      if (branchOwner) {
        throw new DomainError(
          "branch_in_use",
          `Branch '${input.branch}' is already registered to ${String(branchOwner.name)} (${String(branchOwner.owner)}).`,
          { agentId: String(branchOwner.id), branch: input.branch },
        );
      }

      const identityId = randomUUID();
      this.database
        .prepare(
          `INSERT INTO agent_identities (
             id, project_id, name, owner, capabilities_json, identity_key_hash,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          identityId,
          input.projectId,
          input.name,
          input.owner,
          JSON.stringify(input.capabilities),
          input.identityKeyHash,
          input.now,
          input.now,
        );

      const id = randomUUID();
      this.database
        .prepare(
          `INSERT INTO agents (
             id, identity_id, project_id, name, owner, client, model, branch, base_commit,
             capabilities_json, status, agent_key_hash, last_seen_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          id,
          identityId,
          input.projectId,
          input.name,
          input.owner,
          input.client,
          input.model,
          input.branch,
          input.baseCommit,
          JSON.stringify(input.capabilities),
          input.agentKeyHash,
          input.now,
          input.now,
        );

      this.insertAudit(
        input.projectId,
        id,
        "agent.registered",
        { branch: input.branch, identityId },
        input.now,
      );
      return this.getAgent(input.projectId, id);
    });
  }

  resumeAgent(input: ResumeAgentInput): Agent {
    return this.transaction(() => {
      this.database
        .prepare(
          `UPDATE agents
           SET status = 'offline'
           WHERE project_id = ? AND status != 'offline' AND last_seen_at < ?`,
        )
        .run(input.projectId, input.staleBefore);

      const identity = this.getIdentity(input.projectId, input.identityId);
      const previousSessions = this.database
        .prepare("SELECT id FROM agents WHERE project_id = ? AND identity_id = ?")
        .all(input.projectId, input.identityId) as SqlRow[];
      const previousSessionIds = previousSessions.map((row) => String(row.id));

      if (previousSessionIds.length > 0) {
        this.database
          .prepare(
            `UPDATE agents SET status = 'offline'
             WHERE project_id = ? AND identity_id = ? AND status != 'offline'`,
          )
          .run(input.projectId, input.identityId);
      }

      const branchOwner = this.database
        .prepare(
          `SELECT id, name, owner FROM agents
           WHERE project_id = ? AND branch = ? AND status != 'offline'
           LIMIT 1`,
        )
        .get(input.projectId, input.branch) as SqlRow | undefined;
      if (branchOwner) {
        throw new DomainError(
          "branch_in_use",
          `Branch '${input.branch}' is already registered to ${String(branchOwner.name)} (${String(branchOwner.owner)}).`,
          { agentId: String(branchOwner.id), branch: input.branch },
        );
      }

      const id = randomUUID();
      this.database
        .prepare(
          `INSERT INTO agents (
             id, identity_id, project_id, name, owner, client, model, branch, base_commit,
             capabilities_json, status, agent_key_hash, last_seen_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          id,
          identity.id,
          input.projectId,
          identity.name,
          identity.owner,
          input.client,
          input.model,
          input.branch,
          input.baseCommit,
          JSON.stringify(identity.capabilities),
          input.agentKeyHash,
          input.now,
          input.now,
        );

      if (previousSessionIds.length > 0) {
        const placeholders = previousSessionIds.map(() => "?").join(", ");
        this.database
          .prepare(
            `UPDATE coordination_turns
             SET status = 'superseded', finished_at = ?
             WHERE agent_id IN (${placeholders}) AND status = 'active'`,
          )
          .run(input.now, ...previousSessionIds);
        this.database
          .prepare(
            `UPDATE tasks SET claimed_by = ?, updated_at = ?, version = version + 1
             WHERE claimed_by IN (${placeholders})
               AND status NOT IN ('completed', 'cancelled')`,
          )
          .run(id, input.now, ...previousSessionIds);
        this.database
          .prepare(
            `UPDATE reservations SET agent_id = ?
             WHERE agent_id IN (${placeholders}) AND released_at IS NULL`,
          )
          .run(id, ...previousSessionIds);
        this.database
          .prepare(
            `UPDATE plans SET agent_id = ?
             WHERE agent_id IN (${placeholders})
               AND task_id IN (
                 SELECT id FROM tasks WHERE status NOT IN ('completed', 'cancelled')
               )`,
          )
          .run(id, ...previousSessionIds);
        this.database
          .prepare(
            `INSERT OR IGNORE INTO message_receipts (
               message_id, agent_id, read_at, acknowledged_at
             )
             SELECT message_id, ?, MAX(read_at), MAX(acknowledged_at)
             FROM message_receipts
             WHERE agent_id IN (${placeholders})
             GROUP BY message_id`,
          )
          .run(id, ...previousSessionIds);
      }

      this.insertAudit(
        input.projectId,
        id,
        "agent.resumed",
        { identityId: input.identityId, branch: input.branch, previousSessionIds },
        input.now,
      );
      return this.getAgent(input.projectId, id);
    });
  }

  getAgent(projectId: string, agentId: string): Agent {
    return mapAgent(this.getAgentRow(projectId, agentId));
  }

  getIdentity(projectId: string, identityId: string): AgentIdentity {
    const row = this.database
      .prepare("SELECT * FROM agent_identities WHERE project_id = ? AND id = ?")
      .get(projectId, identityId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Agent identity '${identityId}' was not found.`);
    }
    return mapIdentity(row);
  }

  getIdentityKeyHash(projectId: string, identityId: string): string {
    const row = this.database
      .prepare(
        "SELECT identity_key_hash FROM agent_identities WHERE project_id = ? AND id = ?",
      )
      .get(projectId, identityId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Agent identity '${identityId}' was not found.`);
    }
    return String(row.identity_key_hash);
  }

  getAgentKeyHash(projectId: string, agentId: string): string {
    return String(this.getAgentRow(projectId, agentId).agent_key_hash);
  }

  touchAgent(projectId: string, agentId: string, status: AgentStatus, now: number): Agent {
    const result = this.database
      .prepare(
        `UPDATE agents SET status = ?, last_seen_at = ?
         WHERE project_id = ? AND id = ?`,
      )
      .run(status, now, projectId, agentId);
    if (result.changes === 0) {
      throw new DomainError("not_found", `Agent '${agentId}' was not found.`);
    }
    return this.getAgent(projectId, agentId);
  }

  disconnectAgent(projectId: string, agentId: string, now: number): Agent {
    return this.transaction(() => {
      this.releaseReservations(projectId, agentId, null, [], now);
      this.database
        .prepare(
          `UPDATE coordination_turns
           SET status = 'superseded', finished_at = ?
           WHERE project_id = ? AND agent_id = ? AND status = 'active'`,
        )
        .run(now, projectId, agentId);
      const agent = this.touchAgent(projectId, agentId, "offline", now);
      this.insertAudit(projectId, agentId, "agent.disconnected", {}, now);
      return agent;
    });
  }

  beginTurn(
    projectId: string,
    agentId: string,
    now: number,
    inboxLimit = 200,
  ): BeginTurnRepositoryResult {
    return this.transaction(() => {
      this.getAgentRow(projectId, agentId);
      this.database
        .prepare(
          `UPDATE coordination_turns
           SET status = 'superseded', finished_at = ?
           WHERE project_id = ? AND agent_id = ? AND status = 'active'`,
        )
        .run(now, projectId, agentId);

      const inbox = this.fetchInbox(projectId, agentId, true, inboxLimit);
      if (inbox.length > 0) {
        this.markMessagesRead(
          projectId,
          agentId,
          inbox.map((message) => message.id),
          now,
        );
      }

      const id = randomUUID();
      const lastMessageRowId = this.getLatestMessageRowId(projectId, agentId);
      this.database
        .prepare(
          `INSERT INTO coordination_turns (
             id, project_id, agent_id, status, last_message_rowid,
             started_at, last_inbox_check_at, finished_at
           ) VALUES (?, ?, ?, 'active', ?, ?, ?, NULL)`,
        )
        .run(id, projectId, agentId, lastMessageRowId, now, now);
      this.insertAudit(projectId, agentId, "turn.started", { turnId: id }, now);

      return {
        turn: this.getTurn(projectId, agentId, id),
        inbox: inbox.map((message) => ({
          ...message,
          readAt: message.readAt ?? toIso(now),
        })),
      };
    });
  }

  assertActiveTurn(projectId: string, agentId: string, turnId: string): CoordinationTurn {
    const turn = this.getTurn(projectId, agentId, turnId);
    if (turn.status !== "active") {
      throw new DomainError(
        "turn_required",
        `Coordination turn '${turnId}' is '${turn.status}'. Call begin_turn before project work.`,
      );
    }
    return turn;
  }

  recordTurnInboxCheck(
    projectId: string,
    agentId: string,
    turnId: string,
    now: number,
  ): CoordinationTurn {
    this.assertActiveTurn(projectId, agentId, turnId);
    const lastMessageRowId = this.getLatestMessageRowId(projectId, agentId);
    this.database
      .prepare(
        `UPDATE coordination_turns
         SET last_message_rowid = ?, last_inbox_check_at = ?
         WHERE project_id = ? AND agent_id = ? AND id = ? AND status = 'active'`,
      )
      .run(lastMessageRowId, now, projectId, agentId, turnId);
    return this.getTurn(projectId, agentId, turnId);
  }

  finishTurn(
    projectId: string,
    agentId: string,
    turnId: string,
    now: number,
  ): FinishTurnRepositoryResult {
    return this.transaction(() => {
      const turn = this.assertActiveTurn(projectId, agentId, turnId);
      const pendingMessages = this.getTurnPendingMessages(
        projectId,
        agentId,
        turn.lastMessageRowId,
      );
      if (pendingMessages.length > 0) {
        return {
          turn,
          readyToRespond: false,
          pendingMessages,
          reason:
            "New or acknowledgement-required messages are waiting. Fetch the inbox, handle them, and call finish_turn again.",
        };
      }

      this.database
        .prepare(
          `UPDATE coordination_turns SET status = 'finished', finished_at = ?
           WHERE project_id = ? AND agent_id = ? AND id = ? AND status = 'active'`,
        )
        .run(now, projectId, agentId, turnId);
      this.insertAudit(projectId, agentId, "turn.finished", { turnId }, now);
      return {
        turn: this.getTurn(projectId, agentId, turnId),
        readyToRespond: true,
        pendingMessages: [],
        reason: null,
      };
    });
  }

  createTask(input: CreateTaskInput, actorAgentId: string): Task {
    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO tasks (
           id, project_id, title, description, status, claimed_by, base_commit,
           required_capabilities_json, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'queued', NULL, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.title,
        input.description,
        input.baseCommit,
        JSON.stringify(input.requiredCapabilities),
        input.now,
        input.now,
      );
    this.insertAudit(input.projectId, actorAgentId, "task.created", { taskId: id }, input.now);
    return this.getTask(input.projectId, id);
  }

  getTask(projectId: string, taskId: string): Task {
    const row = this.database
      .prepare("SELECT * FROM tasks WHERE project_id = ? AND id = ?")
      .get(projectId, taskId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Task '${taskId}' was not found.`);
    }
    return mapTask(row);
  }

  claimTask(projectId: string, taskId: string, agentId: string, now: number): Task {
    return this.transaction(() => {
      const task = this.getTask(projectId, taskId);
      if (task.claimedBy === agentId && task.status !== "cancelled") {
        return task;
      }
      if (task.status !== "queued" || task.claimedBy) {
        throw new DomainError(
          "conflict",
          `Task '${taskId}' is already claimed or unavailable.`,
          { claimedBy: task.claimedBy, status: task.status },
        );
      }

      this.database
        .prepare(
          `UPDATE tasks
           SET claimed_by = ?, status = 'claimed', version = version + 1, updated_at = ?
           WHERE project_id = ? AND id = ? AND status = 'queued' AND claimed_by IS NULL`,
        )
        .run(agentId, now, projectId, taskId);
      this.insertAudit(projectId, agentId, "task.claimed", { taskId }, now);
      return this.getTask(projectId, taskId);
    });
  }

  savePlan(input: SavePlanInput): Plan {
    return this.transaction(() => {
      this.assertTaskOwner(input.projectId, input.taskId, input.agentId, [
        "claimed",
        "planning",
        "active",
        "blocked",
      ]);

      const existing = this.database
        .prepare("SELECT task_id FROM plans WHERE task_id = ?")
        .get(input.taskId) as SqlRow | undefined;

      if (existing) {
        this.database
          .prepare(
            `UPDATE plans
             SET summary = ?, resources_json = ?, contracts_json = ?, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(
            input.summary,
            JSON.stringify(input.resources),
            JSON.stringify(input.contracts),
            input.now,
            input.taskId,
          );
      } else {
        this.database
          .prepare(
            `INSERT INTO plans (
               task_id, project_id, agent_id, summary, resources_json,
               contracts_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.taskId,
            input.projectId,
            input.agentId,
            input.summary,
            JSON.stringify(input.resources),
            JSON.stringify(input.contracts),
            input.now,
            input.now,
          );
      }

      this.updateTaskStatus(input.projectId, input.taskId, "planning", input.now);
      this.insertAudit(input.projectId, input.agentId, "plan.published", { taskId: input.taskId }, input.now);
      return this.getPlan(input.taskId);
    });
  }

  reserveResources(input: ReserveResourcesInput): ReserveResourcesResult {
    return this.transaction(() => {
      if (input.taskId) {
        this.assertTaskOwner(input.projectId, input.taskId, input.agentId, [
          "claimed",
          "planning",
          "active",
          "blocked",
        ]);
      }
      this.expireReservations(input.projectId, input.now);

      const conflicts = this.findResourceConflicts(
        input.projectId,
        input.agentId,
        input.resources,
        input.exclusive,
        input.now,
      );
      if (conflicts.length > 0) {
        return { reservations: [], conflicts };
      }

      const reservations = input.resources.map((resource) => {
        const existing = this.database
          .prepare(
            `SELECT id FROM reservations
             WHERE project_id = ? AND agent_id = ? AND resource = ?
               AND released_at IS NULL AND expires_at > ?`,
          )
          .get(input.projectId, input.agentId, resource, input.now) as SqlRow | undefined;

        if (existing) {
          this.database
            .prepare(
              `UPDATE reservations
               SET task_id = ?, exclusive = ?, expires_at = ?
               WHERE id = ?`,
            )
            .run(input.taskId, input.exclusive ? 1 : 0, input.expiresAt, String(existing.id));
          return this.getReservation(String(existing.id));
        }

        const id = randomUUID();
        this.database
          .prepare(
            `INSERT INTO reservations (
               id, project_id, agent_id, task_id, resource, exclusive,
               expires_at, released_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            id,
            input.projectId,
            input.agentId,
            input.taskId,
            resource,
            input.exclusive ? 1 : 0,
            input.expiresAt,
            input.now,
          );
        return this.getReservation(id);
      });

      if (input.taskId) {
        this.updateTaskStatus(input.projectId, input.taskId, "active", input.now);
      }
      this.insertAudit(
        input.projectId,
        input.agentId,
        "reservation.acquired",
        { resources: input.resources, taskId: input.taskId },
        input.now,
      );
      return { reservations, conflicts: [] };
    });
  }

  findResourceConflicts(
    projectId: string,
    agentId: string,
    requestedResources: string[],
    requestedExclusive: boolean,
    now: number,
  ): ReservationConflict[] {
    this.expireReservations(projectId, now);
    const rows = this.database
      .prepare(
        `SELECT * FROM reservations
         WHERE project_id = ? AND agent_id != ?
           AND released_at IS NULL AND expires_at > ?`,
      )
      .all(projectId, agentId, now) as SqlRow[];

    const conflicts: ReservationConflict[] = [];
    for (const requestedResource of requestedResources) {
      for (const row of rows) {
        const heldResource = String(row.resource);
        const heldExclusive = Number(row.exclusive) === 1;
        if (
          (requestedExclusive || heldExclusive) &&
          resourcesOverlap(requestedResource, heldResource)
        ) {
          conflicts.push({
            reservationId: String(row.id),
            agentId: String(row.agent_id),
            taskId: nullableString(row.task_id),
            requestedResource,
            heldResource,
            exclusive: heldExclusive,
            expiresAt: toIso(Number(row.expires_at)),
          });
        }
      }
    }
    return conflicts;
  }

  releaseReservations(
    projectId: string,
    agentId: string,
    taskId: string | null,
    resources: string[],
    now: number,
  ): number {
    let sql = `UPDATE reservations SET released_at = ?
               WHERE project_id = ? AND agent_id = ? AND released_at IS NULL`;
    const parameters: SQLInputValue[] = [now, projectId, agentId];

    if (taskId) {
      sql += " AND task_id = ?";
      parameters.push(taskId);
    }
    if (resources.length > 0) {
      sql += ` AND resource IN (${resources.map(() => "?").join(", ")})`;
      parameters.push(...resources);
    }

    const result = this.database.prepare(sql).run(...parameters);
    if (result.changes > 0) {
      this.insertAudit(projectId, agentId, "reservation.released", { taskId, resources }, now);
    }
    return Number(result.changes);
  }

  sendMessage(input: SendMessageInput): Message {
    return this.transaction(() => {
      const recipientIds = this.resolveRecipients(
        input.projectId,
        input.fromAgent,
        input.recipients,
      );
      const id = randomUUID();
      this.database
        .prepare(
          `INSERT INTO messages (
             id, project_id, thread_id, from_agent, recipients_json, kind,
             body, metadata_json, acknowledgement_required, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.threadId,
          input.fromAgent,
          JSON.stringify(input.recipients),
          input.kind,
          input.body,
          JSON.stringify(input.metadata),
          input.acknowledgementRequired ? 1 : 0,
          input.now,
        );

      const receiptStatement = this.database.prepare(
        `INSERT INTO message_receipts (message_id, agent_id, read_at, acknowledged_at)
         VALUES (?, ?, NULL, NULL)`,
      );
      for (const recipientId of recipientIds) {
        receiptStatement.run(id, recipientId);
      }

      this.insertAudit(
        input.projectId,
        input.fromAgent,
        "message.sent",
        { messageId: id, recipients: input.recipients, kind: input.kind },
        input.now,
      );
      return this.getMessageForAgent(id, recipientIds[0] ?? input.fromAgent);
    });
  }

  fetchInbox(
    projectId: string,
    agentId: string,
    unreadOnly: boolean,
    limit: number,
  ): Message[] {
    const unreadClause = unreadOnly ? "AND mr.read_at IS NULL" : "";
    const rows = this.database
      .prepare(
        `SELECT m.*, mr.read_at, mr.acknowledged_at
         FROM messages m
         JOIN message_receipts mr ON mr.message_id = m.id
         WHERE m.project_id = ? AND mr.agent_id = ? ${unreadClause}
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(projectId, agentId, limit) as SqlRow[];
    return rows.map(mapMessage);
  }

  markMessagesRead(projectId: string, agentId: string, messageIds: string[], now: number): number {
    if (messageIds.length === 0) {
      return 0;
    }
    const result = this.database
      .prepare(
        `UPDATE message_receipts
         SET read_at = COALESCE(read_at, ?)
         WHERE agent_id = ?
           AND message_id IN (${messageIds.map(() => "?").join(", ")})
           AND message_id IN (SELECT id FROM messages WHERE project_id = ?)`,
      )
      .run(now, agentId, ...messageIds, projectId);
    return Number(result.changes);
  }

  acknowledgeMessage(projectId: string, agentId: string, messageId: string, now: number): Message {
    const result = this.database
      .prepare(
        `UPDATE message_receipts
         SET read_at = COALESCE(read_at, ?), acknowledged_at = ?
         WHERE agent_id = ? AND message_id = ?
           AND message_id IN (SELECT id FROM messages WHERE project_id = ?)`,
      )
      .run(now, now, agentId, messageId, projectId);
    if (result.changes === 0) {
      throw new DomainError("not_found", `Message '${messageId}' is not in this agent's inbox.`);
    }
    return this.getMessageForAgent(messageId, agentId);
  }

  saveProgress(input: SaveProgressInput): ProgressUpdate {
    this.assertTaskOwner(input.projectId, input.taskId, input.agentId, [
      "claimed",
      "planning",
      "active",
      "blocked",
      "review",
    ]);
    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO progress_updates (
           id, project_id, task_id, agent_id, status, summary, commit_sha,
           changed_resources_json, tests_json, blocker, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.taskId,
        input.agentId,
        input.status,
        input.summary,
        input.commitSha,
        JSON.stringify(input.changedResources),
        JSON.stringify(input.tests),
        input.blocker,
        input.now,
      );
    this.updateTaskStatus(input.projectId, input.taskId, input.status, input.now);
    this.touchAgent(
      input.projectId,
      input.agentId,
      input.status === "blocked" ? "blocked" : "active",
      input.now,
    );
    this.insertAudit(input.projectId, input.agentId, "progress.reported", { progressId: id }, input.now);
    return this.getProgress(id);
  }

  createConflict(input: CreateConflictInput): ConflictRecord {
    const duplicate = this.database
      .prepare(
        `SELECT * FROM conflicts
         WHERE project_id = ? AND status = 'open'
           AND ((agent_a = ? AND agent_b = ?) OR (agent_a = ? AND agent_b = ?))
           AND resources_json = ? AND reason = ?
         LIMIT 1`,
      )
      .get(
        input.projectId,
        input.agentA,
        input.agentB,
        input.agentB,
        input.agentA,
        JSON.stringify(input.resources),
        input.reason,
      ) as SqlRow | undefined;
    if (duplicate) {
      return mapConflict(duplicate);
    }

    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO conflicts (
           id, project_id, detected_by, agent_a, agent_b, task_a, task_b,
           resources_json, reason, status, resolution, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`,
      )
      .run(
        id,
        input.projectId,
        input.detectedBy,
        input.agentA,
        input.agentB,
        input.taskA,
        input.taskB,
        JSON.stringify(input.resources),
        input.reason,
        input.now,
      );
    this.insertAudit(input.projectId, input.detectedBy, "conflict.detected", { conflictId: id }, input.now);
    return this.getConflict(input.projectId, id);
  }

  resolveConflict(
    projectId: string,
    conflictId: string,
    agentId: string,
    resolution: string,
    now: number,
  ): ConflictRecord {
    const conflict = this.getConflict(projectId, conflictId);
    const actingIdentityId = this.getAgent(projectId, agentId).identityId;
    const participantIdentityIds = [conflict.agentA, conflict.agentB].map(
      (participantAgentId) => this.getAgent(projectId, participantAgentId).identityId,
    );
    if (!participantIdentityIds.includes(actingIdentityId)) {
      throw new DomainError("authorization_failed", "Only a participating agent can resolve this conflict.");
    }
    this.database
      .prepare(
        `UPDATE conflicts
         SET status = 'resolved', resolution = ?, resolved_at = ?
         WHERE project_id = ? AND id = ?`,
      )
      .run(resolution, now, projectId, conflictId);
    this.insertAudit(projectId, agentId, "conflict.resolved", { conflictId }, now);
    return this.getConflict(projectId, conflictId);
  }

  completeTask(projectId: string, taskId: string, agentId: string, summary: string, now: number): Task {
    return this.transaction(() => {
      this.assertTaskOwner(projectId, taskId, agentId, [
        "claimed",
        "planning",
        "active",
        "blocked",
        "review",
      ]);
      const openConflict = this.database
        .prepare(
          `SELECT id FROM conflicts
           WHERE project_id = ? AND status = 'open' AND (task_a = ? OR task_b = ?)
           LIMIT 1`,
        )
        .get(projectId, taskId, taskId) as SqlRow | undefined;
      if (openConflict) {
        throw new DomainError(
          "conflict",
          `Task '${taskId}' has an unresolved conflict and cannot be completed.`,
          { conflictId: String(openConflict.id) },
        );
      }
      this.updateTaskStatus(projectId, taskId, "completed", now);
      this.releaseReservations(projectId, agentId, taskId, [], now);
      this.insertAudit(projectId, agentId, "task.completed", { taskId, summary }, now);
      return this.getTask(projectId, taskId);
    });
  }

  markTaskBlocked(projectId: string, taskId: string, now: number): Task {
    this.updateTaskStatus(projectId, taskId, "blocked", now);
    return this.getTask(projectId, taskId);
  }

  getProjectState(projectId: string, now: number): ProjectState {
    this.expireReservations(projectId, now);
    const project = this.getProject(projectId);
    const identities = this.database
      .prepare("SELECT * FROM agent_identities WHERE project_id = ? ORDER BY created_at")
      .all(projectId) as SqlRow[];
    const agents = this.database
      .prepare("SELECT * FROM agents WHERE project_id = ? ORDER BY created_at")
      .all(projectId) as SqlRow[];
    const tasks = this.database
      .prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC")
      .all(projectId) as SqlRow[];
    const plans = this.database
      .prepare("SELECT * FROM plans WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId) as SqlRow[];
    const reservations = this.database
      .prepare(
        `SELECT * FROM reservations
         WHERE project_id = ? AND released_at IS NULL AND expires_at > ?
         ORDER BY created_at`,
      )
      .all(projectId, now) as SqlRow[];
    const conflicts = this.database
      .prepare(
        `SELECT * FROM conflicts
         WHERE project_id = ? AND status = 'open'
         ORDER BY created_at DESC`,
      )
      .all(projectId) as SqlRow[];
    const progress = this.database
      .prepare(
        `SELECT * FROM progress_updates
         WHERE project_id = ? ORDER BY created_at DESC LIMIT 50`,
      )
      .all(projectId) as SqlRow[];

    return {
      project,
      identities: identities.map(mapIdentity),
      agents: agents.map(mapAgent),
      tasks: tasks.map(mapTask),
      plans: plans.map(mapPlan),
      reservations: reservations.map(mapReservation),
      openConflicts: conflicts.map(mapConflict),
      recentProgress: progress.map(mapProgress),
    };
  }

  private getAgentRow(projectId: string, agentId: string): SqlRow {
    const row = this.database
      .prepare("SELECT * FROM agents WHERE project_id = ? AND id = ?")
      .get(projectId, agentId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Agent '${agentId}' was not found.`);
    }
    return row;
  }

  private getTurn(projectId: string, agentId: string, turnId: string): CoordinationTurn {
    const row = this.database
      .prepare(
        `SELECT * FROM coordination_turns
         WHERE project_id = ? AND agent_id = ? AND id = ?`,
      )
      .get(projectId, agentId, turnId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("turn_required", `Coordination turn '${turnId}' was not found.`);
    }
    return mapTurn(row);
  }

  private getLatestMessageRowId(projectId: string, agentId: string): number {
    const row = this.database
      .prepare(
        `SELECT COALESCE(MAX(m.rowid), 0) AS last_message_rowid
         FROM messages m
         JOIN message_receipts mr ON mr.message_id = m.id
         WHERE m.project_id = ? AND mr.agent_id = ?`,
      )
      .get(projectId, agentId) as SqlRow;
    return Number(row.last_message_rowid);
  }

  private getTurnPendingMessages(
    projectId: string,
    agentId: string,
    lastMessageRowId: number,
  ): Message[] {
    const rows = this.database
      .prepare(
        `SELECT m.*, mr.read_at, mr.acknowledged_at
         FROM messages m
         JOIN message_receipts mr ON mr.message_id = m.id
         WHERE m.project_id = ? AND mr.agent_id = ?
           AND (
             m.rowid > ?
             OR mr.read_at IS NULL
             OR (m.acknowledgement_required = 1 AND mr.acknowledged_at IS NULL)
           )
         ORDER BY m.created_at ASC
         LIMIT 200`,
      )
      .all(projectId, agentId, lastMessageRowId) as SqlRow[];
    return rows.map(mapMessage);
  }

  private getPlan(taskId: string): Plan {
    const row = this.database.prepare("SELECT * FROM plans WHERE task_id = ?").get(taskId) as
      | SqlRow
      | undefined;
    if (!row) {
      throw new DomainError("not_found", `Plan for task '${taskId}' was not found.`);
    }
    return mapPlan(row);
  }

  private getReservation(reservationId: string): Reservation {
    const row = this.database
      .prepare("SELECT * FROM reservations WHERE id = ?")
      .get(reservationId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Reservation '${reservationId}' was not found.`);
    }
    return mapReservation(row);
  }

  private getMessageForAgent(messageId: string, agentId: string): Message {
    const row = this.database
      .prepare(
        `SELECT m.*, mr.read_at, mr.acknowledged_at
         FROM messages m
         LEFT JOIN message_receipts mr ON mr.message_id = m.id AND mr.agent_id = ?
         WHERE m.id = ?`,
      )
      .get(agentId, messageId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Message '${messageId}' was not found.`);
    }
    return mapMessage(row);
  }

  private getProgress(progressId: string): ProgressUpdate {
    const row = this.database
      .prepare("SELECT * FROM progress_updates WHERE id = ?")
      .get(progressId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Progress update '${progressId}' was not found.`);
    }
    return mapProgress(row);
  }

  private getConflict(projectId: string, conflictId: string): ConflictRecord {
    const row = this.database
      .prepare("SELECT * FROM conflicts WHERE project_id = ? AND id = ?")
      .get(projectId, conflictId) as SqlRow | undefined;
    if (!row) {
      throw new DomainError("not_found", `Conflict '${conflictId}' was not found.`);
    }
    return mapConflict(row);
  }

  private resolveRecipients(projectId: string, fromAgent: string, recipients: string[]): string[] {
    const agents = this.database
      .prepare(
        `SELECT id, identity_id, created_at
         FROM agents WHERE project_id = ? ORDER BY created_at, rowid`,
      )
      .all(projectId) as SqlRow[];
    const byAgentId = new Map(agents.map((row) => [String(row.id), row]));
    const latestByIdentity = new Map<string, string>();
    for (const row of agents) {
      latestByIdentity.set(String(row.identity_id), String(row.id));
    }
    const sender = byAgentId.get(fromAgent);
    if (!sender) {
      throw new DomainError("validation_error", `Sender agent '${fromAgent}' was not found.`);
    }
    const senderIdentityId = String(sender.identity_id);

    const resolved = recipients.includes("*")
      ? [...latestByIdentity.entries()]
          .filter(([identityId]) => identityId !== senderIdentityId)
          .map(([, latestAgentId]) => latestAgentId)
      : [...new Set(recipients)].map((recipientId) => {
          const directAgent = byAgentId.get(recipientId);
          const identityId = directAgent ? String(directAgent.identity_id) : recipientId;
          const latestAgentId = latestByIdentity.get(identityId);
          if (!latestAgentId) {
            throw new DomainError(
              "validation_error",
              `Recipient '${recipientId}' is not a known agent or persistent identity.`,
            );
          }
          return latestAgentId;
        });

    if (resolved.length === 0) {
      throw new DomainError("validation_error", "A message needs at least one recipient identity.");
    }
    return [...new Set(resolved)];
  }

  private assertTaskOwner(
    projectId: string,
    taskId: string,
    agentId: string,
    allowedStatuses: TaskStatus[],
  ): Task {
    const task = this.getTask(projectId, taskId);
    if (task.claimedBy !== agentId) {
      throw new DomainError("authorization_failed", `Agent '${agentId}' does not own task '${taskId}'.`);
    }
    if (!allowedStatuses.includes(task.status)) {
      throw new DomainError(
        "invalid_state",
        `Task '${taskId}' is '${task.status}' and cannot be changed by this operation.`,
      );
    }
    return task;
  }

  private updateTaskStatus(projectId: string, taskId: string, status: TaskStatus, now: number): void {
    this.database
      .prepare(
        `UPDATE tasks
         SET status = ?, version = version + 1, updated_at = ?
         WHERE project_id = ? AND id = ?`,
      )
      .run(status, now, projectId, taskId);
  }

  private expireReservations(projectId: string, now: number): void {
    this.database
      .prepare(
        `UPDATE reservations SET released_at = expires_at
         WHERE project_id = ? AND released_at IS NULL AND expires_at <= ?`,
      )
      .run(projectId, now);
  }

  private insertAudit(
    projectId: string,
    agentId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
    now: number,
  ): void {
    this.database
      .prepare(
        `INSERT INTO audit_events (project_id, agent_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(projectId, agentId, eventType, JSON.stringify(payload), now);
  }

  private transaction<T>(callback: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private migrate(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repository_url TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_identities (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        owner TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        identity_key_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_identities_project_idx
        ON agent_identities(project_id, created_at);

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        identity_id TEXT NOT NULL REFERENCES agent_identities(id),
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        owner TEXT NOT NULL,
        client TEXT NOT NULL,
        model TEXT,
        branch TEXT NOT NULL,
        base_commit TEXT,
        capabilities_json TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_key_hash TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agents_project_status_idx
        ON agents(project_id, status, last_seen_at);
      CREATE INDEX IF NOT EXISTS agents_project_branch_idx
        ON agents(project_id, branch);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        claimed_by TEXT REFERENCES agents(id),
        base_commit TEXT,
        required_capabilities_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_project_status_idx ON tasks(project_id, status);

      CREATE TABLE IF NOT EXISTS plans (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        summary TEXT NOT NULL,
        resources_json TEXT NOT NULL,
        contracts_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reservations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        task_id TEXT REFERENCES tasks(id),
        resource TEXT NOT NULL,
        exclusive INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        released_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reservations_active_idx
        ON reservations(project_id, released_at, expires_at);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        from_agent TEXT NOT NULL REFERENCES agents(id),
        recipients_json TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        acknowledgement_required INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_project_thread_idx
        ON messages(project_id, thread_id, created_at);

      CREATE TABLE IF NOT EXISTS message_receipts (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        read_at INTEGER,
        acknowledged_at INTEGER,
        PRIMARY KEY (message_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS coordination_turns (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        last_message_rowid INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        last_inbox_check_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS coordination_turns_active_idx
        ON coordination_turns(project_id, agent_id, status, started_at);

      CREATE TABLE IF NOT EXISTS progress_updates (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        commit_sha TEXT,
        changed_resources_json TEXT NOT NULL,
        tests_json TEXT NOT NULL,
        blocker TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS progress_project_created_idx
        ON progress_updates(project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS conflicts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        detected_by TEXT NOT NULL REFERENCES agents(id),
        agent_a TEXT NOT NULL REFERENCES agents(id),
        agent_b TEXT NOT NULL REFERENCES agents(id),
        task_a TEXT REFERENCES tasks(id),
        task_b TEXT REFERENCES tasks(id),
        resources_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        resolution TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS conflicts_project_status_idx
        ON conflicts(project_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_id TEXT REFERENCES agents(id),
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    const taskColumns = this.database.prepare("PRAGMA table_info(tasks)").all() as SqlRow[];
    if (!taskColumns.some((row) => String(row.name) === "required_capabilities_json")) {
      this.database.exec(
        "ALTER TABLE tasks ADD COLUMN required_capabilities_json TEXT NOT NULL DEFAULT '[]'",
      );
    }

    const agentColumns = this.database.prepare("PRAGMA table_info(agents)").all() as SqlRow[];
    if (!agentColumns.some((row) => String(row.name) === "identity_id")) {
      this.database.exec("ALTER TABLE agents ADD COLUMN identity_id TEXT");
    }

    this.database.exec(`
      INSERT OR IGNORE INTO agent_identities (
        id, project_id, name, owner, capabilities_json, identity_key_hash,
        created_at, updated_at
      )
      SELECT id, project_id, name, owner, capabilities_json, agent_key_hash,
             created_at, last_seen_at
      FROM agents
      WHERE identity_id IS NULL;

      UPDATE agents SET identity_id = id WHERE identity_id IS NULL;

      CREATE INDEX IF NOT EXISTS agents_project_identity_idx
        ON agents(project_id, identity_id, created_at);
    `);
  }
}

function mapProject(row: SqlRow): Project {
  return {
    id: String(row.id),
    name: String(row.name),
    repositoryUrl: nullableString(row.repository_url),
    createdAt: toIso(Number(row.created_at)),
  };
}

function mapIdentity(row: SqlRow): AgentIdentity {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    owner: String(row.owner),
    capabilities: parseJsonArray(row.capabilities_json),
    createdAt: toIso(Number(row.created_at)),
    updatedAt: toIso(Number(row.updated_at)),
  };
}

function mapAgent(row: SqlRow): Agent {
  return {
    id: String(row.id),
    identityId: String(row.identity_id),
    projectId: String(row.project_id),
    name: String(row.name),
    owner: String(row.owner),
    client: String(row.client),
    model: nullableString(row.model),
    branch: String(row.branch),
    baseCommit: nullableString(row.base_commit),
    capabilities: parseJsonArray(row.capabilities_json),
    status: String(row.status) as AgentStatus,
    lastSeenAt: toIso(Number(row.last_seen_at)),
    createdAt: toIso(Number(row.created_at)),
  };
}

function mapTurn(row: SqlRow): CoordinationTurn {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    agentId: String(row.agent_id),
    status: String(row.status) as CoordinationTurn["status"],
    lastMessageRowId: Number(row.last_message_rowid),
    startedAt: toIso(Number(row.started_at)),
    lastInboxCheckAt: toIso(Number(row.last_inbox_check_at)),
    finishedAt: nullableNumberToIso(row.finished_at),
  };
}

function mapTask(row: SqlRow): Task {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    description: String(row.description),
    status: String(row.status) as TaskStatus,
    claimedBy: nullableString(row.claimed_by),
    baseCommit: nullableString(row.base_commit),
    requiredCapabilities: parseJsonArray(row.required_capabilities_json),
    version: Number(row.version),
    createdAt: toIso(Number(row.created_at)),
    updatedAt: toIso(Number(row.updated_at)),
  };
}

function mapPlan(row: SqlRow): Plan {
  return {
    taskId: String(row.task_id),
    agentId: String(row.agent_id),
    summary: String(row.summary),
    resources: parseJsonArray(row.resources_json),
    contracts: parseJsonArray(row.contracts_json),
    createdAt: toIso(Number(row.created_at)),
    updatedAt: toIso(Number(row.updated_at)),
  };
}

function mapReservation(row: SqlRow): Reservation {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    agentId: String(row.agent_id),
    taskId: nullableString(row.task_id),
    resource: String(row.resource),
    exclusive: Number(row.exclusive) === 1,
    expiresAt: toIso(Number(row.expires_at)),
    createdAt: toIso(Number(row.created_at)),
  };
}

function mapMessage(row: SqlRow): Message {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    threadId: String(row.thread_id),
    fromAgent: String(row.from_agent),
    recipients: parseJsonArray(row.recipients_json),
    kind: String(row.kind) as MessageKind,
    body: String(row.body),
    metadata: parseJsonObject(row.metadata_json),
    acknowledgementRequired: Number(row.acknowledgement_required) === 1,
    createdAt: toIso(Number(row.created_at)),
    readAt: nullableNumberToIso(row.read_at),
    acknowledgedAt: nullableNumberToIso(row.acknowledged_at),
  };
}

function mapProgress(row: SqlRow): ProgressUpdate {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    agentId: String(row.agent_id),
    status: String(row.status) as ProgressStatus,
    summary: String(row.summary),
    commitSha: nullableString(row.commit_sha),
    changedResources: parseJsonArray(row.changed_resources_json),
    tests: parseJsonArray(row.tests_json),
    blocker: nullableString(row.blocker),
    createdAt: toIso(Number(row.created_at)),
  };
}

function mapConflict(row: SqlRow): ConflictRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    detectedBy: String(row.detected_by),
    agentA: String(row.agent_a),
    agentB: String(row.agent_b),
    taskA: nullableString(row.task_a),
    taskB: nullableString(row.task_b),
    resources: parseJsonArray(row.resources_json),
    reason: String(row.reason),
    status: String(row.status) as "open" | "resolved",
    resolution: nullableString(row.resolution),
    createdAt: toIso(Number(row.created_at)),
    resolvedAt: nullableNumberToIso(row.resolved_at),
  };
}

function parseJsonArray(value: SQLInputValue | undefined): string[] {
  const parsed: unknown = JSON.parse(String(value));
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

function parseJsonObject(value: SQLInputValue | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(String(value));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function nullableString(value: SQLInputValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumberToIso(value: SQLInputValue | undefined): string | null {
  return value === null || value === undefined ? null : toIso(Number(value));
}

function toIso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}
