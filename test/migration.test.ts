import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { CollaborationRepository } from "../src/storage/collaboration-repository.js";

test("migrates legacy agent sessions into reconnectable persistent identities", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-collab-migration-"));
  const databasePath = join(directory, "legacy.sqlite");
  const legacyKeyHash = "legacy-agent-key-hash";
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repository_url TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE agents (
      id TEXT PRIMARY KEY,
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
  `);
  database
    .prepare("INSERT INTO projects VALUES (?, ?, NULL, ?)")
    .run("project-1", "Legacy project", 1_000);
  database
    .prepare(
      `INSERT INTO agents VALUES (
         ?, ?, ?, ?, ?, NULL, ?, NULL, ?, 'active', ?, ?, ?
       )`,
    )
    .run(
      "legacy-agent-1",
      "project-1",
      "legacy-agent",
      "Alice",
      "Codex",
      "agent/alice/legacy",
      JSON.stringify(["backend"]),
      legacyKeyHash,
      2_000,
      1_000,
    );
  database.close();

  const repository = new CollaborationRepository(databasePath);
  try {
    const agent = repository.getAgent("project-1", "legacy-agent-1");
    assert.equal(agent.identityId, "legacy-agent-1");
    assert.equal(
      repository.getIdentityKeyHash("project-1", agent.identityId),
      legacyKeyHash,
    );
    assert.equal(repository.getProjectState("project-1", 3_000).identities.length, 1);
  } finally {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
