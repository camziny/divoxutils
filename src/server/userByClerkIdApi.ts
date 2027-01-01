type UserByClerkIdDeps = {
  getUserByClerkUserId: (clerkUserId: string) => Promise<any>;
  getClerkUsername: (clerkUserId: string) => Promise<string | null>;
};

type UserByClerkIdInput = {
  method: string;
  clerkUserId: string | null;
};

type UserByClerkIdApiResult =
  | { status: number; headers?: Record<string, string>; bodyType: "json"; body: unknown }
  | { status: number; headers?: Record<string, string>; bodyType: "text"; body: string };

export async function handleUserByClerkIdApi(
  input: UserByClerkIdInput,
  deps: UserByClerkIdDeps
): Promise<UserByClerkIdApiResult> {
  switch (input.method) {
    case "GET":
      try {
        const user = await deps.getUserByClerkUserId(input.clerkUserId as string);
        if (!user) {
          return { status: 404, bodyType: "json", body: { message: "User not found" } };
        }
        const username = await deps.getClerkUsername(input.clerkUserId as string);
        return {
          status: 200,
          bodyType: "json",
          body: {
            ...user,
            username,
          },
        };
      } catch (error) {
        if (error instanceof Error) {
          return { status: 500, bodyType: "json", body: { message: error.message } };
        }
        return {
          status: 500,
          bodyType: "json",
          body: { message: "An unknown error occurred" },
        };
      }
    default:
      return {
        status: 405,
        headers: { Allow: "GET" },
        bodyType: "text",
        body: `Method ${input.method} Not Allowed`,
      };
  }
}

export type { UserByClerkIdDeps };
