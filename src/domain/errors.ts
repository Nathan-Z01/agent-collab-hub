export type DomainErrorCode =
  | "authentication_failed"
  | "authorization_failed"
  | "branch_in_use"
  | "conflict"
  | "invalid_state"
  | "not_found"
  | "turn_required"
  | "validation_error";

export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "DomainError";
  }
}
