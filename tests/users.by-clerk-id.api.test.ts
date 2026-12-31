import test from "node:test";
import assert from "node:assert/strict";
import { createUserByClerkIdHandler } from "../src/server/userByClerkIdPagesHandler";

function createMockResponse() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, unknown>,
    body: undefined as unknown,
    setHeader(key: string, value: unknown) {
      this.headers[key] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    end(payload?: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function createMockRequest(options?: {
  method?: string;
  query?: Record<string, unknown>;
  body?: unknown;
}) {
  return {
    method: options?.method ?? "GET",
    query: options?.query ?? {},
    body: options?.body ?? {},
    headers: {},
  } as any;
}

test("users/[clerkUserId] GET returns user with clerk username", async () => {
  const handler = createUserByClerkIdHandler({
    getUserByClerkUserId: async () => ({ id: 1, clerkUserId: "user_1", name: "Cam" }),
    getClerkUsername: async () => "camz",
  });
  const req = createMockRequest({
    method: "GET",
    query: { clerkUserId: "user_1" },
  });
  const res = createMockResponse();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    id: 1,
    clerkUserId: "user_1",
    name: "Cam",
    username: "camz",
  });
});

test("users/[clerkUserId] GET returns 404 when user missing", async () => {
  const handler = createUserByClerkIdHandler({
    getUserByClerkUserId: async () => null,
    getClerkUsername: async () => null,
  });
  const req = createMockRequest({
    method: "GET",
    query: { clerkUserId: "missing" },
  });
  const res = createMockResponse();

  await handler(req, res);

  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.body, { message: "User not found" });
});

test("users/[clerkUserId] rejects unsupported methods", async () => {
  const handler = createUserByClerkIdHandler({
    getUserByClerkUserId: async () => null,
    getClerkUsername: async () => null,
  });
  const req = createMockRequest({
    method: "POST",
    query: { clerkUserId: "user_1" },
  });
  const res = createMockResponse();

  await handler(req, res);

  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, "GET");
});
