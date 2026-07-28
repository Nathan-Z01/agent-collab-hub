export type LogLevel = "info" | "warn" | "error";

export function log(level: LogLevel, message: string, context: Record<string, unknown> = {}): void {
  process.stderr.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...context })}\n`,
  );
}
