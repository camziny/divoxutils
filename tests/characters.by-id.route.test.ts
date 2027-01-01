import test from "node:test";
import assert from "node:assert/strict";
import { createCharacterByIdRouteHandlers } from "../src/server/characterByIdRouteHandlers";

test("characters by id GET returns 400 for invalid id", async () => {
  const handlers = createCharacterByIdRouteHandlers({
    deps: {
      getCharacterById: async () => null,
    },
  });

  const response = await handlers.GET(new Request("http://localhost") as any, {
    params: { id: "abc" },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    message: "Character ID must be a positive integer.",
  });
});

test("characters by id GET returns 404 when missing", async () => {
  const handlers = createCharacterByIdRouteHandlers({
    deps: {
      getCharacterById: async () => null,
    },
  });

  const response = await handlers.GET(new Request("http://localhost") as any, {
    params: { id: "4" },
  });

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { message: "Character not found." });
});

test("characters by id POST returns 405 with allow header", async () => {
  const handlers = createCharacterByIdRouteHandlers({
    deps: {
      getCharacterById: async () => null,
    },
  });

  const response = await handlers.POST(
    new Request("http://localhost", { method: "POST" }) as any,
    {
      params: { id: "4" },
    }
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "GET");
});
