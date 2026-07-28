import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { DomainError } from "../src/domain/errors.js";
import type { RegisteredAgent } from "../src/domain/types.js";
import { CollaborationService } from "../src/services/collaboration-service.js";
import { CollaborationRepository } from "../src/storage/collaboration-repository.js";

describe("CollaborationService", () => {
  let clock: number;
  let repository: CollaborationRepository;
  let service: CollaborationService;
  let projectId: string;
  let alice: RegisteredAgent;
  let bob: RegisteredAgent;

  beforeEach(() => {
    clock = Date.parse("2026-07-27T12:00:00.000Z");
    repository = new CollaborationRepository(":memory:");
    service = new CollaborationService(repository, {
      now: () => clock,
      agentStaleAfterMs: 10 * 60 * 1000,
    });
    projectId = service.createProject("Shared app", "https://github.com/example/shared-app").id;
    alice = service.registerAgent({
      projectId,
      name: "frontend-agent",
      owner: "Alice",
      client: "Codex",
      branch: "agent/alice/frontend",
      baseCommit: "abc123",
      capabilities: ["frontend", "testing"],
    });
    bob = service.registerAgent({
      projectId,
      name: "backend-agent",
      owner: "Bob",
      client: "Claude Code",
      branch: "agent/bob/backend",
      baseCommit: "abc123",
      capabilities: ["Backend", "Review"],
    });
  });

  afterEach(() => repository.close());

  test("rejects default and already-active branches", () => {
    assert.throws(
      () =>
        service.registerAgent({
          projectId,
          name: "unsafe-agent",
          owner: "Carol",
          client: "Cursor",
          branch: "main",
        }),
      (error: unknown) => error instanceof DomainError && error.code === "validation_error",
    );

    assert.throws(
      () =>
        service.registerAgent({
          projectId,
          name: "duplicate-branch-agent",
          owner: "Carol",
          client: "Cursor",
          branch: alice.branch,
        }),
      (error: unknown) => error instanceof DomainError && error.code === "branch_in_use",
    );
  });

  test("allows only one agent to claim a task", () => {
    const task = service.createTask(credentials(alice), "Add login", "Implement login flow");
    const claimed = service.claimTask(credentials(alice), task.id);
    assert.equal(claimed.claimedBy, alice.id);
    assert.equal(claimed.status, "claimed");

    assert.throws(
      () => service.claimTask(credentials(bob), task.id),
      (error: unknown) => error instanceof DomainError && error.code === "conflict",
    );
  });

  test("recommends the agent whose strengths best match the task", () => {
    const task = service.createTask(
      credentials(alice),
      "Review backend authorization",
      "Audit the authorization service and propose a fix.",
      undefined,
      ["backend", "review"],
    );

    const recommendations = service.recommendAgents(credentials(alice), task.id);
    assert.equal(recommendations[0]?.agent.id, bob.id);
    assert.deepEqual(recommendations[0]?.matchedCapabilities, ["backend", "review"]);
    assert.deepEqual(recommendations[0]?.missingCapabilities, []);
    assert.ok((recommendations[0]?.score ?? 0) > (recommendations[1]?.score ?? 0));
  });

  test("rejects an overlapping exclusive reservation without partial grants", () => {
    const aliceTask = claimedTask(alice, "Build auth UI");
    const bobTask = claimedTask(bob, "Build auth API");

    const first = service.reserveResources({
      ...credentials(alice),
      taskId: aliceTask.id,
      resources: ["path:src/auth/**", "component:authentication"],
      exclusive: true,
      ttlSeconds: 600,
    });
    assert.equal(first.granted, true);
    assert.equal(first.reservations.length, 2);

    const second = service.reserveResources({
      ...credentials(bob),
      taskId: bobTask.id,
      resources: ["path:src/auth/login.ts", "api:session"],
      exclusive: true,
      ttlSeconds: 600,
    });
    assert.equal(second.granted, false);
    assert.equal(second.reservations.length, 0);
    assert.equal(second.conflictRecords.length, 1);

    const state = service.getProjectState(credentials(bob));
    assert.equal(state.reservations.filter((reservation) => reservation.agentId === bob.id).length, 0);
    assert.equal(state.openConflicts.length, 1);
    assert.equal(state.tasks.find((task) => task.id === bobTask.id)?.status, "blocked");

    assert.throws(
      () => service.completeTask(credentials(bob), bobTask.id, "Cannot finish yet."),
      (error: unknown) => error instanceof DomainError && error.code === "conflict",
    );

    const inbox = service.fetchInbox(credentials(alice));
    assert.equal(inbox[0]?.kind, "conflict");
    assert.equal(inbox[0]?.acknowledgementRequired, true);
  });

  test("expires abandoned leases so another agent can continue", () => {
    const aliceTask = claimedTask(alice, "Update shared types");
    const bobTask = claimedTask(bob, "Use shared types");
    service.reserveResources({
      ...credentials(alice),
      taskId: aliceTask.id,
      resources: ["path:src/types/**"],
      ttlSeconds: 60,
    });

    clock += 61_000;
    const result = service.reserveResources({
      ...credentials(bob),
      taskId: bobTask.id,
      resources: ["path:src/types/user.ts"],
      ttlSeconds: 60,
    });
    assert.equal(result.granted, true);
  });

  test("treats a root wildcard reservation as overlapping every path", () => {
    const aliceTask = claimedTask(alice, "Repository-wide refactor");
    const bobTask = claimedTask(bob, "Small edit");
    service.reserveResources({
      ...credentials(alice),
      taskId: aliceTask.id,
      resources: ["path:**"],
      ttlSeconds: 600,
    });
    const result = service.reserveResources({
      ...credentials(bob),
      taskId: bobTask.id,
      resources: ["path:README.md"],
      ttlSeconds: 600,
    });
    assert.equal(result.granted, false);
  });

  test("persists typed messages and acknowledgements", () => {
    const message = service.sendMessage(
      credentials(alice),
      [bob.id],
      "task:contract",
      "contract",
      "The login endpoint returns a session object.",
      { schemaVersion: 2 },
      true,
    );

    const unread = service.fetchInbox(credentials(bob), true);
    assert.equal(unread.length, 1);
    assert.equal(unread[0]?.id, message.id);
    assert.equal(unread[0]?.kind, "contract");

    const acknowledged = service.acknowledgeMessage(credentials(bob), message.id);
    assert.ok(acknowledged.acknowledgedAt);
  });

  test("turns an actual changed-resource collision into a blocked progress report", () => {
    const aliceTask = claimedTask(alice, "Own schema");
    const bobTask = claimedTask(bob, "Change API");
    service.reserveResources({
      ...credentials(alice),
      taskId: aliceTask.id,
      resources: ["db:users-schema"],
      ttlSeconds: 600,
    });

    const report = service.reportProgress({
      ...credentials(bob),
      taskId: bobTask.id,
      status: "active",
      summary: "Changed the user migration.",
      changedResources: ["db:users-schema"],
      tests: ["unit tests pass"],
    });
    assert.equal(report.progress.status, "blocked");
    assert.equal(report.conflicts.length, 1);
    assert.match(report.progress.blocker ?? "", /Coordination conflict detected/);
  });

  test("completing a task releases its reservations", () => {
    const task = claimedTask(alice, "Finish component");
    service.reserveResources({
      ...credentials(alice),
      taskId: task.id,
      resources: ["component:profile"],
      ttlSeconds: 600,
    });
    const completed = service.completeTask(credentials(alice), task.id, "Implemented and tested.");
    assert.equal(completed.status, "completed");
    assert.equal(service.getProjectState(credentials(alice)).reservations.length, 0);
  });

  test("rejects an invalid per-agent key", () => {
    assert.throws(
      () => service.getProjectState({ ...credentials(alice), agentKey: "x".repeat(32) }),
      (error: unknown) => error instanceof DomainError && error.code === "authentication_failed",
    );
  });

  function claimedTask(agent: RegisteredAgent, title: string) {
    const task = service.createTask(credentials(agent), title, `${title} description`);
    return service.claimTask(credentials(agent), task.id);
  }
});

function credentials(agent: RegisteredAgent) {
  return {
    projectId: agent.projectId,
    agentId: agent.id,
    agentKey: agent.agentKey,
  };
}
