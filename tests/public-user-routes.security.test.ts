import assert from "node:assert/strict";
import test from "node:test";
import prisma from "../prisma/prismaClient";
import * as characterByIdRoute from "../src/app/api/characters/[id]/route";
import * as userByClerkIdRoute from "../src/app/api/users/[clerkUserId]/route";
import { createDeleteUserByClerkUserIdRouteHandlers } from "../src/server/deleteUserByClerkUserIdRouteHandlers";
import * as userService from "../src/server/services/userService";

const PUBLIC_USER_FIELDS = ["clerkUserId", "id", "name", "supporterTier"];
const PUBLIC_CHARACTER_LINK_FIELDS = ["character", "characterId", "clerkUserId"];

test("public user and character routes expose no write methods", () => {
  for (const route of [userByClerkIdRoute, characterByIdRoute]) {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      assert.equal(method in route, false, `${method} must not be exported`);
    }
  }
});

test("public user lookups select only public fields and skip hidden profiles", async (t) => {
  const queries: any[] = [];
  const originalFindMany = prisma.user.findMany;
  const originalFindFirst = prisma.user.findFirst;
  t.after(() => {
    (prisma.user as any).findMany = originalFindMany;
    (prisma.user as any).findFirst = originalFindFirst;
  });
  (prisma.user as any).findMany = async (args: any) => {
    queries.push(args);
    return [];
  };
  (prisma.user as any).findFirst = async (args: any) => {
    queries.push(args);
    return null;
  };

  await userService.getUsers();
  await userService.getUserByName("a");
  await userService.getUsersByPartialName("a");
  await userService.getUserByCharacterName("a");
  await userService.getPublicUserByClerkUserId("u_1");

  assert.equal(queries.length, 5);
  for (const query of queries) {
    assert.equal(query.where.hideProfile, false);
    assert.equal(query.include, undefined);
    const { characters, ...userFields } = query.select;
    assert.deepEqual(Object.keys(userFields).sort(), PUBLIC_USER_FIELDS);
    for (const field of Object.keys(characters?.select ?? {})) {
      assert.ok(PUBLIC_CHARACTER_LINK_FIELDS.includes(field), `${field} must not be selected`);
    }
  }
});

test("public user lookup does not expose database errors", async (t) => {
  const originalFindFirst = prisma.user.findFirst;
  t.after(() => {
    (prisma.user as any).findFirst = originalFindFirst;
  });
  (prisma.user as any).findFirst = async () => {
    throw new Error("database host details");
  };

  await assert.rejects(userService.getPublicUserByClerkUserId("u_1"), {
    message: "An unexpected error occurred.",
  });
});

test("account deletion still finds and deletes hidden users", async (t) => {
  const originalFindUnique = prisma.user.findUnique;
  const originalDelete = prisma.user.delete;
  t.after(() => {
    (prisma.user as any).findUnique = originalFindUnique;
    (prisma.user as any).delete = originalDelete;
  });
  const hiddenUser = { id: 1, clerkUserId: "u_hidden", hideProfile: true };
  const matches = (where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([key, value]) => hiddenUser[key as keyof typeof hiddenUser] === value
    );
  const deleted: string[] = [];
  (prisma.user as any).findUnique = async ({ where }: any) =>
    matches(where) ? hiddenUser : null;
  (prisma.user as any).delete = async ({ where }: any) => {
    deleted.push(where.clerkUserId);
    return hiddenUser;
  };

  const handlers = createDeleteUserByClerkUserIdRouteHandlers({
    apiSecret: "test-key",
    deps: {
      getUserByClerkUserId: userService.getUserByClerkUserId,
      deleteUserByClerkUserId: userService.deleteUserByClerkUserId,
    },
  });
  const response = await handlers.DELETE(
    new Request("http://localhost/api/delete/user/u_hidden", {
      method: "DELETE",
      headers: { "x-api-key": "test-key" },
    }) as any,
    { params: { clerkUserId: "u_hidden" } }
  );

  assert.equal(response.ok, true);
  assert.deepEqual(deleted, ["u_hidden"]);
});
