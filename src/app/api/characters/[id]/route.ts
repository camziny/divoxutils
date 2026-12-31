import * as characterController from "@/server/services/characterService";
import { createCharacterByIdRouteHandlers } from "@/server/api/characterByIdRouteHandlers";

const handlers = createCharacterByIdRouteHandlers({
  deps: {
    getCharacterById: characterController.getCharacterById,
  },
});

export const GET = handlers.GET;
export const POST = handlers.POST;
