import * as userController from "@/server/services/userService";
import { clerkClient } from "@clerk/nextjs/server";
import { createUserByClerkIdRouteHandlers } from "@/server/api/userByClerkIdRouteHandlers";

const handlers = createUserByClerkIdRouteHandlers({
  deps: {
    getUserByClerkUserId: userController.getPublicUserByClerkUserId,
    getClerkUsername: async (clerkUserId: string) => {
      const client = await clerkClient();
      const clerkUser = await client.users.getUser(clerkUserId);
      return clerkUser.username ?? null;
    },
  },
});

export const GET = handlers.GET;
export const POST = handlers.POST;
