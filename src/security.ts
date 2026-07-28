import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function createAgentKey(): string {
  return randomBytes(32).toString("base64url");
}

export function hashAgentKey(agentKey: string): string {
  return createHash("sha256").update(agentKey, "utf8").digest("hex");
}

export function agentKeysMatch(agentKey: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashAgentKey(agentKey), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
