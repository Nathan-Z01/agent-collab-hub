import { DomainError } from "./errors.js";

const RESOURCE_TYPES = new Set(["path", "component", "api", "db"]);

export function normalizeResource(resource: string): string {
  const trimmed = resource.trim().replaceAll("\\", "/");
  const separatorIndex = trimmed.indexOf(":");

  if (separatorIndex <= 0) {
    throw new DomainError(
      "validation_error",
      `Resource '${resource}' must start with path:, component:, api:, or db:.`,
    );
  }

  const type = trimmed.slice(0, separatorIndex).toLowerCase();
  if (!RESOURCE_TYPES.has(type)) {
    throw new DomainError("validation_error", `Unsupported resource type '${type}'.`);
  }

  let value = trimmed.slice(separatorIndex + 1).replace(/^\.\//, "");
  value = value.replace(/\/{2,}/g, "/").replace(/\/$/, "");

  if (!value || value.startsWith("/") || value.split("/").includes("..")) {
    throw new DomainError(
      "validation_error",
      `Resource '${resource}' must use a non-empty, project-relative value.`,
    );
  }

  return `${type}:${value}`;
}

export function resourcesOverlap(left: string, right: string): boolean {
  const [leftType, leftValue] = splitResource(normalizeResource(left));
  const [rightType, rightValue] = splitResource(normalizeResource(right));

  if (leftType !== rightType) {
    return false;
  }

  const leftScope = staticScope(leftValue);
  const rightScope = staticScope(rightValue);

  if (!leftScope || !rightScope) {
    return true;
  }

  return (
    leftScope === rightScope ||
    leftScope.startsWith(`${rightScope}/`) ||
    rightScope.startsWith(`${leftScope}/`)
  );
}

function splitResource(resource: string): [string, string] {
  const separatorIndex = resource.indexOf(":");
  return [resource.slice(0, separatorIndex), resource.slice(separatorIndex + 1)];
}

function staticScope(value: string): string {
  const wildcardIndex = value.search(/[?*\[]/);
  const withoutWildcard = wildcardIndex === -1 ? value : value.slice(0, wildcardIndex);
  return withoutWildcard.replace(/\/$/, "");
}
