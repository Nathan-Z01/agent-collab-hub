import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { AceRepository } from "../src/ace/ace-repository.js";
import { AceService, type AceServiceOptions } from "../src/ace/ace-service.js";
import type {
  ExecuteSandboxCommandRequest,
  ProvisionSandboxRequest,
  SandboxProvider,
} from "../src/ace/sandbox-provider.js";
import type {
  SandboxCapabilities,
  SandboxCommandResult,
  SandboxInstance,
} from "../src/ace/types.js";
import { DomainError } from "../src/domain/errors.js";
import type { Agent } from "../src/domain/types.js";
import { CollaborationService } from "../src/services/collaboration-service.js";
import { CollaborationRepository } from "../src/storage/collaboration-repository.js";

const human = { id: "human-alice", name: "Alice", kind: "human" as const };

describe("ACE collaboration service", () => {
  test("protects plan edits and serializes simultaneous prompts within one session", () => {
    withAce(({ service, collaboration, projectId, advance }) => {
      const agent = collaboration.registerAgent({
        projectId,
        name: "Codex backend",
        owner: "Alice",
        client: "Codex",
        branch: "codex/backend",
        capabilities: ["backend"],
      });
      const session = service.createSession({
        projectId,
        title: "Checkout experience",
        branch: agent.branch,
        assignedAgentIdentityId: agent.identityId,
        actor: human,
      });
      assert.ok(session.taskId, "ACE sessions automatically link a coordination task");

      assert.throws(
        () =>
          service.queueRun({
            projectId,
            sessionId: session.id,
            prompt: "Implement checkout",
            intent: "implement",
            actor: human,
          }),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );

      advance();
      const plan = service.updatePlan(
        projectId,
        session.id,
        "# Checkout\n\n- [ ] Add the API contract\n- [ ] Build the UI",
        0,
        human,
      );
      assert.equal(plan.version, 1);
      assert.throws(
        () => service.updatePlan(projectId, session.id, "stale overwrite", 0, human),
        (error: unknown) =>
          error instanceof DomainError &&
          error.code === "conflict" &&
          typeof error.details === "object",
      );
      const approved = service.approvePlan(projectId, session.id, 1, human);
      assert.equal(approved.plan.status, "approved");

      advance();
      const first = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Implement the backend contract",
        intent: "implement",
        requestedAgentIdentityId: agent.identityId,
        requestedClient: "Codex",
        actor: human,
      });
      advance();
      const second = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Then wire up the client",
        intent: "implement",
        requestedAgentIdentityId: agent.identityId,
        requestedClient: "Codex",
        actor: { id: "human-bob", name: "Bob", kind: "human" },
      });

      const runner = {
        agentId: agent.id,
        identityId: agent.identityId,
        client: agent.client,
        branch: agent.branch,
        actor: { id: agent.id, name: agent.name, kind: "agent" as const, client: agent.client },
      };
      advance();
      const claimedFirst = service.claimNextRun(projectId, session.id, runner);
      assert.equal(claimedFirst?.id, first.id);
      assert.equal(service.claimNextRun(projectId, session.id, runner)?.id, first.id);
      advance();
      service.finishRun(
        projectId,
        first.id,
        agent.id,
        agent.identityId,
        "completed",
        undefined,
        runner.actor,
      );
      advance();
      const claimedSecond = service.claimNextRun(projectId, session.id, runner);
      assert.equal(claimedSecond?.id, second.id);
      assert.throws(
        () => service.updatePlan(projectId, session.id, "# Changed mid-run", 1, human),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );

      const workspace = service.getWorkspace(projectId, session.id);
      assert.equal(workspace.runs.filter((run) => run.status === "running").length, 1);
      assert.deepEqual(
        workspace.events.map((event) => event.sequence),
        [...workspace.events.map((event) => event.sequence)].sort((a, b) => a - b),
      );
      assert.equal(service.getPulse(projectId).runningRunCount, 1);
    });
  });

  test("keeps command execution inside a configured sandbox boundary", async () => {
    await withAceAsync(async ({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Live preview",
        branch: "ace/live-preview",
        actor: human,
      });
      const provisioned = await service.provisionSandbox(projectId, session.id, human);
      assert.equal(provisioned.sandboxStatus, "running");
      assert.equal(provisioned.previewUrl, "https://preview.example.test");

      await assert.rejects(
        () => service.executeCommand(projectId, session.id, human, "pwd", "../outside"),
        (error: unknown) => error instanceof DomainError && error.code === "validation_error",
      );
      await assert.rejects(
        () => service.executeCommand(projectId, session.id, human, "pwd", "C:/Windows/System32"),
        (error: unknown) => error instanceof DomainError && error.code === "validation_error",
      );
      const result = await service.executeCommand(projectId, session.id, human, "bun test", ".");
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /bun test/);
      const workspace = service.getWorkspace(projectId, session.id);
      assert.ok(workspace.events.some((event) => event.type === "terminal.output"));
    });
  });

  test("binds assignments to the exact agent branch and invalidates stale implementation prompts", () => {
    withAce(({ service, collaboration, projectId }) => {
      const agent = collaboration.registerAgent({
        projectId,
        name: "Claude frontend",
        owner: "Bob",
        client: "Claude Code",
        branch: "claude/frontend",
        capabilities: ["frontend"],
      });
      const wrongBranch = service.createSession({
        projectId,
        title: "Other checkout",
        branch: "ace/other-checkout",
        assignedAgentIdentityId: agent.identityId,
        actor: human,
      });
      service.queueRun({
        projectId,
        sessionId: wrongBranch.id,
        prompt: "Plan this feature",
        intent: "plan",
        requestedAgentIdentityId: agent.identityId,
        actor: human,
      });
      assert.equal(
        service.listAssignments(projectId, agent.identityId, agent.client, agent.branch).length,
        0,
      );
      assert.throws(
        () => service.claimNextRun(projectId, wrongBranch.id, runnerFor(agent)),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );
      const otherAgent = collaboration.registerAgent({
        projectId,
        name: "Other Codex",
        owner: "Alice",
        client: "Codex",
        branch: "codex/not-assigned",
        capabilities: [],
      });
      assert.throws(
        () => service.queueRun({
          projectId,
          sessionId: wrongBranch.id,
          prompt: "Try to redirect this assigned room",
          intent: "review",
          requestedAgentIdentityId: otherAgent.identityId,
          actor: human,
        }),
        (error: unknown) => error instanceof DomainError && error.code === "conflict",
      );
      const defaultedAssignment = service.queueRun({
        projectId,
        sessionId: wrongBranch.id,
        prompt: "Keep this on the assigned identity",
        intent: "review",
        requestedClient: "Claude Code",
        actor: human,
      });
      assert.equal(defaultedAssignment.requestedAgentIdentityId, agent.identityId);
      assert.equal(defaultedAssignment.requestedClient, null);

      const session = service.createSession({
        projectId,
        title: "Frontend checkout",
        branch: agent.branch,
        assignedAgentIdentityId: agent.identityId,
        actor: human,
      });
      service.updatePlan(projectId, session.id, "# Plan\n\n- Build it", 0, human);
      service.approvePlan(projectId, session.id, 1, human);
      const stale = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Implement version one",
        intent: "implement",
        actor: human,
      });
      service.updatePlan(projectId, session.id, "# Plan\n\n- Build it differently", 1, human);
      const invalidated = service.getWorkspace(projectId, session.id).runs.find(
        (run) => run.id === stale.id,
      );
      assert.equal(invalidated?.status, "cancelled");
      assert.match(invalidated?.error ?? "", /plan changed/i);
    });
  });

  test("checks project ownership before reading a session plan", () => {
    withAce(({ service, collaboration, projectId }) => {
      const otherProject = collaboration.createProject(
        "Other private project",
        "https://example.test/other.git",
      );
      const otherSession = service.createSession({
        projectId: otherProject.id,
        title: "Private roadmap",
        branch: "ace/private-roadmap",
        actor: human,
      });
      service.updatePlan(
        otherProject.id,
        otherSession.id,
        "# Confidential plan\n\n- private implementation detail",
        0,
        human,
      );

      assert.throws(
        () => service.queueRun({
          projectId,
          sessionId: otherSession.id,
          prompt: "Try to expose the other project's plan",
          intent: "implement",
          actor: human,
        }),
        (error: unknown) =>
          error instanceof DomainError &&
          error.code === "not_found" &&
          !JSON.stringify(error).includes("Confidential plan"),
      );
    });
  });

  test("expires abandoned writer leases and renews active ones through progress", () => {
    withAce(({ service, collaboration, projectId, advance }) => {
      const agent = collaboration.registerAgent({
        projectId,
        name: "Codex lease runner",
        owner: "Alice",
        client: "Codex",
        branch: "codex/lease-runner",
        capabilities: [],
      });
      const session = service.createSession({
        projectId,
        title: "Lease recovery",
        branch: agent.branch,
        actor: human,
      });
      const first = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "First plan",
        intent: "plan",
        actor: human,
      });
      const second = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Second plan",
        intent: "plan",
        actor: human,
      });
      const runner = runnerFor(agent);
      assert.equal(service.claimNextRun(projectId, session.id, runner)?.id, first.id);
      advance(8);
      const progress = service.reportRunProgress(
        projectId,
        first.id,
        agent.id,
        agent.identityId,
        runner.actor,
        "Still working",
        { runId: "cannot-overwrite", body: "cannot-overwrite" },
      );
      assert.equal(progress.payload.runId, first.id);
      assert.equal(progress.payload.body, "Still working");
      assert.deepEqual(progress.payload.metadata, {
        runId: "cannot-overwrite",
        body: "cannot-overwrite",
      });
      advance(8);
      assert.equal(
        service.getWorkspace(projectId, session.id).runs.find((run) => run.id === first.id)?.status,
        "running",
      );
      advance(3);
      assert.equal(service.claimNextRun(projectId, session.id, runner)?.id, second.id);
      const runs = service.getWorkspace(projectId, session.id).runs;
      assert.equal(runs.find((run) => run.id === first.id)?.status, "failed");
    }, { runLeaseMs: 10 });
  });

  test("returns the latest 250 journal events in chronological order", () => {
    withAce(({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Long-running room",
        branch: "ace/long-room",
        actor: human,
      });
      for (let index = 0; index < 300; index += 1) {
        service.postChat(projectId, session.id, human, `message-${index}`);
      }
      const events = service.getWorkspace(projectId, session.id).events;
      assert.equal(events.length, 250);
      assert.equal(events.at(-1)?.payload.body, "message-299");
      assert.notEqual(events[0]?.payload.body, "message-0");
      assert.deepEqual(
        events.map((event) => event.sequence),
        [...events.map((event) => event.sequence)].sort((left, right) => left - right),
      );
    });
  });

  test("bounds aggregate event batches and keeps Team Pulse payloads lightweight", () => {
    withAce(({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Bounded history",
        branch: "ace/bounded-history",
        actor: human,
      });
      for (let index = 0; index < 12; index += 1) {
        service.postChat(projectId, session.id, human, `${index}:${"x".repeat(300)}`);
      }

      const recent = service.getWorkspace(projectId, session.id).events;
      assert.ok(recent.length < 13);
      assert.ok(Buffer.byteLength(JSON.stringify(recent), "utf8") <= 1_100);
      assert.match(String(recent.at(-1)?.payload.body), /^11:/);
      const replay = service.listEvents(projectId, session.id, 0);
      assert.ok(Buffer.byteLength(JSON.stringify(replay), "utf8") <= 1_100);
      assert.deepEqual(service.getPulse(projectId).recentEvents.at(-1)?.payload, {});
    }, { maxEventBatchBytes: 1_000 });
  });

  test("resumes active runs across temporary agent conversations", () => {
    withAce(({ service, collaboration, projectId }) => {
      const original = collaboration.registerAgent({
        projectId,
        name: "Persistent Codex",
        owner: "Alice",
        client: "Codex",
        branch: "codex/persistent-run",
        capabilities: [],
      });
      const session = service.createSession({
        projectId,
        title: "Conversation handoff",
        branch: original.branch,
        assignedAgentIdentityId: original.identityId,
        actor: human,
      });
      const run = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Continue through a conversation replacement",
        intent: "review",
        actor: human,
      });
      assert.equal(service.claimNextRun(projectId, session.id, runnerFor(original))?.id, run.id);
      collaboration.disconnectAgent({
        projectId,
        agentId: original.id,
        agentKey: original.agentKey,
      });
      const resumed = collaboration.resumeAgent({
        projectId,
        identityId: original.identityId,
        identityKey: original.identityKey,
        client: original.client,
        branch: original.branch,
      });
      const activeAssignments = service.listAssignments(
        projectId,
        resumed.identityId,
        resumed.client,
        resumed.branch,
      );
      assert.equal(activeAssignments[0]?.run.id, run.id);
      assert.equal(activeAssignments[0]?.run.status, "running");
      const adopted = service.claimNextRun(projectId, session.id, runnerFor(resumed));
      assert.equal(adopted?.runnerAgentId, resumed.id);
      assert.throws(
        () => service.reportRunProgress(
          projectId,
          run.id,
          original.id,
          original.identityId,
          runnerFor(original).actor,
          "A stale conversation must not keep writing",
        ),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );
      assert.throws(
        () => service.finishRun(
          projectId,
          run.id,
          original.id,
          original.identityId,
          "completed",
          undefined,
          runnerFor(original).actor,
        ),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );
      assert.throws(
        () => service.claimNextRun(projectId, session.id, runnerFor(original)),
        (error: unknown) => error instanceof DomainError && error.code === "authentication_failed",
      );
      service.finishRun(
        projectId,
        run.id,
        resumed.id,
        resumed.identityId,
        "completed",
        undefined,
        runnerFor(resumed).actor,
      );
    });
  });

  test("keeps the writer fenced until a running cancellation is acknowledged", () => {
    withAce(({ service, collaboration, projectId, advance }) => {
      const agent = collaboration.registerAgent({
        projectId,
        name: "Cancellation runner",
        owner: "Alice",
        client: "Codex",
        branch: "codex/cancellation",
        capabilities: [],
      });
      const session = service.createSession({
        projectId,
        title: "Cancellation fence",
        branch: agent.branch,
        actor: human,
      });
      const first = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "First writer",
        intent: "review",
        actor: human,
      });
      const second = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Second writer",
        intent: "review",
        actor: human,
      });
      const runner = runnerFor(agent);
      service.claimNextRun(projectId, session.id, runner);
      const cancellation = service.cancelRun(projectId, first.id, human);
      assert.equal(cancellation.status, "running");
      assert.ok(cancellation.cancellationRequestedAt);
      const leaseBeforeRecheck = cancellation.leaseExpiresAt;
      advance();
      const rechecked = service.claimNextRun(projectId, session.id, runner);
      assert.equal(rechecked?.id, first.id);
      assert.equal(
        rechecked?.leaseExpiresAt,
        leaseBeforeRecheck,
        "checking the queue again cannot extend a stop-requested writer lease",
      );
      assert.throws(
        () => service.reportRunProgress(
          projectId,
          first.id,
          agent.id,
          agent.identityId,
          runner.actor,
          "Ignoring stop request",
        ),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );
      service.finishRun(
        projectId,
        first.id,
        agent.id,
        agent.identityId,
        "failed",
        "Cancellation acknowledged",
        runner.actor,
      );
      assert.equal(service.claimNextRun(projectId, session.id, runner)?.id, second.id);
    });
  });

  test("opens a fresh linked task when a completed ACE room receives follow-up work", () => {
    withAce(({ service, collaboration, projectId }) => {
      const agent = collaboration.registerAgent({
        projectId,
        name: "Follow-up runner",
        owner: "Alice",
        client: "Codex",
        branch: "codex/follow-up",
        capabilities: [],
      });
      const session = service.createSession({
        projectId,
        title: "Persistent product room",
        branch: agent.branch,
        actor: human,
      });
      const first = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Initial review",
        intent: "review",
        actor: human,
      });
      const runner = runnerFor(agent);
      service.claimNextRun(projectId, session.id, runner);
      service.finishRun(
        projectId,
        first.id,
        agent.id,
        agent.identityId,
        "completed",
        undefined,
        runner.actor,
      );
      assert.throws(
        () => service.updateSessionStatus(projectId, session.id, "completed", human),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );
      const turn = collaboration.beginTurn({
        projectId,
        agentId: agent.id,
        agentKey: agent.agentKey,
      });
      collaboration.completeTask(
        { projectId, agentId: agent.id, agentKey: agent.agentKey, turnId: turn.turn.id },
        session.taskId!,
        "Initial work ready",
      );
      assert.equal(
        service.updateSessionStatus(projectId, session.id, "completed", human).status,
        "completed",
      );
      const followUp = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Address review feedback",
        intent: "review",
        actor: human,
      });
      const reopened = service.getWorkspace(projectId, session.id).session;
      assert.notEqual(reopened.taskId, session.taskId);
      assert.equal(reopened.status, "planning");
      assert.equal(service.claimNextRun(projectId, session.id, runner)?.id, followUp.id);
    });
  });

  test("preserves owner roles during heartbeat-style participant updates", () => {
    withAce(({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Role safety",
        branch: "ace/role-safety",
        actor: human,
      });
      service.joinSession(projectId, session.id, human, "editor", "online");
      const participant = service.getWorkspace(projectId, session.id).participants.find(
        (entry) => entry.actorId === human.id,
      );
      assert.equal(participant?.role, "owner");
    });
  });

  test("serializes terminal commands, agent runs, and sandbox lifecycle operations", async () => {
    const provider = new BlockingCommandProvider();
    await withAceAsync(async ({ service, collaboration, projectId }) => {
      const agent = collaboration.registerAgent({
        projectId,
        name: "Codex sandbox runner",
        owner: "Alice",
        client: "Codex",
        branch: "codex/sandbox-runner",
        capabilities: [],
      });
      const session = service.createSession({
        projectId,
        title: "Serialized sandbox",
        branch: agent.branch,
        actor: human,
      });
      await service.provisionSandbox(projectId, session.id, human);
      const firstCommand = service.executeCommand(projectId, session.id, human, "bun test");
      await provider.commandStarted;
      await assert.rejects(
        () => service.executeCommand(projectId, session.id, human, "bun lint"),
        (error: unknown) => error instanceof DomainError && error.code === "conflict",
      );
      await assert.rejects(
        () => service.stopSandbox(projectId, session.id, human),
        (error: unknown) => error instanceof DomainError && error.code === "conflict",
      );
      const run = service.queueRun({
        projectId,
        sessionId: session.id,
        prompt: "Review while command runs",
        intent: "review",
        actor: human,
      });
      assert.equal(service.claimNextRun(projectId, session.id, runnerFor(agent)), null);
      provider.releaseCommand();
      await firstCommand;
      assert.equal(service.claimNextRun(projectId, session.id, runnerFor(agent))?.id, run.id);
    }, provider);
  });

  test("recovers crashed provisioning and fences a stale provider completion", async () => {
    const provider = new RecoverableProvisionProvider();
    await withAceAsync(async ({ service, projectId, advance }) => {
      const session = service.createSession({
        projectId,
        title: "Provision recovery",
        branch: "ace/provision-recovery",
        actor: human,
      });
      const firstAttempt = service.provisionSandbox(projectId, session.id, human)
        .then(() => null, (error: unknown) => error);
      await provider.firstAttemptStarted;
      advance(5 * 60_000 + 1);
      const pulse = service.getPulse(projectId);
      assert.equal(
        pulse.sessions.find((entry) => entry.id === session.id)?.sandboxStatus,
        "error",
        "normal dashboard polling recovers an expired provisioning lease",
      );
      const secondAttempt = service.provisionSandbox(projectId, session.id, human);
      await provider.secondAttemptStarted;
      provider.rejectFirstAttempt();
      assert.ok(await firstAttempt instanceof DomainError);
      assert.equal(service.getWorkspace(projectId, session.id).session.sandboxStatus, "provisioning");
      await assert.rejects(
        () => service.provisionSandbox(projectId, session.id, human),
        (error: unknown) => error instanceof DomainError && error.code === "invalid_state",
      );
      assert.equal(provider.idempotencyKeys.length, 2);
      provider.releaseSecondAttempt();
      const recovered = await secondAttempt;
      assert.equal(recovered.sandboxStatus, "running");
      assert.equal(provider.idempotencyKeys.length, 2);
      assert.equal(provider.idempotencyKeys[0], `${session.id}:1`);
      assert.equal(provider.idempotencyKeys[1], `${session.id}:1`);
    }, provider);
  });

  test("retains a failed sandbox for cleanup before allowing replacement", async () => {
    const provider = new FailingCommandProvider();
    await withAceAsync(async ({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Sandbox cleanup",
        branch: "ace/sandbox-cleanup",
        actor: human,
      });
      await service.provisionSandbox(projectId, session.id, human);
      await assert.rejects(() => service.executeCommand(projectId, session.id, human, "bun test"));
      const failed = service.getWorkspace(projectId, session.id).session;
      assert.equal(failed.sandboxStatus, "error");
      assert.equal(failed.sandboxId, "sandbox-1");
      await assert.rejects(
        () => service.provisionSandbox(projectId, session.id, human),
        (error: unknown) => error instanceof DomainError && /clean up/i.test(error.message),
      );
      const stopped = await service.stopSandbox(projectId, session.id, human);
      assert.equal(stopped.sandboxStatus, "stopped");
      assert.equal(stopped.previewUrl, null);
      assert.equal((await service.provisionSandbox(projectId, session.id, human)).sandboxStatus, "running");
      assert.deepEqual(provider.idempotencyKeys, [`${session.id}:1`, `${session.id}:2`]);
    }, provider);
  });

  test("retains the original sandbox when stop confirms a different instance", async () => {
    const provider = new MismatchedStopProvider();
    await withAceAsync(async ({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Exact sandbox cleanup",
        branch: "ace/exact-sandbox-cleanup",
        actor: human,
      });
      await service.provisionSandbox(projectId, session.id, human);
      await assert.rejects(
        () => service.stopSandbox(projectId, session.id, human),
        (error: unknown) => error instanceof DomainError && /did not confirm/.test(error.message),
      );
      const retained = service.getWorkspace(projectId, session.id).session;
      assert.equal(retained.sandboxStatus, "error");
      assert.equal(retained.sandboxId, "sandbox-1");
    }, provider);
  });

  test("fails provisioning closed when a provider returns a stopped sandbox", async () => {
    const provider = new StoppedProvisionProvider();
    await withAceAsync(async ({ service, projectId }) => {
      const session = service.createSession({
        projectId,
        title: "Stopped provision",
        branch: "ace/stopped-provision",
        actor: human,
      });
      await assert.rejects(
        () => service.provisionSandbox(projectId, session.id, human),
        (error: unknown) => error instanceof DomainError && /did not confirm/.test(error.message),
      );
      const failed = service.getWorkspace(projectId, session.id).session;
      assert.equal(failed.sandboxStatus, "error");
      assert.equal(failed.sandboxId, null);
      assert.equal(failed.previewUrl, null);
    }, provider);
  });
});

