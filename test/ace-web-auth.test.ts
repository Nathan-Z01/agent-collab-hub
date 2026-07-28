import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { NextFunction, Request, Response } from "express";

import { AceWebAuth } from "../src/ace/web-auth.js";

describe("ACE browser authentication", () => {
  test("exchanges the server token for HttpOnly cookies and enforces CSRF", () => {
    const auth = new AceWebAuth("a-secure-shared-token-value");
    const loginResponse = responseMock();
    auth.login(
      requestMock({
        method: "POST",
        body: { token: "a-secure-shared-token-value" },
        secure: true,
      }),
      loginResponse.response,
    );
    assert.equal(loginResponse.statusCode, 200);
    const setCookies = loginResponse.headers["set-cookie"] as string[];
    assert.ok(setCookies[0]?.includes("HttpOnly"));
    assert.ok(setCookies.every((cookie) => cookie.includes("SameSite=Strict")));
    assert.ok(setCookies.every((cookie) => cookie.includes("; Secure")));

    const session = cookiePair(setCookies[0]);
    const csrf = cookiePair(setCookies[1]);
    let continued = false;
    auth.requireAuth(
      requestMock({ method: "POST", headers: { cookie: `${session}; ${csrf}` } }),
      responseMock().response,
      (() => { continued = true; }) as NextFunction,
    );
    assert.equal(continued, false, "mutations without the CSRF header are rejected");

    const accepted = responseMock();
    auth.requireAuth(
      requestMock({
        method: "POST",
        headers: {
          cookie: `${session}; ${csrf}`,
          "x-ace-csrf": csrf.slice(csrf.indexOf("=") + 1),
        },
      }),
      accepted.response,
      (() => { continued = true; }) as NextFunction,
    );
    assert.equal(continued, true);
    assert.equal(accepted.statusCode, 200);
    const authorizedRequest = requestMock({
      method: "GET",
      headers: { cookie: `${session}; ${csrf}` },
    });
    assert.equal(auth.isAuthorized(authorizedRequest), true);
    auth.logout(authorizedRequest, responseMock().response);
    assert.equal(auth.isAuthorized(authorizedRequest), false, "logout invalidates live streams");
  });

  test("rejects an invalid login token and permits bearer-authenticated API clients", () => {
    const token = "a-secure-shared-token-value";
    const auth = new AceWebAuth(token);
    const rejected = responseMock();
    auth.login(
      requestMock({ method: "POST", body: { token: "wrong" } }),
      rejected.response,
    );
    assert.equal(rejected.statusCode, 401);

    let continued = false;
    auth.requireAuth(
      requestMock({ method: "POST", headers: { authorization: `Bearer ${token}` } }),
      responseMock().response,
      (() => { continued = true; }) as NextFunction,
    );
    assert.equal(continued, true);
  });
});

interface RequestOptions {
  method: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  secure?: boolean;
}

function requestMock(options: RequestOptions): Request {
  return {
    method: options.method,
    body: options.body ?? {},
    headers: options.headers ?? {},
    secure: options.secure ?? false,
  } as unknown as Request;
}

function responseMock(): {
  response: Response;
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: unknown;
} {
  const state = {
    statusCode: 200,
    headers: {} as Record<string, string | string[]>,
    body: undefined as unknown,
  };
  const response = {
    status(code: number) {
      state.statusCode = code;
      return response;
    },
    setHeader(name: string, value: string | string[]) {
      state.headers[name.toLowerCase()] = value;
      return response;
    },
    json(body: unknown) {
      state.body = body;
      return response;
    },
  } as unknown as Response;
  return {
    response,
    get statusCode() { return state.statusCode; },
    headers: state.headers,
    get body() { return state.body; },
  };
}

function cookiePair(header: string | undefined): string {
  assert.ok(header);
  return header.split(";", 1)[0] ?? "";
}
