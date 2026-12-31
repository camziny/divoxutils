import { NextRequest, NextResponse } from "next/server";
import { type UserByClerkIdDeps, handleUserByClerkIdApi } from "@/server/userByClerkIdApi";

type RouteDeps = {
  deps: UserByClerkIdDeps;
};

export function createUserByClerkIdRouteHandlers(routeDeps: RouteDeps) {
  async function run(method: string, request: NextRequest, clerkUserId?: string) {
    const result = await handleUserByClerkIdApi(
      {
        method,
        clerkUserId: clerkUserId ?? null,
      },
      routeDeps.deps
    );

    if (result.bodyType === "text") {
      const response = new NextResponse(result.body, { status: result.status });
      if (result.headers) {
        Object.entries(result.headers).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
      }
      return response;
    }

    const response = NextResponse.json(result.body, { status: result.status });
    if (result.headers) {
      Object.entries(result.headers).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
    }
    return response;
  }

  return {
    GET: async (
      request: NextRequest,
      context: { params: { clerkUserId?: string } | Promise<{ clerkUserId?: string }> }
    ) => {
      const params = await context.params;
      return run("GET", request, params.clerkUserId);
    },
    POST: async (
      request: NextRequest,
      context: { params: { clerkUserId?: string } | Promise<{ clerkUserId?: string }> }
    ) => {
      const params = await context.params;
      return run("POST", request, params.clerkUserId);
    },
  };
}
