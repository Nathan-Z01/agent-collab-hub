import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

interface WebSession {
  csrfToken: string;
  expiresAt: number;
}

export class AceWebAuth {
  private readonly sessions = new Map<string, WebSession>();
  private readonly sessionTtlSeconds = 12 * 60 * 60;

  constructor(private readonly serverToken: string | null) {}

  login = (request: Request, response: Response): void => {
    const body = isObject(request.body) ? request.body : {};
    const authorization = request.headers.authorization;
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const supplied = typeof body.token === "string" ? body.token : bearer;
    if (this.serverToken && !safeTextEqual(supplied, this.serverToken)) {
      response.status(401).json({
        error: { code: "authentication_failed", message: "The server token is invalid." },
      });
      return;
    }

    this.removeExpiredSessions();
    const sessionId = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    this.sessions.set(sessionId, {
      csrfToken,
      expiresAt: Date.now() + this.sessionTtlSeconds * 1000,
    });
    const secure = this.secureAttribute(request);
    response.setHeader("Set-Cookie", [
      `ace_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${this.sessionTtlSeconds}${secure}`,
      `ace_csrf=${csrfToken}; SameSite=Strict; Path=/; Max-Age=${this.sessionTtlSeconds}${secure}`,
    ]);
    response.json({ data: { authenticated: true, csrfToken } });
  };

  logout = (request: Request, response: Response): void => {
    const cookies = parseCookies(request.headers.cookie);
    const sessionId = cookies.ace_session;
    if (sessionId) {
      this.sessions.delete(sessionId);
    }
    const secure = this.secureAttribute(request);
    response.setHeader("Set-Cookie", [
      `ace_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
      `ace_csrf=; SameSite=Strict; Path=/; Max-Age=0${secure}`,
    ]);
    response.json({ data: { authenticated: false } });
  };

  isAuthorized(request: Request): boolean {
    if (!this.serverToken) {
      return true;
    }
    const authorization = request.headers.authorization;
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (bearer && safeTextEqual(bearer, this.serverToken)) {
      return true;
    }
    const sessionId = parseCookies(request.headers.cookie).ace_session;
    const webSession = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!webSession || webSession.expiresAt <= Date.now()) {
      if (sessionId) {
        this.sessions.delete(sessionId);
      }
      return false;
    }
    return true;
  }

  requireAuth = (request: Request, response: Response, next: NextFunction): void => {
    if (!this.serverToken) {
      next();
      return;
    }

    const authorization = request.headers.authorization;
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (bearer && safeTextEqual(bearer, this.serverToken)) {
      next();
      return;
    }

    const cookies = parseCookies(request.headers.cookie);
    const sessionId = cookies.ace_session;
    const webSession = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!webSession || webSession.expiresAt <= Date.now()) {
      if (sessionId) {
        this.sessions.delete(sessionId);
      }
      response.status(401).json({
        error: { code: "authentication_failed", message: "Sign in to the ACE workspace." },
      });
      return;
    }

    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const suppliedCsrf = request.headers["x-ace-csrf"];
      const csrf = Array.isArray(suppliedCsrf) ? suppliedCsrf[0] : suppliedCsrf;
      if (
        !csrf ||
        cookies.ace_csrf !== csrf ||
        !safeTextEqual(csrf, webSession.csrfToken)
      ) {
        response.status(403).json({
          error: { code: "authorization_failed", message: "ACE CSRF check failed." },
        });
        return;
      }
    }

    webSession.expiresAt = Date.now() + this.sessionTtlSeconds * 1000;
    next();
  };

  private removeExpiredSessions(): void {
    const now = Date.now();
    for (const [sessionId, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(sessionId);
      }
    }
  }

  private secureAttribute(request: Request): string {
    return request.secure ? "; Secure" : "";
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of header?.split(";") ?? []) {
    const separator = part.indexOf("=");
    if (separator < 1) {
      continue;
    }
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

function safeTextEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
