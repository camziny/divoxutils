"use client";

import { useMutation, useQuery } from "convex/react";
import { api } from "../../../../../convex/_generated/api";
import { useState, useEffect, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import DraftClient from "@/app/draft/[id]/_components/DraftClient";

const DUMMY_NAMES = [
  "divox",
  "xuu",
  "dwal",
  "tom",
  "patar",
  "barbarianz",
  "farmacist",
  "saki",
  "venise",
  "torm",
  "ox",
  "fou",
  "lew",
  "reza",
  "hax",
  "triq",
  "vuu",
  "kwel",
];

export default function DraftTestPageClient() {
  const createDraft = useMutation(api.drafts.createDraft);
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [lobbySize, setLobbySize] = useState(7);

  const [draftState, setDraftState] = useState<{
    shortId: string;
    playerTokens: { discordUserId: string; token: string }[];
  } | null>(null);
  const [activeToken, setActiveToken] = useState<string | undefined>();
  const [manualOverride, setManualOverride] = useState(false);

  const draft = useQuery(
    api.drafts.getDraft,
    draftState ? { shortId: draftState.shortId } : "skip"
  );

  const tokenMap = useMemo(() => {
    if (!draftState) return new Map<string, string>();
    return new Map(
      draftState.playerTokens.map((pt) => [pt.discordUserId, pt.token])
    );
  }, [draftState]);

  const nameForToken = useMemo(() => {
    if (!draftState) return new Map<string, string>();
    const map = new Map<string, string>();
    draftState.playerTokens.forEach((pt, i) => {
      map.set(pt.token, DUMMY_NAMES[i] || `Player ${i + 1}`);
    });
    return map;
  }, [draftState]);

  const currentActorId = useMemo(() => {
    if (!draft) return undefined;
    if (draft.status === "setup") return draft.createdBy;
    if (draft.status === "coin_flip") return draft.coinFlipWinnerId ?? draft.createdBy;
    if (draft.status === "realm_pick") {
      const t1Has = !!draft.team1Realm;
      const t2Has = !!draft.team2Realm;
      let team: number;
      if (!t1Has && !t2Has) {
        team = draft.firstRealmPickTeam ?? 1;
      } else {
        team = draft.firstRealmPickTeam === 1 ? 2 : 1;
      }
      return team === 1 ? draft.team1CaptainId : draft.team2CaptainId;
    }
    if (draft.status === "banning" && draft.banSequence && draft.currentBanIndex !== undefined) {
      const team = draft.banSequence[draft.currentBanIndex];
      return team === 1 ? draft.team1CaptainId : draft.team2CaptainId;
    }
    if (draft.status === "drafting" && draft.pickSequence && draft.currentPickIndex !== undefined) {
      const team = draft.pickSequence[draft.currentPickIndex];
      return team === 1 ? draft.team1CaptainId : draft.team2CaptainId;
    }
    if (draft.status === "complete" || draft.status === "cancelled") {
      return draft.createdBy;
    }
    return undefined;
  }, [draft]);

  useEffect(() => {
    if (manualOverride || !currentActorId || !tokenMap.has(currentActorId)) return;
    const targetToken = tokenMap.get(currentActorId);
    if (targetToken && targetToken !== activeToken) {
      setActiveToken(targetToken);
    }
  }, [currentActorId, manualOverride, tokenMap, activeToken]);

  const handleSimulate = async () => {
    setCreateError(null);
    setIsCreating(true);
    try {
      const players = DUMMY_NAMES.slice(0, lobbySize).map((name, i) => ({
        discordUserId: `player_${i}`,
        displayName: name,
        avatarUrl:
          i % 3 === 0
            ? undefined
            : `https://cdn.discordapp.com/embed/avatars/${i % 5}.png`,
      }));

      const result = await createDraft({
        discordGuildId: "test-guild",
        discordChannelId: "test-channel",
        createdBy: "player_0",
        players,
      });

      const creatorToken = result.playerTokens.find(
        (p) => p.discordUserId === "player_0"
      )?.token;

      setDraftState({
        shortId: result.shortId,
        playerTokens: result.playerTokens,
      });
      setActiveToken(creatorToken);
      setManualOverride(false);
    } catch (error: any) {
      console.error("Failed to create test draft:", error);
      const message =
        typeof error?.message === "string" && error.message.trim().length > 0
          ? error.message
          : "Failed to create test draft.";
      setCreateError(message);
    } finally {
      setIsCreating(false);
    }
  };

  const currentViewName = activeToken
    ? nameForToken.get(activeToken) ?? "Unknown"
    : "Spectator";

  if (draftState) {
    return (
      <div className="bg-gray-900 min-h-screen text-gray-300">
        <div className="border-b border-gray-800 bg-gray-900/80 backdrop-blur-sm sticky top-0 z-50">
          <div className="mx-auto max-w-5xl px-4 py-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <span className="text-[11px] uppercase tracking-wider text-gray-600 font-medium shrink-0">
                Viewing as
              </span>
              <span className="text-sm font-medium text-white">
                {currentViewName}
              </span>
              {!manualOverride && (
                <span className="text-[10px] text-indigo-400/60 uppercase tracking-wider">
                  auto
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {manualOverride && (
                <button
                  onClick={() => setManualOverride(false)}
                  className="text-[10px] text-indigo-400 hover:text-indigo-300 transition-colors"
                >
                  Resume auto
                </button>
              )}
              <div className="flex flex-wrap gap-0.5">
                {draftState.playerTokens.map((pt, i) => {
                  const name = DUMMY_NAMES[i] || `P${i + 1}`;
                  const isActive = pt.token === activeToken;
                  return (
                    <button
                      key={pt.discordUserId}
                      onClick={() => {
                        setActiveToken(pt.token);
                        setManualOverride(true);
                      }}
                      className={cn(
                        "px-2 py-0.5 rounded text-[10px] font-medium transition-all",
                        isActive
                          ? "bg-indigo-600 text-white"
                          : "text-gray-600 hover:text-gray-400 hover:bg-gray-800"
                      )}
                      title={name}
                    >
                      {name}
                    </button>
                  );
                })}
                <button
                  onClick={() => {
                    setActiveToken(undefined);
                    setManualOverride(true);
                  }}
                  className={cn(
                    "px-2 py-0.5 rounded text-[10px] font-medium transition-all",
                    activeToken === undefined
                      ? "bg-gray-700 text-white"
                      : "text-gray-600 hover:text-gray-400 hover:bg-gray-800"
                  )}
                >
                  Spec
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="mx-auto max-w-5xl px-4 py-8 space-y-6">
          <DraftClient
            shortId={draftState.shortId}
            token={activeToken}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="bg-gray-900 min-h-screen text-gray-300 flex items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-6 text-center">
        <h1 className="text-2xl font-bold text-white">Test Draft</h1>
        <div className="space-y-2">
          <p className="text-sm text-gray-300">Number of players</p>
          <div className="grid grid-cols-3 rounded-md border border-gray-600 bg-gray-800/60 p-1">
            {[7, 10, 16].map((size) => (
              <button
                key={size}
                type="button"
                aria-pressed={lobbySize === size}
                onClick={() => setLobbySize(size)}
                className={cn(
                  "rounded px-2 py-2 text-sm transition-colors",
                  lobbySize === size
                    ? "bg-gray-600 text-white"
                    : "text-gray-300 hover:text-white"
                )}
              >
                {size}
              </button>
            ))}
          </div>
        </div>
        <Button
          onClick={handleSimulate}
          disabled={isCreating}
          variant="primary"
          size="lg"
          className="w-full"
        >
          {isCreating ? "Creating..." : "Create Draft"}
        </Button>
        {createError && (
          <div className="rounded-md border border-red-700/40 bg-red-900/20 px-3 py-2 text-left text-xs text-red-300">
            {createError}
          </div>
        )}
      </div>
    </div>
  );
}
