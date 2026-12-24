import type { DraftData } from "@/app/draft/_lib/types";

export function getMaxSelectableTeamSize(playersCount: number): number {
  return Math.min(8, Math.floor(playersCount / 2));
}

export function isTeamSizeSelectable(teamSize: number, playersCount: number): boolean {
  return teamSize <= getMaxSelectableTeamSize(playersCount);
}

export function toUserSettingsError(error: unknown): string {
  const fallback = "Unable to update draft settings.";
  if (!(error instanceof Error)) return fallback;
  const msg = error.message.trim();
  if (!msg) return fallback;
  const needAtLeastMatch = msg.match(/Need at least \d+ players for \d+v\d+/i);
  if (needAtLeastMatch?.[0]) {
    return `${needAtLeastMatch[0]}. Reduce team size or add players.`;
  }
  return msg;
}

export function getFightSetupMaxViewFightIndex({
  allowCurrentFightView,
  canRecordFight,
  canEditClasses,
  fightsLength,
}: {
  allowCurrentFightView: boolean;
  canRecordFight: boolean;
  canEditClasses: boolean;
  fightsLength: number;
}): number {
  if (allowCurrentFightView) return fightsLength;
  if (canRecordFight || canEditClasses) return fightsLength;
  return Math.max(0, fightsLength - 1);
}

export function getRandomTeamsSummary({
  teamSize,
  players,
}: {
  teamSize: number;
  players: readonly unknown[];
}): string {
  const sittingOut = Math.max(0, players.length - teamSize * 2);
  const sitOutText =
    sittingOut === 0
      ? ""
      : sittingOut === 1
        ? " The lowest roll sits out."
        : ` The lowest ${sittingOut} rolls sit out.`;
  return `High rolls vs low rolls.${sitOutText}`;
}

export function getEditableTeams({
  draft,
  discordUserId,
  isCreator,
}: {
  draft: Pick<DraftData, "teamFormation" | "team1CaptainId" | "team2CaptainId">;
  discordUserId?: string;
  isCreator: boolean;
}): readonly (1 | 2)[] {
  if (isCreator && draft.teamFormation === "random") return [1, 2];
  if (!discordUserId) return [];
  if (discordUserId === draft.team1CaptainId) return [1];
  if (discordUserId === draft.team2CaptainId) return [2];
  return [];
}

export function canUndoRandomTeams(
  draft: Pick<
    DraftData,
    "status" | "gameStarted" | "team1Realm" | "team2Realm" | "bans"
  >
): boolean {
  const isUndoablePhase =
    draft.status === "realm_pick" ||
    draft.status === "banning" ||
    (draft.status === "complete" && !draft.gameStarted);
  return (
    isUndoablePhase &&
    (!!draft.team1Realm ||
      !!draft.team2Realm ||
      draft.bans.some((ban) => ban.source === "captain"))
  );
}
