import { NextRequest, NextResponse } from "next/server";
import { type CharacterByIdDeps, handleCharacterByIdApi } from "@/server/characterByIdApi";

type RouteDeps = {
  deps: CharacterByIdDeps;
};

export function createCharacterByIdRouteHandlers(routeDeps: RouteDeps) {
  async function run(
    method: string,
    context: { params: { id?: string } | Promise<{ id?: string }> }
  ) {
    const params = await context.params;
    const idRaw = typeof params.id === "string" ? params.id : null;

    const result = await handleCharacterByIdApi(
      {
        method,
        idRaw,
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
      _request: NextRequest,
      context: { params: { id?: string } | Promise<{ id?: string }> }
    ) => run("GET", context),
    POST: async (
      _request: NextRequest,
      context: { params: { id?: string } | Promise<{ id?: string }> }
    ) => run("POST", context),
  };
}