interface AceFixture {
  service: AceService;
  collaboration: CollaborationService;
  projectId: string;
  advance: (milliseconds?: number) => void;
}

function withAce(
  operation: (fixture: AceFixture) => void,
  options: AceServiceOptions = {},
): void {
  const directory = mkdtempSync(join(tmpdir(), "agent-collab-ace-"));
  const databasePath = join(directory, "test.sqlite");
  let now = 1_000;
  const collaborationRepository = new CollaborationRepository(databasePath);
  const collaboration = new CollaborationService(collaborationRepository, { now: () => now });
  const project = collaboration.createProject("ACE test", "https://example.test/repository.git");
  const aceRepository = new AceRepository(databasePath);
  const service = new AceService(aceRepository, new FakeSandboxProvider(), {
    ...options,
    now: () => now,
  });
  try {
    operation({
      service,
      collaboration,
      projectId: project.id,
      advance: (milliseconds = 1) => { now += milliseconds; },
    });
  } finally {
    aceRepository.close();
    collaborationRepository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function withAceAsync(
  operation: (fixture: AceFixture) => Promise<void>,
  provider: SandboxProvider = new FakeSandboxProvider(),
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "agent-collab-ace-"));
  const databasePath = join(directory, "test.sqlite");
  let now = 1_000;
  const collaborationRepository = new CollaborationRepository(databasePath);
  const collaboration = new CollaborationService(collaborationRepository, { now: () => now });
  const project = collaboration.createProject("ACE test", "https://example.test/repository.git");
  const aceRepository = new AceRepository(databasePath);
  const service = new AceService(aceRepository, provider, { now: () => now });
  try {
    await operation({
      service,
      collaboration,
      projectId: project.id,
      advance: (milliseconds = 1) => { now += milliseconds; },
    });
  } finally {
    aceRepository.close();
    collaborationRepository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

class FakeSandboxProvider implements SandboxProvider {
  capabilities(): SandboxCapabilities {
    return {
      provider: "fake-firecracker",
      configured: true,
      isolation: "microvm",
      terminal: true,
      preview: true,
      lifecycle: ["provision", "stop", "execute"],
    };
  }

  provision(_request: ProvisionSandboxRequest): Promise<SandboxInstance> {
    return Promise.resolve({
      id: "sandbox-1",
      status: "running",
      previewUrl: "https://preview.example.test",
      terminalAvailable: true,
      metadata: {},
    });
  }

  execute(request: ExecuteSandboxCommandRequest): Promise<SandboxCommandResult> {
    return Promise.resolve({
      commandId: "command-1",
      stdout: `ran ${request.command} in ${request.cwd}`,
      stderr: "",
      exitCode: 0,
      completed: true,
    });
  }

  stop(sandboxId: string): Promise<SandboxInstance> {
    return Promise.resolve({
      id: sandboxId,
      status: "stopped",
      previewUrl: "https://stale-preview.example.test",
      terminalAvailable: false,
      metadata: {},
    });
  }
}

class StoppedProvisionProvider extends FakeSandboxProvider {
  override provision(): Promise<SandboxInstance> {
    return Promise.resolve({
      id: "sandbox-stopped",
      status: "stopped",
      previewUrl: "https://stale-preview.example.test",
      terminalAvailable: false,
      metadata: {},
    });
  }
}

class BlockingCommandProvider extends FakeSandboxProvider {
  private release!: () => void;
  private readonly releasePromise = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private commandStartedResolve!: () => void;
  readonly commandStarted = new Promise<void>((resolve) => {
    this.commandStartedResolve = resolve;
  });

  override async execute(
    request: ExecuteSandboxCommandRequest,
  ): Promise<SandboxCommandResult> {
    this.commandStartedResolve();
    await this.releasePromise;
    return super.execute(request);
  }

  releaseCommand(): void {
    this.release();
  }
}

class RecoverableProvisionProvider extends FakeSandboxProvider {
  readonly idempotencyKeys: string[] = [];
  private rejectFirst!: () => void;
  private readonly firstAttemptGate = new Promise<void>((_resolve, reject) => {
    this.rejectFirst = () => reject(new DomainError("invalid_state", "first transport lost"));
  });
  private releaseSecond!: () => void;
  private readonly secondAttemptGate = new Promise<void>((resolve) => {
    this.releaseSecond = resolve;
  });
  private firstAttemptResolve!: () => void;
  readonly firstAttemptStarted = new Promise<void>((resolve) => {
    this.firstAttemptResolve = resolve;
  });
  private secondAttemptResolve!: () => void;
  readonly secondAttemptStarted = new Promise<void>((resolve) => {
    this.secondAttemptResolve = resolve;
  });

  override async provision(request: ProvisionSandboxRequest): Promise<SandboxInstance> {
    this.idempotencyKeys.push(request.idempotencyKey);
    if (this.idempotencyKeys.length === 1) {
      this.firstAttemptResolve();
      await this.firstAttemptGate;
    } else if (this.idempotencyKeys.length === 2) {
      this.secondAttemptResolve();
      await this.secondAttemptGate;
    }
    return super.provision(request);
  }

  rejectFirstAttempt(): void {
    this.rejectFirst();
  }

  releaseSecondAttempt(): void {
    this.releaseSecond();
  }
}

class FailingCommandProvider extends FakeSandboxProvider {
  readonly idempotencyKeys: string[] = [];

  override provision(request: ProvisionSandboxRequest): Promise<SandboxInstance> {
    this.idempotencyKeys.push(request.idempotencyKey);
    return super.provision(request);
  }

  override execute(): Promise<SandboxCommandResult> {
    return Promise.reject(new DomainError("invalid_state", "sandbox transport lost"));
  }
}

class MismatchedStopProvider extends FakeSandboxProvider {
  override stop(): Promise<SandboxInstance> {
    return Promise.resolve({
      id: "sandbox-2",
      status: "stopped",
      previewUrl: null,
      terminalAvailable: false,
      metadata: {},
    });
  }
}

function runnerFor(agent: Agent) {
  return {
    agentId: agent.id,
    identityId: agent.identityId,
    client: agent.client,
    branch: agent.branch,
    actor: {
      id: agent.id,
      name: agent.name,
      kind: "agent" as const,
      client: agent.client,
    },
  };
}
