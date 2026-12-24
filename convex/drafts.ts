import {
  query,
  mutation,
  action,
  internalQuery,
  internalMutation,
  MutationCtx,
  QueryCtx,
} from "./_generated/server";
import { v } from "convex/values";
import {
  classesByRealm,
  allClasses,
  REALMS,
  toCanonicalDraftClassName,
} from "./constants";
import { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { sanitizeAvatarUrl } from "./avatarHosts";
import { rollTeams } from "./randomTeams";
import { teamFormationValidator, teamNumber } from "./schema";

function generateShortId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

function generateToken(): string {
  return crypto.randomUUID() + crypto.randomUUID().slice(0, 12);
}

async function recordKnownPlayer(
  ctx: MutationCtx,
  args: {
    discordGuildId: string;
    discordUserId: string;
    displayName: string;
    avatarUrl?: string;
  }
): Promise<void> {
  const existing = await ctx.db
    .query("knownPlayers")
    .withIndex("by_guild_and_user", (q) =>
      q
        .eq("discordGuildId", args.discordGuildId)
        .eq("discordUserId", args.discordUserId)
    )
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      displayName: args.displayName,
      ...(args.avatarUrl !== undefined ? { avatarUrl: args.avatarUrl } : {}),
      lastSeenAt: Date.now(),
    });
  } else {
    await ctx.db.insert("knownPlayers", {
      discordGuildId: args.discordGuildId,
      discordUserId: args.discordUserId,
      displayName: args.displayName,
      avatarUrl: args.avatarUrl,
      lastSeenAt: Date.now(),
    });
  }
}

function generatePickSequence(
  teamSize: number,
  firstPickTeam: 1 | 2,
  mode: "snake" | "alternating" = "alternating"
): (1 | 2)[] {
  const totalPicks = (teamSize - 1) * 2;
  const secondPickTeam: 1 | 2 = firstPickTeam === 1 ? 2 : 1;
  const sequence: (1 | 2)[] = [];

  if (mode === "alternating") {
    let currentTeam: 1 | 2 = firstPickTeam;
    while (sequence.length < totalPicks) {
      sequence.push(currentTeam);
      currentTeam = currentTeam === 1 ? 2 : 1;
    }
    return sequence;
  }

  sequence.push(firstPickTeam);
  if (sequence.length < totalPicks) sequence.push(secondPickTeam);
  if (sequence.length < totalPicks) sequence.push(secondPickTeam);

  let currentTeam: 1 | 2 = firstPickTeam;
  while (sequence.length < totalPicks) {
    sequence.push(currentTeam);
    currentTeam = currentTeam === 1 ? 2 : 1;
  }

  return sequence;
}

const MAX_FIGHTS = 5;
const REQUIRED_WINS = 3;
const DEFAULT_BANS_PER_CAPTAIN_TRADITIONAL = 0;
const DEFAULT_BANS_PER_CAPTAIN_PVP = 2;
const MIN_BANS_PER_CAPTAIN = 0;
const MAX_BANS_PER_CAPTAIN = 5;
const STALE_DRAFT_NO_PROGRESS_MS = 30 * 60 * 1000;
const STALE_DRAFT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const CREATOR_CANCEL_CONFIRMATION_TEXT = "cancel this draft";
const PVP_REALM_TAG_PATTERN = /\s*\((Alb|Mid|Hib)\)$/;
const PVP_MAULER_REALM_TAGS = ["Alb", "Mid", "Hib"] as const;

function getDefaultBansPerCaptain(type: "traditional" | "pvp") {
  return type === "traditional"
    ? DEFAULT_BANS_PER_CAPTAIN_TRADITIONAL
    : DEFAULT_BANS_PER_CAPTAIN_PVP;
}

function getBansPerCaptain(draft: { type: "traditional" | "pvp"; bansPerCaptain?: number }) {
  return draft.bansPerCaptain ?? getDefaultBansPerCaptain(draft.type);
}

function generateBanSequence(
  firstPickTeam: 1 | 2,
  bansPerCaptain: number
): (1 | 2)[] {
  const banFirstTeam: 1 | 2 = firstPickTeam === 1 ? 2 : 1;
  const banSecondTeam: 1 | 2 = firstPickTeam;
  const sequence: (1 | 2)[] = [];
  for (let i = 0; i < bansPerCaptain; i += 1) {
    sequence.push(banFirstTeam, banSecondTeam);
  }
  return sequence;
}

type BanTimingMode = "before_picks" | "after_2_picks" | "after_3_picks" | "after_4_picks";

const DEFAULT_BAN_TIMING_MODE: BanTimingMode = "before_picks";
const BAN_TIMING_SPLIT_PICK_COUNT: Record<
  Exclude<BanTimingMode, "before_picks">,
  number
> = {
  after_2_picks: 2,
  after_3_picks: 3,
  after_4_picks: 4,
};

function getBanTimingMode(draft: { banTimingMode?: BanTimingMode }): BanTimingMode {
  return draft.banTimingMode ?? DEFAULT_BAN_TIMING_MODE;
}

function getTotalPickCount(teamSize: number): number {
  return Math.max(0, (teamSize - 1) * 2);
}

function getDeferredBanTriggerPickCount(
  mode: BanTimingMode,
  totalPickCount: number
): number | undefined {
  if (mode === "before_picks") return undefined;
  const requested = BAN_TIMING_SPLIT_PICK_COUNT[mode];
  if (totalPickCount <= 0) return undefined;
  return Math.min(requested, Math.max(1, totalPickCount - 1));
}

function buildBanPlan(
  firstPickTeam: 1 | 2,
  bansPerCaptain: number,
  mode: BanTimingMode,
  teamSize: number
): {
  initialBanSequence: (1 | 2)[];
  deferredBanSequence: (1 | 2)[];
  deferredBanTriggerPickCount?: number;
} {
  if (bansPerCaptain <= 0) {
    return {
      initialBanSequence: [],
      deferredBanSequence: [],
      deferredBanTriggerPickCount: undefined,
    };
  }
  if (mode === "before_picks") {
    return {
      initialBanSequence: generateBanSequence(firstPickTeam, bansPerCaptain),
      deferredBanSequence: [],
      deferredBanTriggerPickCount: undefined,
    };
  }
  const deferredBansPerCaptain = Math.max(0, bansPerCaptain - 1);
  return {
    initialBanSequence: generateBanSequence(firstPickTeam, 1),
    deferredBanSequence:
      deferredBansPerCaptain > 0
        ? generateBanSequence(firstPickTeam, deferredBansPerCaptain)
        : [],
    deferredBanTriggerPickCount: getDeferredBanTriggerPickCount(
      mode,
      getTotalPickCount(teamSize)
    ),
  };
}

function getBanPlanPatch(banPlan: ReturnType<typeof buildBanPlan>) {
  const hasInitialBans = banPlan.initialBanSequence.length > 0;
  const initialBanSequence = hasInitialBans ? banPlan.initialBanSequence : undefined;
  return {
    banSequence: initialBanSequence,
    initialBanSequence,
    currentBanIndex: hasInitialBans ? 0 : undefined,
    activeBanPhase: hasInitialBans ? ("initial" as const) : undefined,
    deferredBanSequence:
      banPlan.deferredBanSequence.length > 0 ? banPlan.deferredBanSequence : undefined,
    deferredBanTriggerPickCount: banPlan.deferredBanTriggerPickCount,
    deferredBanTriggered: false,
  };
}

function getPostBanPatch(draft: Doc<"drafts">) {
  if (draft.teamFormation === "random") {
    return { status: "complete" as const };
  }
  return {
    status: "drafting" as const,
    pickSequence: generatePickSequence(
      draft.teamSize,
      draft.firstPickTeam!,
      draft.pickOrderMode ?? "alternating"
    ),
    currentPickIndex: 0,
  };
}

async function startRandomTeams(
  ctx: MutationCtx,
  draft: Doc<"drafts">,
  players: Doc<"draftPlayers">[]
): Promise<void> {
  const rolledPlayers = rollTeams(players, draft.teamSize);
  for (const { player, roll, team } of rolledPlayers) {
    await ctx.db.patch(player._id, {
      roll,
      team,
      isCaptain: false,
      pickOrder: undefined,
    });
  }

  const firstTeam: 1 | 2 = Math.random() < 0.5 ? 1 : 2;
  const secondTeam: 1 | 2 = firstTeam === 1 ? 2 : 1;
  const banPlan = buildBanPlan(
    secondTeam,
    getBansPerCaptain(draft),
    "before_picks",
    draft.teamSize
  );
  const isTraditional = draft.type === "traditional";

  await ctx.db.patch(draft._id, {
    status: isTraditional
      ? "realm_pick"
      : banPlan.initialBanSequence.length > 0
        ? "banning"
        : "complete",
    team1CaptainId: rolledPlayers[0].player.discordUserId,
    team2CaptainId: rolledPlayers[draft.teamSize].player.discordUserId,
    firstRealmPickTeam: isTraditional ? firstTeam : undefined,
    ...getBanPlanPatch(banPlan),
  });
}

function canTriggerDeferredBanPhase(draft: {
  deferredBanTriggered?: boolean;
  deferredBanSequence?: (1 | 2)[];
  deferredBanTriggerPickCount?: number;
}): boolean {
  if (draft.deferredBanTriggered) return false;
  if (!draft.deferredBanSequence || draft.deferredBanSequence.length === 0) return false;
  return typeof draft.deferredBanTriggerPickCount === "number";
}

function buildSetScore(team1Wins: number, team2Wins: number): string {
  return `${team1Wins}-${team2Wins}`;
}

function normalizeDraftClassForType(
  draftType: "traditional" | "pvp",
  className: string
): string {
  const trimmed = className.trim();
  if (!trimmed) return "";
  if (draftType === "traditional") {
    return toCanonicalDraftClassName(trimmed.replace(PVP_REALM_TAG_PATTERN, ""));
  }
  const realmTagMatch = trimmed.match(PVP_REALM_TAG_PATTERN);
  const baseName = toCanonicalDraftClassName(
    trimmed.replace(PVP_REALM_TAG_PATTERN, "")
  );
  if (realmTagMatch && baseName === "Mauler") {
    return `Mauler (${realmTagMatch[1]})`;
  }
  return baseName;
}

function normalizeDraftClassCollection(
  draftType: "traditional" | "pvp",
  classNames: string[] | undefined
): string[] {
  if (!classNames || classNames.length === 0) return [];
  const normalized: string[] = [];
  for (const rawClassName of classNames) {
    const trimmed = rawClassName.trim();
    if (!trimmed) continue;

    if (draftType === "pvp") {
      const realmTagMatch = trimmed.match(PVP_REALM_TAG_PATTERN);
      const baseName = toCanonicalDraftClassName(
        trimmed.replace(PVP_REALM_TAG_PATTERN, "")
      );
      if (baseName === "Mauler" && !realmTagMatch) {
        for (const realmTag of PVP_MAULER_REALM_TAGS) {
          normalized.push(`Mauler (${realmTag})`);
        }
        continue;
      }
    }

    const className = normalizeDraftClassForType(draftType, trimmed);
    if (className.length > 0) normalized.push(className);
  }
  return Array.from(new Set(normalized));
}

function isValidDraftClassForType(
  draftType: "traditional" | "pvp",
  className: string
): boolean {
  if (draftType === "traditional") {
    return allClasses.includes(className);
  }
  const realmTagMatch = className.match(PVP_REALM_TAG_PATTERN);
  const baseName = className.replace(PVP_REALM_TAG_PATTERN, "");
  if (!allClasses.includes(baseName)) return false;
  if (baseName === "Mauler") {
    return !!realmTagMatch;
  }
  return !realmTagMatch;
}

function isSetFinalized(draft: {
  setFinalizedAt?: number;
  setFinalizedBy?: string;
}): boolean {
  return draft.setFinalizedAt !== undefined || draft.setFinalizedBy !== undefined;
}

async function recomputeDraftScoreFromFights(
  ctx: any,
  draftId: Id<"drafts">
): Promise<{
  team1Wins: number;
  team2Wins: number;
  setScore: string;
  pendingWinnerTeam: 1 | 2 | undefined;
}> {
  const fights = await ctx.db
    .query("draftFights")
    .withIndex("by_draft", (q: any) => q.eq("draftId", draftId))
    .collect();
  const team1Wins = fights.filter((fight: any) => fight.winnerTeam === 1).length;
  const team2Wins = fights.filter((fight: any) => fight.winnerTeam === 2).length;
  const pendingWinnerTeam =
    team1Wins >= REQUIRED_WINS ? 1 : team2Wins >= REQUIRED_WINS ? 2 : undefined;
  return {
    team1Wins,
    team2Wins,
    setScore: buildSetScore(team1Wins, team2Wins),
    pendingWinnerTeam,
  };
}

async function queueDraftReviewNotification(
  ctx: any,
  draft: {
    _id: Id<"drafts">;
    winnerTeam?: 1 | 2;
    resultStatus?: "unverified" | "verified" | "voided";
    reviewNotificationSentAt?: number;
  }
) {
  if (
    draft.winnerTeam === undefined ||
    draft.resultStatus !== "unverified" ||
    draft.reviewNotificationSentAt
  ) {
    return;
  }
  await ctx.scheduler.runAfter(0, internal.reviewNotifications.sendDraftReviewNotification, {
    draftId: draft._id,
  });
}

export const getDraft = query({
  args: { shortId: v.string() },
  handler: async (ctx, { shortId }) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", shortId))
      .unique();

    if (!draft) return null;

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();

    const bans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();
    const fights = await ctx.db
      .query("draftFights")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();

    const sanitizedPlayers = players.map(({ token, ...rest }) => rest);

    return {
      ...draft,
      players: sanitizedPlayers,
      bans,
      fights: fights.sort((a, b) => a.fightNumber - b.fightNumber),
    };
  },
});

export const getDraftStatus = query({
  args: { shortId: v.string() },
  handler: async (ctx, { shortId }) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", shortId))
      .unique();

    if (!draft) return null;

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();

    return {
      status: draft.status,
      teamFormation: draft.teamFormation ?? "captains",
      gameStarted: draft.gameStarted,
      winnerTeam: draft.winnerTeam,
      pendingWinnerTeam: draft.pendingWinnerTeam,
      setFinalizedAt: draft.setFinalizedAt,
      setFinalizedBy: draft.setFinalizedBy,
      discordGuildId: draft.discordGuildId,
      discordGuildName: draft.discordGuildName,
      createdBy: draft.createdBy,
      createdByDisplayName: draft.createdByDisplayName,
      createdByAvatarUrl: draft.createdByAvatarUrl,
      discordTextChannelId: draft.discordTextChannelId,
      team1CaptainId: draft.team1CaptainId,
      team2CaptainId: draft.team2CaptainId,
      botPostedLink: draft.botPostedLink,
      botNotifiedCaptains: draft.botNotifiedCaptains,
      players: players.map((p) => ({
        discordUserId: p.discordUserId,
        displayName: p.displayName,
        avatarUrl: p.avatarUrl,
        team: p.team,
      })),
    };
  },
});

export const getPlayerByToken = query({
  args: { token: v.string(), shortId: v.optional(v.string()) },
  handler: async (ctx, { shortId, token }) => {
    const player = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", token))
      .unique();
    if (!player) return null;
    if (shortId) {
      const draft = await ctx.db
        .query("drafts")
        .withIndex("by_shortId", (q) => q.eq("shortId", shortId))
        .unique();
      if (!draft || player.draftId !== draft._id) return null;
    }
    return player;
  },
});

export const createDraft = mutation({
  args: {
    discordGuildId: v.string(),
    discordGuildName: v.optional(v.string()),
    discordChannelId: v.string(),
    discordTextChannelId: v.optional(v.string()),
    createdBy: v.string(),
    createdByDisplayName: v.optional(v.string()),
    createdByAvatarUrl: v.optional(v.string()),
    players: v.array(
      v.object({
        discordUserId: v.string(),
        displayName: v.string(),
        avatarUrl: v.optional(v.string()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const defaultTeamSize = Math.min(
      8,
      Math.max(2, Math.floor(args.players.length / 2))
    );

    let shortId = generateShortId();
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await ctx.db
        .query("drafts")
        .withIndex("by_shortId", (q) => q.eq("shortId", shortId))
        .unique();
      if (!existing) break;
      shortId = generateShortId();
      if (attempt === 4) throw new Error("Failed to generate unique draft ID");
    }

    const draftId = await ctx.db.insert("drafts", {
      shortId,
      type: "traditional",
      status: "setup",
      teamSize: defaultTeamSize,
      pickOrderMode: "alternating",
      bansPerCaptain: getDefaultBansPerCaptain("traditional"),
      banTimingMode: DEFAULT_BAN_TIMING_MODE,
      discordGuildId: args.discordGuildId,
      discordGuildName: args.discordGuildName,
      discordChannelId: args.discordChannelId,
      discordTextChannelId: args.discordTextChannelId,
      createdBy: args.createdBy,
      createdByDisplayName: args.createdByDisplayName,
      createdByAvatarUrl: sanitizeAvatarUrl(args.createdByAvatarUrl),
    });

    const playerTokens: { discordUserId: string; token: string }[] = [];

    for (const player of args.players) {
      const token = generateToken();
      const avatarUrl = sanitizeAvatarUrl(player.avatarUrl);
      await ctx.db.insert("draftPlayers", {
        draftId,
        discordUserId: player.discordUserId,
        displayName: player.displayName,
        avatarUrl,
        isCaptain: false,
        token,
      });
      playerTokens.push({ discordUserId: player.discordUserId, token });
      await recordKnownPlayer(ctx, {
        discordGuildId: args.discordGuildId,
        discordUserId: player.discordUserId,
        displayName: player.displayName,
        avatarUrl,
      });
    }

    const normalizedTheurgist = normalizeDraftClassForType("traditional", "Theurgist");
    if (isValidDraftClassForType("traditional", normalizedTheurgist)) {
      await ctx.db.insert("draftBans", {
        draftId,
        team: 1,
        className: normalizedTheurgist,
        source: "auto",
      });
    }

    return { draftId, shortId, playerTokens };
  },
});

export const assignCaptain = mutation({
  args: {
    draftId: v.id("drafts"),
    discordUserId: v.string(),
    team: v.union(v.literal(1), v.literal(2)),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "setup") throw new Error("Draft is not in setup phase");
    if (draft.teamFormation === "random") {
      throw new Error("Captains are set by the roll in random teams");
    }

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can assign captains");
    }

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();

    const targetPlayer = players.find(
      (p) => p.discordUserId === args.discordUserId
    );
    if (!targetPlayer) throw new Error("Player not found");

    const otherTeamCaptainId =
      args.team === 1 ? draft.team2CaptainId : draft.team1CaptainId;
    if (args.discordUserId === otherTeamCaptainId) {
      throw new Error("This player is already captain of the other team");
    }

    const prevCaptainId =
      args.team === 1 ? draft.team1CaptainId : draft.team2CaptainId;
    if (prevCaptainId) {
      const prevCaptain = players.find(
        (p) => p.discordUserId === prevCaptainId
      );
      if (prevCaptain) {
        await ctx.db.patch(prevCaptain._id, {
          isCaptain: false,
          team: undefined,
        });
      }
    }

    await ctx.db.patch(targetPlayer._id, {
      isCaptain: true,
      team: args.team,
    });

    const updates: Record<string, string> = {};
    if (args.team === 1) {
      updates.team1CaptainId = args.discordUserId;
    } else {
      updates.team2CaptainId = args.discordUserId;
    }

    await ctx.db.patch(args.draftId, updates);
  },
});

export const updateSettings = mutation({
  args: {
    draftId: v.id("drafts"),
    type: v.union(v.literal("traditional"), v.literal("pvp")),
    teamSize: v.number(),
    teamFormation: v.optional(teamFormationValidator),
    pickOrderMode: v.optional(
      v.union(v.literal("snake"), v.literal("alternating"))
    ),
    bansPerCaptain: v.optional(v.number()),
    banTimingMode: v.optional(
      v.union(
        v.literal("before_picks"),
        v.literal("after_2_picks"),
        v.literal("after_3_picks"),
        v.literal("after_4_picks")
      )
    ),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "setup") throw new Error("Draft is not in setup phase");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can update settings");
    }

    if (args.teamSize < 2 || args.teamSize > 8)
      throw new Error("Team size must be between 2 and 8");
    if (
      args.bansPerCaptain !== undefined &&
      (args.bansPerCaptain < MIN_BANS_PER_CAPTAIN ||
        args.bansPerCaptain > MAX_BANS_PER_CAPTAIN)
    ) {
      throw new Error("Bans per captain must be between 0 and 5");
    }

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();

    if (players.length < args.teamSize * 2) {
      throw new Error(
        `Need at least ${args.teamSize * 2} players for ${args.teamSize}v${args.teamSize}`
      );
    }

    const safeClassNames = normalizeDraftClassCollection(
      args.type,
      draft.safeClassNames
    ).filter((className) => isValidDraftClassForType(args.type, className));

    const teamFormation = args.teamFormation ?? draft.teamFormation ?? "captains";
    const isRandomTeams = teamFormation === "random";
    if (isRandomTeams) {
      for (const player of players) {
        if (player.isCaptain) {
          await ctx.db.patch(player._id, { isCaptain: false, team: undefined });
        }
      }
    }

    await ctx.db.patch(args.draftId, {
      type: args.type,
      teamSize: args.teamSize,
      teamFormation,
      ...(isRandomTeams
        ? { team1CaptainId: undefined, team2CaptainId: undefined }
        : {}),
      pickOrderMode: args.pickOrderMode ?? draft.pickOrderMode ?? "alternating",
      bansPerCaptain:
        args.bansPerCaptain ??
        (args.type !== draft.type
          ? getDefaultBansPerCaptain(args.type)
          : getBansPerCaptain(draft)),
      banTimingMode: args.banTimingMode ?? getBanTimingMode(draft),
      safeClassNames,
    });

    if (args.type !== draft.type) {
      const existingBans = await ctx.db
        .query("draftBans")
        .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
        .collect();
      for (const ban of existingBans) {
        if (ban.source !== "auto") continue;

        if (args.type === "pvp") {
          const realmTagMatch = ban.className.match(PVP_REALM_TAG_PATTERN);
          const baseName = toCanonicalDraftClassName(
            ban.className.replace(PVP_REALM_TAG_PATTERN, "")
          );
          if (baseName === "Mauler" && !realmTagMatch) {
            await ctx.db.delete(ban._id);
            for (const realmTag of PVP_MAULER_REALM_TAGS) {
              await ctx.db.insert("draftBans", {
                draftId: args.draftId,
                team: ban.team,
                className: `Mauler (${realmTag})`,
                source: "auto",
              });
            }
            continue;
          }
        }

        const normalizedForNewType = normalizeDraftClassForType(args.type, ban.className);
        if (!isValidDraftClassForType(args.type, normalizedForNewType)) {
          await ctx.db.delete(ban._id);
        } else if (normalizedForNewType !== ban.className) {
          await ctx.db.patch(ban._id, { className: normalizedForNewType });
        }
      }
    }
  },
});

export const startDraft = mutation({
  args: {
    draftId: v.id("drafts"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can start the draft");
    }

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();

    if (draft.status === "setup") {
      if (players.length < draft.teamSize * 2) {
        throw new Error(`Need at least ${draft.teamSize * 2} players`);
      }
      if (draft.teamFormation === "random") {
        await startRandomTeams(ctx, draft, players);
        return;
      }
      if (!draft.team1CaptainId || !draft.team2CaptainId) {
        throw new Error("Both captains must be assigned");
      }

      await ctx.db.patch(args.draftId, {
        status: "coin_flip",
        coinFlipWinnerId: undefined,
        coinFlipChoice: undefined,
        firstPickTeam: undefined,
        firstRealmPickTeam: undefined,
        banSequence: undefined,
      initialBanSequence: undefined,
        currentBanIndex: undefined,
        activeBanPhase: undefined,
        pickSequence: undefined,
        currentPickIndex: undefined,
        deferredBanSequence: undefined,
        deferredBanTriggerPickCount: undefined,
        deferredBanTriggered: false,
      });
      return;
    }

    if (draft.teamFormation === "random" && draft.status !== "cancelled") {
      return;
    }
    if (draft.status !== "coin_flip") {
      throw new Error("Draft is not ready for coin flip");
    }
    if (draft.coinFlipWinnerId) {
      throw new Error("Coin flip has already happened");
    }
    if (!draft.team1CaptainId || !draft.team2CaptainId) {
      throw new Error("Both captains must be assigned");
    }
    if (players.length < draft.teamSize * 2) {
      throw new Error(`Need at least ${draft.teamSize * 2} players`);
    }

    const coinFlipWinnerId =
      Math.random() < 0.5 ? draft.team1CaptainId : draft.team2CaptainId;

    await ctx.db.patch(args.draftId, {
      coinFlipWinnerId,
    });
  },
});

export const setCoinFlipChoice = mutation({
  args: {
    draftId: v.id("drafts"),
    choice: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "coin_flip")
      throw new Error("Not in coin flip phase");
    if (!draft.coinFlipWinnerId) {
      throw new Error("Coin flip has not happened yet");
    }

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.coinFlipWinnerId
    ) {
      throw new Error("Only the coin flip winner can make this choice");
    }

    const winnerTeam: 1 | 2 =
      draft.coinFlipWinnerId === draft.team1CaptainId ? 1 : 2;
    const loserTeam: 1 | 2 = winnerTeam === 1 ? 2 : 1;

    let firstPickTeam: 1 | 2;
    let firstRealmPickTeam: 1 | 2 | undefined;
    let nextStatus: "realm_pick" | "banning" | "drafting";

    if (draft.type === "traditional") {
      if (args.choice !== "realm_first" && args.choice !== "player_first") {
        throw new Error("Invalid choice for traditional draft");
      }
      if (args.choice === "realm_first") {
        firstRealmPickTeam = winnerTeam;
        firstPickTeam = loserTeam;
      } else {
        firstRealmPickTeam = loserTeam;
        firstPickTeam = winnerTeam;
      }
      nextStatus = "realm_pick";
    } else {
      if (args.choice !== "pick_first" && args.choice !== "pick_second") {
        throw new Error("Invalid choice for PvP draft");
      }
      firstPickTeam = args.choice === "pick_first" ? winnerTeam : loserTeam;
      nextStatus = "banning";
    }

    const banPlan = buildBanPlan(
      firstPickTeam,
      getBansPerCaptain(draft),
      getBanTimingMode(draft),
      draft.teamSize
    );
    const shouldSkipBans = draft.type === "pvp" && banPlan.initialBanSequence.length === 0;
    const pickSequence = shouldSkipBans
      ? generatePickSequence(
          draft.teamSize,
          firstPickTeam,
          draft.pickOrderMode ?? "alternating"
        )
      : undefined;
    if (shouldSkipBans) {
      nextStatus = "drafting";
    }

    await ctx.db.patch(args.draftId, {
      status: nextStatus,
      coinFlipChoice: args.choice,
      firstPickTeam,
      firstRealmPickTeam,
      ...getBanPlanPatch(banPlan),
      pickSequence,
      currentPickIndex: shouldSkipBans ? 0 : undefined,
    });
  },
});

function canTakeTurn({
  draft,
  callerId,
  currentTeam,
  forTeam,
}: {
  draft: Doc<"drafts">;
  callerId: string;
  currentTeam: 1 | 2;
  forTeam: 1 | 2 | undefined;
}): boolean {
  if (forTeam !== undefined && forTeam !== currentTeam) return false;
  const captainId = currentTeam === 1 ? draft.team1CaptainId : draft.team2CaptainId;
  if (callerId === captainId) return true;
  return (
    draft.teamFormation === "random" &&
    callerId === draft.createdBy &&
    forTeam !== undefined
  );
}

export const pickRealm = mutation({
  args: {
    draftId: v.id("drafts"),
    realm: v.string(),
    forTeam: v.optional(teamNumber),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "realm_pick")
      throw new Error("Not in realm pick phase");

    if (!REALMS.includes(args.realm as (typeof REALMS)[number])) {
      throw new Error("Invalid realm");
    }

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (!callerPlayer || callerPlayer.draftId !== args.draftId) {
      throw new Error("Invalid token for this draft");
    }

    const team1HasRealm = !!draft.team1Realm;
    const team2HasRealm = !!draft.team2Realm;

    if (team1HasRealm && team2HasRealm) {
      throw new Error("Both realms already picked");
    }

    let currentRealmPickTeam: 1 | 2;
    if (!team1HasRealm && !team2HasRealm) {
      currentRealmPickTeam = draft.firstRealmPickTeam!;
    } else {
      currentRealmPickTeam = draft.firstRealmPickTeam === 1 ? 2 : 1;
    }

    if (
      !canTakeTurn({
        draft,
        callerId: callerPlayer.discordUserId,
        currentTeam: currentRealmPickTeam,
        forTeam: args.forTeam,
      })
    ) {
      throw new Error("Not your turn to pick realm");
    }

    if (draft.team1Realm === args.realm || draft.team2Realm === args.realm) {
      throw new Error("Realm already taken");
    }

    const updates: Record<string, string> = {};
    if (currentRealmPickTeam === 1) {
      updates.team1Realm = args.realm;
    } else {
      updates.team2Realm = args.realm;
    }

    const updatedTeam1Realm =
      currentRealmPickTeam === 1 ? args.realm : draft.team1Realm;
    const updatedTeam2Realm =
      currentRealmPickTeam === 2 ? args.realm : draft.team2Realm;

    if (updatedTeam1Realm && updatedTeam2Realm) {
      const shouldSkipBans = (draft.banSequence?.length ?? 0) === 0;
      if (shouldSkipBans) {
        await ctx.db.patch(args.draftId, {
          ...updates,
          ...getPostBanPatch(draft),
          currentBanIndex: undefined,
          activeBanPhase: undefined,
        });
      } else {
        await ctx.db.patch(args.draftId, {
          ...updates,
          banSequence: draft.initialBanSequence ?? draft.banSequence,
          status: "banning",
          currentBanIndex: 0,
          activeBanPhase: "initial",
        });
      }
    } else {
      await ctx.db.patch(args.draftId, updates);
    }
  },
});

export const toggleSafeClass = mutation({
  args: {
    draftId: v.id("drafts"),
    className: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "setup") {
      throw new Error("Safe classes can only be set in setup");
    }

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can edit safe classes");
    }

    const normalizedClassName = normalizeDraftClassForType(
      draft.type,
      args.className
    );
    if (!isValidDraftClassForType(draft.type, normalizedClassName)) {
      throw new Error(`${args.className} is not a valid class`);
    }

    const currentSafeClassNames = normalizeDraftClassCollection(
      draft.type,
      draft.safeClassNames
    );
    const safeClassSet = new Set(currentSafeClassNames);

    if (safeClassSet.has(normalizedClassName)) {
      safeClassSet.delete(normalizedClassName);
      await ctx.db.patch(args.draftId, {
        safeClassNames: Array.from(safeClassSet),
      });
      return;
    }

    safeClassSet.add(normalizedClassName);
    const nextSafeClassNames = Array.from(safeClassSet);
    await ctx.db.patch(args.draftId, { safeClassNames: nextSafeClassNames });

    const existingBans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const matchingBans = existingBans.filter(
      (ban) =>
        normalizeDraftClassForType(draft.type, ban.className) === normalizedClassName
    );
    for (const ban of matchingBans) {
      await ctx.db.delete(ban._id);
    }
  },
});

export const toggleAutoBanClass = mutation({
  args: {
    draftId: v.id("drafts"),
    className: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "setup") throw new Error("Auto-bans can only be set in setup");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can edit auto-bans");
    }

    const normalizedClassName = normalizeDraftClassForType(
      draft.type,
      args.className
    );
    if (!isValidDraftClassForType(draft.type, normalizedClassName)) {
      throw new Error(`${args.className} is not a valid class`);
    }
    const safeClassSet = new Set(
      normalizeDraftClassCollection(draft.type, draft.safeClassNames)
    );
    if (safeClassSet.has(normalizedClassName)) {
      throw new Error("Class is marked safe");
    }

    const existingBans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const matching = existingBans.filter(
      (ban) =>
        normalizeDraftClassForType(draft.type, ban.className) === normalizedClassName
    );

    if (matching.length > 0) {
      for (const ban of matching) {
        await ctx.db.delete(ban._id);
      }
      return;
    }

    await ctx.db.insert("draftBans", {
      draftId: args.draftId,
      team: 1,
      className: normalizedClassName,
      source: "auto",
    });
  },
});

const MAX_DRAFT_POOL_SIZE = 64;

async function requireCreatorCaller(
  ctx: QueryCtx,
  draft: { _id: Id<"drafts">; createdBy: string },
  callerToken: string
) {
  const callerPlayer = await ctx.db
    .query("draftPlayers")
    .withIndex("by_token", (q) => q.eq("token", callerToken))
    .unique();
  if (
    !callerPlayer ||
    callerPlayer.draftId !== draft._id ||
    callerPlayer.discordUserId !== draft.createdBy
  ) {
    throw new Error("Only the draft creator can do this");
  }
}

export const searchKnownPlayers = query({
  args: {
    draftId: v.id("drafts"),
    callerToken: v.string(),
    queryText: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");

    await requireCreatorCaller(ctx, draft, args.callerToken);

    const trimmedQuery = args.queryText.trim();
    if (!trimmedQuery) return [];

    const matches = await ctx.db
      .query("knownPlayers")
      .withSearchIndex("search_displayName", (q) =>
        q.search("displayName", trimmedQuery).eq("discordGuildId", draft.discordGuildId)
      )
      .take(40);

    const currentPool = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const currentPoolIds = new Set(currentPool.map((p) => p.discordUserId));

    return matches
      .filter((m) => !currentPoolIds.has(m.discordUserId))
      .slice(0, 20)
      .map((m) => ({
        discordUserId: m.discordUserId,
        displayName: m.displayName,
        avatarUrl: m.avatarUrl,
      }));
  },
});

export const getDiscordSearchContextForCreatorCaller = internalQuery({
  args: { draftId: v.id("drafts"), callerToken: v.string() },
  handler: async (
    ctx,
    args
  ): Promise<{ discordGuildId: string; currentPoolIds: string[] }> => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");

    await requireCreatorCaller(ctx, draft, args.callerToken);

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();

    return {
      discordGuildId: draft.discordGuildId,
      currentPoolIds: players.map((p) => p.discordUserId),
    };
  },
});

type DiscordGuildMemberSearchResult = {
  discordUserId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
};

type DiscordGuildMember = {
  user: { id: string; username: string; global_name?: string | null; avatar?: string | null };
  nick?: string | null;
};

function isDiscordGuildMember(item: unknown): item is DiscordGuildMember {
  if (typeof item !== "object" || item === null || !("user" in item)) return false;
  const { user } = item;
  return (
    typeof user === "object" &&
    user !== null &&
    "id" in user &&
    "username" in user &&
    typeof user.id === "string" &&
    typeof user.username === "string"
  );
}

function isDiscordGuildMemberSearchResponse(value: unknown): value is DiscordGuildMember[] {
  return Array.isArray(value) && value.every(isDiscordGuildMember);
}

export const searchDiscordGuildMembers = action({
  args: { draftId: v.id("drafts"), callerToken: v.string(), queryText: v.string() },
  handler: async (ctx, args): Promise<DiscordGuildMemberSearchResult[]> => {
    const trimmedQuery = args.queryText.trim();
    if (!trimmedQuery) return [];

    const { discordGuildId, currentPoolIds } = await ctx.runQuery(
      internal.drafts.getDiscordSearchContextForCreatorCaller,
      { draftId: args.draftId, callerToken: args.callerToken }
    );

    const token = process.env.DISCORD_BOT_TOKEN;
    if (!token) throw new Error("Discord search is not configured");

    const response = await fetch(
      `https://discord.com/api/v10/guilds/${discordGuildId}/members/search?query=${encodeURIComponent(trimmedQuery)}&limit=40`,
      { headers: { Authorization: `Bot ${token}` } }
    );
    if (!response.ok) {
      throw new Error(`Discord search failed (${response.status})`);
    }

    const body: unknown = await response.json();
    if (!isDiscordGuildMemberSearchResponse(body)) {
      throw new Error("Discord search returned an unexpected response shape");
    }
    const members = body;

    const currentPoolIdSet = new Set(currentPoolIds);
    return members
      .filter((member) => !currentPoolIdSet.has(member.user.id))
      .slice(0, 20)
      .map((member) => ({
        discordUserId: member.user.id,
        username: member.user.username,
        displayName: member.nick || member.user.global_name || member.user.username,
        avatarUrl: member.user.avatar
          ? `https://cdn.discordapp.com/avatars/${member.user.id}/${member.user.avatar}.png`
          : null,
      }));
  },
});

export const addDraftPlayer = mutation({
  args: {
    draftId: v.id("drafts"),
    callerToken: v.string(),
    discordUserId: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "setup") {
      throw new Error("Players can only be added during setup");
    }

    await requireCreatorCaller(ctx, draft, args.callerToken);

    const existingPlayers = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();

    if (existingPlayers.some((p) => p.discordUserId === args.discordUserId)) {
      throw new Error("This player is already in the draft pool");
    }
    if (existingPlayers.length >= MAX_DRAFT_POOL_SIZE) {
      throw new Error("Draft pool is full");
    }

    const token = generateToken();
    const avatarUrl = sanitizeAvatarUrl(args.avatarUrl);
    const playerId = await ctx.db.insert("draftPlayers", {
      draftId: args.draftId,
      discordUserId: args.discordUserId,
      displayName: args.displayName,
      avatarUrl,
      isCaptain: false,
      token,
    });

    await recordKnownPlayer(ctx, {
      discordGuildId: draft.discordGuildId,
      discordUserId: args.discordUserId,
      displayName: args.displayName,
      avatarUrl,
    });

    return { playerId, token };
  },
});

export const removeDraftPlayer = mutation({
  args: {
    draftId: v.id("drafts"),
    callerToken: v.string(),
    draftPlayerId: v.id("draftPlayers"),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "setup") {
      throw new Error("Players can only be removed during setup");
    }

    await requireCreatorCaller(ctx, draft, args.callerToken);

    const targetPlayer = await ctx.db.get(args.draftPlayerId);
    if (!targetPlayer || targetPlayer.draftId !== args.draftId) {
      throw new Error("Player not found in this draft");
    }
    if (targetPlayer.discordUserId === draft.createdBy) {
      throw new Error("The draft creator cannot remove themselves");
    }

    if (
      draft.team1CaptainId === targetPlayer.discordUserId ||
      draft.team2CaptainId === targetPlayer.discordUserId
    ) {
      await ctx.db.patch(args.draftId, {
        team1CaptainId:
          draft.team1CaptainId === targetPlayer.discordUserId
            ? undefined
            : draft.team1CaptainId,
        team2CaptainId:
          draft.team2CaptainId === targetPlayer.discordUserId
            ? undefined
            : draft.team2CaptainId,
      });
    }

    await ctx.db.delete(args.draftPlayerId);
  },
});

export const backfillKnownPlayers = internalMutation({
  args: {},
  handler: async (ctx) => {
    const drafts = await ctx.db.query("drafts").collect();
    const guildIdByDraft = new Map(drafts.map((d) => [d._id, d.discordGuildId]));

    const players = await ctx.db
      .query("draftPlayers")
      .collect();
    const sortedPlayers = [...players].sort((a, b) => a._creationTime - b._creationTime);

    let recorded = 0;
    for (const player of sortedPlayers) {
      const discordGuildId = guildIdByDraft.get(player.draftId);
      if (!discordGuildId) continue;
      await recordKnownPlayer(ctx, {
        discordGuildId,
        discordUserId: player.discordUserId,
        displayName: player.displayName,
        avatarUrl: player.avatarUrl,
      });
      recorded++;
    }

    return { scanned: players.length, recorded };
  },
});

export const banClass = mutation({
  args: {
    draftId: v.id("drafts"),
    className: v.string(),
    forTeam: v.optional(teamNumber),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "banning") throw new Error("Not in banning phase");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (!callerPlayer || callerPlayer.draftId !== args.draftId) {
      throw new Error("Invalid token for this draft");
    }

    const currentBanTeam = draft.banSequence![draft.currentBanIndex!];
    if (
      !canTakeTurn({
        draft,
        callerId: callerPlayer.discordUserId,
        currentTeam: currentBanTeam,
        forTeam: args.forTeam,
      })
    ) {
      throw new Error("Not your turn to ban");
    }

    const normalizedClassName = normalizeDraftClassForType(
      draft.type,
      args.className
    );

    if (draft.type === "traditional") {
      const opponentRealm =
        currentBanTeam === 1 ? draft.team2Realm! : draft.team1Realm!;
      const realmClasses = classesByRealm[opponentRealm];
      if (!realmClasses || !realmClasses.includes(normalizedClassName)) {
        throw new Error(
          `${normalizedClassName} is not a valid ${opponentRealm} class`
        );
      }
    } else if (!isValidDraftClassForType(draft.type, normalizedClassName)) {
      throw new Error(`${args.className} is not a valid class`);
    }

    const existingBans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const safeClassSet = new Set(
      normalizeDraftClassCollection(draft.type, draft.safeClassNames)
    );
    if (safeClassSet.has(normalizedClassName)) {
      throw new Error("Class is marked safe");
    }

    const alreadyAutoBanned = existingBans.some(
      (ban) =>
        normalizeDraftClassForType(draft.type, ban.className) === normalizedClassName &&
        ban.source === "auto"
    );
    if (alreadyAutoBanned) {
      throw new Error("Class is already banned");
    }

    if (draft.type === "traditional") {
      const alreadyBannedByTeam = existingBans.some(
        (ban) =>
          ban.team === currentBanTeam &&
          normalizeDraftClassForType(draft.type, ban.className) === normalizedClassName
      );
      if (alreadyBannedByTeam) {
        throw new Error("You already banned this class");
      }
    } else if (
      existingBans.some(
        (ban) =>
          normalizeDraftClassForType(draft.type, ban.className) === normalizedClassName
      )
    ) {
      throw new Error("Class is already banned");
    }

    await ctx.db.insert("draftBans", {
      draftId: args.draftId,
      team: currentBanTeam,
      className: normalizedClassName,
      source: "captain",
      phase: draft.activeBanPhase ?? "initial",
    });

    const nextBanIndex = draft.currentBanIndex! + 1;

    if (nextBanIndex >= draft.banSequence!.length) {
      if (draft.activeBanPhase === "deferred") {
        const nextPickIndex = draft.currentPickIndex ?? 0;
        const totalPicks = draft.pickSequence?.length ?? 0;
        await ctx.db.patch(args.draftId, {
          status: nextPickIndex >= totalPicks ? "complete" : "drafting",
          banSequence: draft.initialBanSequence ?? draft.banSequence,
          currentBanIndex: nextBanIndex,
          activeBanPhase: undefined,
        });
        return;
      }
      await ctx.db.patch(args.draftId, {
        ...getPostBanPatch(draft),
        currentBanIndex: nextBanIndex,
        activeBanPhase: undefined,
      });
    } else {
      await ctx.db.patch(args.draftId, {
        currentBanIndex: nextBanIndex,
      });
    }
  },
});

export const pickPlayer = mutation({
  args: {
    draftId: v.id("drafts"),
    playerId: v.id("draftPlayers"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "drafting") throw new Error("Not in drafting phase");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (!callerPlayer || callerPlayer.draftId !== args.draftId) {
      throw new Error("Invalid token for this draft");
    }

    const currentPickTeam = draft.pickSequence![draft.currentPickIndex!];
    const expectedCaptainId =
      currentPickTeam === 1 ? draft.team1CaptainId : draft.team2CaptainId;

    if (callerPlayer.discordUserId !== expectedCaptainId) {
      throw new Error("Not your turn to pick");
    }

    const targetPlayer = await ctx.db.get(args.playerId);
    if (!targetPlayer) throw new Error("Target player not found");
    if (targetPlayer.draftId !== args.draftId)
      throw new Error("Player not in this draft");
    if (targetPlayer.team !== undefined)
      throw new Error("Player already on a team");
    if (targetPlayer.isCaptain) throw new Error("Cannot pick a captain");

    await ctx.db.patch(args.playerId, {
      team: currentPickTeam,
      pickOrder: draft.currentPickIndex! + 1,
    });

    const nextPickIndex = draft.currentPickIndex! + 1;
    if (
      canTriggerDeferredBanPhase(draft) &&
      nextPickIndex >= (draft.deferredBanTriggerPickCount ?? Number.MAX_SAFE_INTEGER)
    ) {
      await ctx.db.patch(args.draftId, {
        status: "banning",
        currentPickIndex: nextPickIndex,
        banSequence: draft.deferredBanSequence,
        currentBanIndex: 0,
        activeBanPhase: "deferred",
        deferredBanTriggered: true,
      });
      return;
    }

    if (nextPickIndex >= draft.pickSequence!.length) {
      await ctx.db.patch(args.draftId, {
        status: "complete",
        currentPickIndex: nextPickIndex,
      });
    } else {
      await ctx.db.patch(args.draftId, {
        currentPickIndex: nextPickIndex,
      });
    }
  },
});

export const setPlayerClass = mutation({
  args: {
    draftId: v.id("drafts"),
    fightNumber: v.optional(v.number()),
    playerId: v.id("draftPlayers"),
    className: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "drafting" && draft.status !== "complete") {
      throw new Error("Classes can only be set after drafting starts");
    }

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (!callerPlayer || callerPlayer.draftId !== args.draftId) {
      throw new Error("Invalid token for this draft");
    }

    const normalizedClassName = normalizeDraftClassForType(
      draft.type,
      args.className
    );
    if (!isValidDraftClassForType(draft.type, normalizedClassName)) {
      throw new Error("Invalid class");
    }
    const existingBans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    if (
      existingBans.some(
        (ban) =>
          normalizeDraftClassForType(draft.type, ban.className) === normalizedClassName
      )
    ) {
      throw new Error("Class is banned");
    }

    const targetPlayer = await ctx.db.get(args.playerId);
    if (!targetPlayer || targetPlayer.draftId !== args.draftId) {
      throw new Error("Player not found");
    }
    if (targetPlayer.team === undefined) {
      throw new Error("Player is not on a team");
    }

    const callerIsCreator = callerPlayer.discordUserId === draft.createdBy;
    const callerTeam =
      callerPlayer.discordUserId === draft.team1CaptainId
        ? 1
        : callerPlayer.discordUserId === draft.team2CaptainId
          ? 2
          : undefined;
    if (!callerTeam && !callerIsCreator) {
      throw new Error("Only captains or creator can set classes");
    }
    if (!callerIsCreator && targetPlayer.team !== callerTeam) {
      throw new Error("Captains can only set classes for their own team");
    }

    if (args.fightNumber !== undefined) {
      if (draft.status !== "complete" || !draft.gameStarted) {
        throw new Error("Fight classes can only be edited during live fights");
      }
      if (isSetFinalized(draft)) {
        throw new Error("Set is already finalized");
      }

      const fight = await ctx.db
        .query("draftFights")
        .withIndex("by_draft_fight", (q) =>
          q.eq("draftId", args.draftId).eq("fightNumber", args.fightNumber!)
        )
        .unique();
      if (!fight) {
        throw new Error("Fight not found");
      }

      const updatedClassesByPlayer = fight.classesByPlayer.map((entry) =>
        String(entry.playerId) === String(args.playerId)
          ? { ...entry, className: normalizedClassName }
          : entry
      );
      if (
        !updatedClassesByPlayer.some(
          (entry) => String(entry.playerId) === String(args.playerId)
        )
      ) {
        throw new Error("Player class entry not found for fight");
      }

      await ctx.db.patch(fight._id, { classesByPlayer: updatedClassesByPlayer });
      return;
    }

    await ctx.db.patch(args.playerId, { selectedClass: normalizedClassName });
  },
});

export const recordFightResult = mutation({
  args: {
    draftId: v.id("drafts"),
    winnerTeam: v.union(v.literal(1), v.literal(2)),
    classesByPlayer: v.array(
      v.object({
        playerId: v.id("draftPlayers"),
        className: v.string(),
      })
    ),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "complete") throw new Error("Draft is not complete");
    if (!draft.gameStarted) throw new Error("Game has not started");
    if (isSetFinalized(draft)) throw new Error("Set is already finalized");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can record fights");
    }

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const draftedPlayers = players.filter((p) => p.team !== undefined);

    if (draftedPlayers.length === 0) {
      throw new Error("No drafted players found");
    }
    if (args.classesByPlayer.length !== draftedPlayers.length) {
      throw new Error("Classes must include every drafted player");
    }

    const classByPlayerId = new Map(
      args.classesByPlayer.map((entry) => [
        entry.playerId,
        normalizeDraftClassForType(draft.type, entry.className),
      ])
    );
    const seenPlayerIds = new Set(args.classesByPlayer.map((entry) => entry.playerId));
    if (seenPlayerIds.size !== args.classesByPlayer.length) {
      throw new Error("Duplicate player class entries are not allowed");
    }

    const normalizedClassesByPlayer: {
      playerId: typeof draftedPlayers[number]["_id"];
      discordUserId: string;
      className: string;
    }[] = [];
    const existingBans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const bannedClasses = new Set(
      existingBans.map((ban) =>
        normalizeDraftClassForType(draft.type, ban.className)
      )
    );

    for (const player of draftedPlayers) {
      const className = classByPlayerId.get(player._id);
      if (!className) {
        throw new Error("Missing class entry for a drafted player");
      }
      if (!isValidDraftClassForType(draft.type, className)) {
        throw new Error(`Invalid class: ${className}`);
      }
      if (bannedClasses.has(className)) {
        throw new Error(`Class is banned: ${className}`);
      }
      normalizedClassesByPlayer.push({
        playerId: player._id,
        discordUserId: player.discordUserId,
        className,
      });
    }

    const existingFights = await ctx.db
      .query("draftFights")
      .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
      .collect();
    const nextFightNumber = existingFights.length + 1;

    if (nextFightNumber > MAX_FIGHTS) {
      throw new Error("Maximum fights already recorded");
    }

    const team1WinsBefore = existingFights.filter((fight) => fight.winnerTeam === 1).length;
    const team2WinsBefore = existingFights.filter((fight) => fight.winnerTeam === 2).length;
    if (team1WinsBefore >= REQUIRED_WINS || team2WinsBefore >= REQUIRED_WINS) {
      throw new Error("Set is already complete");
    }

    await ctx.db.insert("draftFights", {
      draftId: args.draftId,
      fightNumber: nextFightNumber,
      winnerTeam: args.winnerTeam,
      classesByPlayer: normalizedClassesByPlayer,
      submittedBy: callerPlayer.discordUserId,
    });

    for (const entry of normalizedClassesByPlayer) {
      await ctx.db.patch(entry.playerId, { selectedClass: entry.className });
    }

    const team1Wins = team1WinsBefore + (args.winnerTeam === 1 ? 1 : 0);
    const team2Wins = team2WinsBefore + (args.winnerTeam === 2 ? 1 : 0);
    const pendingWinnerTeam =
      team1Wins >= REQUIRED_WINS ? 1 : team2Wins >= REQUIRED_WINS ? 2 : undefined;

    await ctx.db.patch(args.draftId, {
      team1FightWins: team1Wins,
      team2FightWins: team2Wins,
      setScore: buildSetScore(team1Wins, team2Wins),
      pendingWinnerTeam,
    });
  },
});

export const updateFightWinner = mutation({
  args: {
    draftId: v.id("drafts"),
    fightNumber: v.number(),
    winnerTeam: v.union(v.literal(1), v.literal(2)),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "complete") throw new Error("Draft is not complete");
    if (!draft.gameStarted) throw new Error("Game has not started");
    if (isSetFinalized(draft)) throw new Error("Set is already finalized");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can edit fight winners");
    }

    const fight = await ctx.db
      .query("draftFights")
      .withIndex("by_draft_fight", (q) =>
        q.eq("draftId", args.draftId).eq("fightNumber", args.fightNumber)
      )
      .unique();
    if (!fight) throw new Error("Fight not found");

    await ctx.db.patch(fight._id, { winnerTeam: args.winnerTeam });

    const recomputed = await recomputeDraftScoreFromFights(ctx, args.draftId);
    await ctx.db.patch(args.draftId, {
      team1FightWins: recomputed.team1Wins,
      team2FightWins: recomputed.team2Wins,
      setScore: recomputed.setScore,
      pendingWinnerTeam: recomputed.pendingWinnerTeam,
    });
  },
});

export const finalizeSetResult = mutation({
  args: {
    draftId: v.id("drafts"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "complete") throw new Error("Draft is not complete");
    if (!draft.gameStarted) throw new Error("Game has not started");
    if (isSetFinalized(draft)) throw new Error("Set is already finalized");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can finalize the set");
    }

    const recomputed = await recomputeDraftScoreFromFights(ctx, args.draftId);
    const winnerToFinalize = draft.pendingWinnerTeam ?? recomputed.pendingWinnerTeam;
    if (winnerToFinalize === undefined) {
      throw new Error("Set winner is not ready to finalize");
    }

    const now = Date.now();
    await ctx.db.patch(args.draftId, {
      winnerTeam: winnerToFinalize,
      pendingWinnerTeam: winnerToFinalize,
      setFinalizedAt: now,
      setFinalizedBy: callerPlayer.discordUserId,
      team1FightWins: recomputed.team1Wins,
      team2FightWins: recomputed.team2Wins,
      setScore: recomputed.setScore,
      resultStatus: "unverified",
      resultModeratedBy: undefined,
      resultModeratedAt: undefined,
      resultModerationNote: undefined,
      winnerOverriddenBy: undefined,
      winnerOverriddenAt: undefined,
      winnerOverrideNote: undefined,
    });
    await queueDraftReviewNotification(ctx, {
      _id: args.draftId,
      winnerTeam: winnerToFinalize,
      resultStatus: "unverified",
      reviewNotificationSentAt: draft.reviewNotificationSentAt,
    });
  },
});

export const beginGame = mutation({
  args: {
    draftId: v.id("drafts"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "complete") throw new Error("Draft is not complete");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can begin the game");
    }

    await ctx.db.patch(args.draftId, {
      gameStarted: true,
    });
  },
});

async function undoRandomTeamsAction(
  ctx: MutationCtx,
  draft: Doc<"drafts">
): Promise<void> {
  const canUndo =
    draft.status === "realm_pick" ||
    draft.status === "banning" ||
    (draft.status === "complete" && !draft.gameStarted);
  if (!canUndo) throw new Error("Nothing to undo in current phase");

  const bans = await ctx.db
    .query("draftBans")
    .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
    .collect();
  const captainBans = bans.filter((ban) => ban.source === "captain");
  const lastBan = captainBans[captainBans.length - 1];
  if (lastBan) {
    await ctx.db.delete(lastBan._id);
    await ctx.db.patch(draft._id, {
      status: "banning",
      currentBanIndex: captainBans.length - 1,
      activeBanPhase: "initial",
    });
    return;
  }

  if (!draft.team1Realm && !draft.team2Realm) {
    throw new Error("Rolled teams are final and cannot be undone");
  }

  const secondRealmTeam = draft.firstRealmPickTeam === 1 ? 2 : 1;
  const bothRealmsPicked = !!draft.team1Realm && !!draft.team2Realm;
  const teamToClear = bothRealmsPicked ? secondRealmTeam : draft.firstRealmPickTeam;
  await ctx.db.patch(draft._id, {
    status: "realm_pick",
    [teamToClear === 1 ? "team1Realm" : "team2Realm"]: undefined,
    currentBanIndex: undefined,
    activeBanPhase: undefined,
  });
}

export const undoLastAction = mutation({
  args: {
    draftId: v.id("drafts"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can undo");
    }

    if (draft.teamFormation === "random") {
      await undoRandomTeamsAction(ctx, draft);
      return;
    }

    if (draft.status === "complete" && !draft.gameStarted) {
      const lastPickIndex = draft.currentPickIndex! - 1;
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
        .collect();
      const lastPicked = players.find(
        (p) => p.pickOrder === draft.currentPickIndex
      );
      if (lastPicked) {
        await ctx.db.patch(lastPicked._id, {
          team: undefined,
          pickOrder: undefined,
        });
      }
      await ctx.db.patch(args.draftId, {
        status: "drafting",
        currentPickIndex: lastPickIndex,
      });
      return;
    }

    if (draft.status === "drafting") {
      const atInitialBanBoundary = draft.currentPickIndex === 0;
      const atDeferredBanBoundary =
        draft.deferredBanTriggered &&
        typeof draft.deferredBanTriggerPickCount === "number" &&
        draft.currentPickIndex === draft.deferredBanTriggerPickCount;
      if (atInitialBanBoundary || atDeferredBanBoundary) {
        const bans = await ctx.db
          .query("draftBans")
          .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
          .collect();
        const boundaryPhase: "initial" | "deferred" = atInitialBanBoundary
          ? "initial"
          : "deferred";
        const boundaryBanSequence =
          boundaryPhase === "initial"
            ? draft.initialBanSequence ?? draft.banSequence
            : draft.deferredBanSequence ?? draft.banSequence;
        const phaseCaptainBans = bans.filter(
          (ban) => ban.source === "captain" && (ban.phase ?? "initial") === boundaryPhase
        );
        if (phaseCaptainBans.length > 0) {
          const lastBan = phaseCaptainBans[phaseCaptainBans.length - 1];
          await ctx.db.delete(lastBan._id);
          await ctx.db.patch(args.draftId, {
            status: "banning",
            banSequence: boundaryBanSequence,
            currentBanIndex: (boundaryBanSequence?.length ?? 1) - 1,
            pickSequence: atInitialBanBoundary ? undefined : draft.pickSequence,
            currentPickIndex: atInitialBanBoundary ? undefined : draft.currentPickIndex,
            activeBanPhase: boundaryPhase,
          });
        }
        return;
      }

      const prevPickIndex = draft.currentPickIndex! - 1;
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
        .collect();
      const lastPicked = players.find(
        (p) => p.pickOrder === draft.currentPickIndex
      );
      if (lastPicked) {
        await ctx.db.patch(lastPicked._id, {
          team: undefined,
          pickOrder: undefined,
        });
      }
      await ctx.db.patch(args.draftId, {
        currentPickIndex: prevPickIndex,
      });
      return;
    }

    if (draft.status === "banning") {
      const bans = await ctx.db
        .query("draftBans")
        .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
        .collect();
      if ((draft.currentBanIndex ?? 0) === 0) {
        if (draft.activeBanPhase === "deferred") {
          const players = await ctx.db
            .query("draftPlayers")
            .withIndex("by_draft", (q) => q.eq("draftId", args.draftId))
            .collect();
          const triggeringPickIndex = draft.currentPickIndex ?? 0;
          const triggeringPickedPlayer = players.find(
            (p) => p.pickOrder === triggeringPickIndex
          );
          if (triggeringPickedPlayer) {
            await ctx.db.patch(triggeringPickedPlayer._id, {
              team: undefined,
              pickOrder: undefined,
            });
          }
          await ctx.db.patch(args.draftId, {
            status: "drafting",
            banSequence: draft.initialBanSequence ?? draft.banSequence,
            currentPickIndex: Math.max(0, triggeringPickIndex - 1),
            currentBanIndex: undefined,
            activeBanPhase: undefined,
            deferredBanTriggered: false,
          });
          return;
        }
        if (draft.type === "traditional") {
          const secondRealmTeam = draft.firstRealmPickTeam === 1 ? 2 : 1;
          const realmToClear = secondRealmTeam === 1 ? "team1Realm" : "team2Realm";
          await ctx.db.patch(args.draftId, {
            status: "realm_pick",
            [realmToClear]: undefined,
            currentBanIndex: undefined,
            activeBanPhase: undefined,
          });
        } else {
          await ctx.db.patch(args.draftId, {
            status: "coin_flip",
            coinFlipChoice: undefined,
            firstPickTeam: undefined,
            banSequence: undefined,
            initialBanSequence: undefined,
            currentBanIndex: undefined,
            activeBanPhase: undefined,
            pickSequence: undefined,
            currentPickIndex: undefined,
            deferredBanSequence: undefined,
            deferredBanTriggerPickCount: undefined,
            deferredBanTriggered: false,
          });
        }
        return;
      }
      const activePhase = draft.activeBanPhase ?? "initial";
      const phaseCaptainBans = bans.filter(
        (ban) => ban.source === "captain" && (ban.phase ?? "initial") === activePhase
      );
      const lastBan = phaseCaptainBans[phaseCaptainBans.length - 1];
      if (!lastBan) {
        throw new Error("No captain ban found for current phase");
      }
      await ctx.db.delete(lastBan._id);
      await ctx.db.patch(args.draftId, {
        currentBanIndex: draft.currentBanIndex! - 1,
      });
      return;
    }

    if (draft.status === "realm_pick") {
      const hasAnyRealm = !!draft.team1Realm || !!draft.team2Realm;
      if (!hasAnyRealm) {
        await ctx.db.patch(args.draftId, {
          status: "coin_flip",
          coinFlipChoice: undefined,
          firstPickTeam: undefined,
          firstRealmPickTeam: undefined,
          banSequence: undefined,
          initialBanSequence: undefined,
          currentBanIndex: undefined,
          activeBanPhase: undefined,
          pickSequence: undefined,
          currentPickIndex: undefined,
          deferredBanSequence: undefined,
          deferredBanTriggerPickCount: undefined,
          deferredBanTriggered: false,
        });
      } else {
        const realmToClear =
          draft.firstRealmPickTeam === 1 ? "team1Realm" : "team2Realm";
        await ctx.db.patch(args.draftId, {
          [realmToClear]: undefined,
        });
      }
      return;
    }

    throw new Error("Nothing to undo in current phase");
  },
});

export const setWinner = mutation({
  args: {
    draftId: v.id("drafts"),
    winnerTeam: v.union(v.literal(1), v.literal(2)),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "complete") throw new Error("Draft is not complete");

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can set the winner");
    }

    await ctx.db.patch(args.draftId, {
      winnerTeam: args.winnerTeam,
      pendingWinnerTeam: args.winnerTeam,
      setFinalizedAt: Date.now(),
      setFinalizedBy: callerPlayer.discordUserId,
      resultStatus: "unverified",
      resultModeratedBy: undefined,
      resultModeratedAt: undefined,
      resultModerationNote: undefined,
    });
    await queueDraftReviewNotification(ctx, {
      _id: args.draftId,
      winnerTeam: args.winnerTeam,
      resultStatus: "unverified",
      reviewNotificationSentAt: draft.reviewNotificationSentAt,
    });
  },
});

export const adminReplaceDraftFights = mutation({
  args: {
    shortId: v.string(),
    fights: v.array(
      v.object({
        winnerTeam: v.union(v.literal(1), v.literal(2)),
        classesByPlayer: v.array(
          v.object({
            playerId: v.id("draftPlayers"),
            className: v.string(),
            substituteMode: v.optional(v.union(v.literal("known"), v.literal("manual"))),
            substituteDiscordUserId: v.optional(v.string()),
            substituteDisplayName: v.optional(v.string()),
            substituteAvatarUrl: v.optional(v.string()),
          })
        ),
      })
    ),
    submittedBy: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", args.shortId))
      .unique();
    if (!draft) throw new Error("Draft not found");
    if (draft.status !== "complete") throw new Error("Only completed drafts can be edited");

    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();
    const draftedPlayers = players.filter((p) => p.team !== undefined);
    const playerById = new Map(players.map((p) => [p._id, p]));

    if (args.fights.length === 0) throw new Error("At least one fight is required");
    if (args.fights.length > MAX_FIGHTS) throw new Error("Too many fights");

    const existingFights = await ctx.db
      .query("draftFights")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();
    for (const fight of existingFights) {
      await ctx.db.delete(fight._id);
    }

    let team1Wins = 0;
    let team2Wins = 0;

    for (let index = 0; index < args.fights.length; index += 1) {
      const fight = args.fights[index];
      if (fight.classesByPlayer.length !== draftedPlayers.length) {
        throw new Error("Each fight must include classes for all drafted players");
      }
      const seenPlayerIds = new Set(
        fight.classesByPlayer.map((entry) => entry.playerId)
      );
      if (seenPlayerIds.size !== fight.classesByPlayer.length) {
        throw new Error("Duplicate player class entries are not allowed");
      }

      const classByPlayerId = new Map(
        fight.classesByPlayer.map((entry) => [entry.playerId, entry.className])
      );
      const entryByPlayerId = new Map(
        fight.classesByPlayer.map((entry) => [entry.playerId, entry])
      );
      const normalizedClassesByPlayer: {
        playerId: typeof draftedPlayers[number]["_id"];
        discordUserId: string;
        className: string;
        substituteMode?: "known" | "manual";
        substituteDiscordUserId?: string;
        substituteDisplayName?: string;
        substituteAvatarUrl?: string;
      }[] = [];

      for (const draftedPlayer of draftedPlayers) {
        const className = classByPlayerId.get(draftedPlayer._id);
        if (!className) throw new Error("Missing player class assignment");
        const normalizedClassName = normalizeDraftClassForType(draft.type, className);
        if (!isValidDraftClassForType(draft.type, normalizedClassName)) {
          throw new Error(`Invalid class: ${className}`);
        }
        const classEntry = entryByPlayerId.get(draftedPlayer._id);
        if (!classEntry) throw new Error("Missing player class assignment");
        if (!normalizedClassName) throw new Error("Player class cannot be empty");

        const substituteMode = classEntry.substituteMode;
        const substituteDiscordUserId = classEntry.substituteDiscordUserId?.trim();
        const substituteDisplayName = classEntry.substituteDisplayName?.trim();
        const substituteAvatarUrl = classEntry.substituteAvatarUrl?.trim();

        if (substituteMode === "known") {
          if (!substituteDiscordUserId) {
            throw new Error("Known substitute requires a discord user id");
          }
          if (!substituteDisplayName) {
            throw new Error("Known substitute requires a display name");
          }
        } else if (substituteMode === "manual") {
          if (!substituteDisplayName) {
            throw new Error("Manual substitute requires a display name");
          }
          if (substituteDiscordUserId) {
            throw new Error("Manual substitute cannot include a discord user id");
          }
          if (substituteAvatarUrl) {
            throw new Error("Manual substitute cannot include an avatar url");
          }
        } else if (substituteDiscordUserId || substituteDisplayName || substituteAvatarUrl) {
          throw new Error("Substitute mode is required when substitute details are provided");
        }

        normalizedClassesByPlayer.push({
          playerId: draftedPlayer._id,
          discordUserId: draftedPlayer.discordUserId,
          className: normalizedClassName,
          substituteMode: substituteMode ?? undefined,
          substituteDiscordUserId:
            substituteMode === "known" ? substituteDiscordUserId : undefined,
          substituteDisplayName:
            substituteMode === "known" || substituteMode === "manual"
              ? substituteDisplayName
              : undefined,
          substituteAvatarUrl:
            substituteMode === "known" ? sanitizeAvatarUrl(substituteAvatarUrl) : undefined,
        });
      }

      await ctx.db.insert("draftFights", {
        draftId: draft._id,
        fightNumber: index + 1,
        winnerTeam: fight.winnerTeam,
        classesByPlayer: normalizedClassesByPlayer,
        submittedBy: args.submittedBy,
      });

      if (fight.winnerTeam === 1) team1Wins += 1;
      else team2Wins += 1;
      if (
        index < args.fights.length - 1 &&
        (team1Wins >= REQUIRED_WINS || team2Wins >= REQUIRED_WINS)
      ) {
        throw new Error("Cannot record fights after set is complete");
      }
    }

    const finalWinnerTeam =
      team1Wins >= REQUIRED_WINS ? 1 : team2Wins >= REQUIRED_WINS ? 2 : undefined;
    if (!finalWinnerTeam) {
      throw new Error("At least one team must reach 3 wins");
    }

    const lastFight = args.fights[args.fights.length - 1];
    for (const classEntry of lastFight.classesByPlayer) {
      const player = playerById.get(classEntry.playerId);
      if (player) {
        await ctx.db.patch(player._id, { selectedClass: classEntry.className });
      }
    }

    await ctx.db.patch(draft._id, {
      winnerTeam: finalWinnerTeam,
      pendingWinnerTeam: finalWinnerTeam,
      setFinalizedAt: Date.now(),
      setFinalizedBy: args.submittedBy,
      team1FightWins: team1Wins,
      team2FightWins: team2Wins,
      setScore: buildSetScore(team1Wins, team2Wins),
      resultStatus: "unverified",
      resultModeratedBy: undefined,
      resultModeratedAt: undefined,
      resultModerationNote: undefined,
      winnerOverriddenBy: undefined,
      winnerOverriddenAt: undefined,
      winnerOverrideNote: undefined,
    });
    await queueDraftReviewNotification(ctx, {
      _id: draft._id,
      winnerTeam: finalWinnerTeam,
      resultStatus: "unverified",
      reviewNotificationSentAt: draft.reviewNotificationSentAt,
    });
  },
});

export const getDraftsForModeration = query({
  args: {},
  handler: async (ctx) => {
    const unverifiedDrafts = await ctx.db
      .query("drafts")
      .withIndex("by_status_resultStatus", (q) =>
        q.eq("status", "complete").eq("resultStatus", "unverified")
      )
      .collect();

    const legacyUnverified = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status", (q) => q.eq("status", "complete"))
        .collect()
    ).filter(
      (draft) =>
        draft.winnerTeam !== undefined && draft.resultStatus === undefined
    );

    const pendingById = new Map<string, (typeof unverifiedDrafts)[number]>();
    for (const draft of [...unverifiedDrafts, ...legacyUnverified]) {
      if (draft.winnerTeam !== undefined) {
        pendingById.set(draft._id, draft);
      }
    }
    const pending = Array.from(pendingById.values());

    const results = [];
    for (const draft of pending) {
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      results.push({
        _id: draft._id,
        shortId: draft.shortId,
        type: draft.type,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        winnerTeam: draft.winnerTeam,
        createdBy: draft.createdBy,
        createdByDisplayName: draft.createdByDisplayName,
        createdByAvatarUrl: draft.createdByAvatarUrl,
        resultStatus: draft.resultStatus ?? "unverified",
        team1FightWins: draft.team1FightWins ?? 0,
        team2FightWins: draft.team2FightWins ?? 0,
        setScore:
          draft.setScore ??
          buildSetScore(
            draft.team1FightWins ?? 0,
            draft.team2FightWins ?? 0
          ),
        _creationTime: draft._creationTime,
        fights: fights
          .sort((a, b) => a.fightNumber - b.fightNumber)
          .map((fight) => ({
            fightNumber: fight.fightNumber,
            winnerTeam: fight.winnerTeam,
            classesByPlayer: fight.classesByPlayer,
          })),
        players: players.map((p) => ({
          _id: p._id,
          discordUserId: p.discordUserId,
          displayName: p.displayName,
          avatarUrl: p.avatarUrl,
          team: p.team,
          isCaptain: p.isCaptain,
          selectedClass: p.selectedClass,
        })),
      });
    }

    return results.sort((a, b) => b._creationTime - a._creationTime);
  },
});

export const getReviewedDraftsForModeration = query({
  args: {},
  handler: async (ctx) => {
    const verifiedDrafts = await ctx.db
      .query("drafts")
      .withIndex("by_status_resultStatus", (q) =>
        q.eq("status", "complete").eq("resultStatus", "verified")
      )
      .collect();
    const voidedDrafts = await ctx.db
      .query("drafts")
      .withIndex("by_status_resultStatus", (q) =>
        q.eq("status", "complete").eq("resultStatus", "voided")
      )
      .collect();

    const reviewed = [...verifiedDrafts, ...voidedDrafts]
      .filter((draft) => draft.winnerTeam !== undefined)
      .sort((a, b) => b._creationTime - a._creationTime)
      .slice(0, 50);

    const results = [];
    for (const draft of reviewed) {
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      results.push({
        _id: draft._id,
        shortId: draft.shortId,
        type: draft.type,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        winnerTeam: draft.winnerTeam,
        createdBy: draft.createdBy,
        createdByDisplayName: draft.createdByDisplayName,
        createdByAvatarUrl: draft.createdByAvatarUrl,
        resultStatus: draft.resultStatus,
        resultModeratedAt: draft.resultModeratedAt,
        resultModeratedBy: draft.resultModeratedBy,
        team1FightWins: draft.team1FightWins ?? 0,
        team2FightWins: draft.team2FightWins ?? 0,
        setScore:
          draft.setScore ??
          buildSetScore(
            draft.team1FightWins ?? 0,
            draft.team2FightWins ?? 0
          ),
        _creationTime: draft._creationTime,
        fights: fights
          .sort((a, b) => a.fightNumber - b.fightNumber)
          .map((fight) => ({
            fightNumber: fight.fightNumber,
            winnerTeam: fight.winnerTeam,
            classesByPlayer: fight.classesByPlayer,
          })),
        players: players.map((p) => ({
          _id: p._id,
          discordUserId: p.discordUserId,
          displayName: p.displayName,
          avatarUrl: p.avatarUrl,
          team: p.team,
          isCaptain: p.isCaptain,
          selectedClass: p.selectedClass,
        })),
      });
    }

    return results;
  },
});

export const getVerifiedDraftResults = query({
  args: {},
  handler: async (ctx) => {
    const verified = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status_resultStatus", (q) =>
          q.eq("status", "complete").eq("resultStatus", "verified")
        )
        .collect()
    ).filter((draft) => draft.winnerTeam !== undefined);

    const results = [];
    for (const draft of verified) {
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      results.push({
        _id: draft._id,
        shortId: draft.shortId,
        type: draft.type,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        teamFormation: draft.teamFormation,
        winnerTeam: draft.winnerTeam,
        resultStatus: draft.resultStatus,
        team1FightWins: draft.team1FightWins ?? 0,
        team2FightWins: draft.team2FightWins ?? 0,
        setScore:
          draft.setScore ??
          buildSetScore(
            draft.team1FightWins ?? 0,
            draft.team2FightWins ?? 0
          ),
        _creationTime: draft._creationTime,
        team1Realm: draft.team1Realm,
        team2Realm: draft.team2Realm,
        fights: fights
          .sort((a, b) => a.fightNumber - b.fightNumber)
          .map((fight) => ({
            fightNumber: fight.fightNumber,
            winnerTeam: fight.winnerTeam,
            classesByPlayer: fight.classesByPlayer,
          })),
        players: players.map((p) => ({
          _id: p._id,
          discordUserId: p.discordUserId,
          displayName: p.displayName,
          avatarUrl: p.avatarUrl,
          team: p.team,
          isCaptain: p.isCaptain,
          selectedClass: p.selectedClass,
        })),
      });
    }

    return results.sort((a, b) => b._creationTime - a._creationTime);
  },
});

export const getCompletedDraftResults = query({
  args: {},
  handler: async (ctx) => {
    const completedDrafts = await ctx.db
      .query("drafts")
      .withIndex("by_status", (q) => q.eq("status", "complete"))
      .collect();

    const results = [];
    for (const draft of completedDrafts) {
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const bans = await ctx.db
        .query("draftBans")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      results.push({
        _id: draft._id,
        shortId: draft.shortId,
        type: draft.type,
        teamSize: draft.teamSize,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        createdBy: draft.createdBy,
        createdByDisplayName: draft.createdByDisplayName,
        createdByAvatarUrl: draft.createdByAvatarUrl,
        winnerTeam: draft.winnerTeam,
        resultStatus: draft.resultStatus ?? "unverified",
        team1FightWins: draft.team1FightWins ?? 0,
        team2FightWins: draft.team2FightWins ?? 0,
        setScore:
          draft.setScore ??
          buildSetScore(
            draft.team1FightWins ?? 0,
            draft.team2FightWins ?? 0
          ),
        _creationTime: draft._creationTime,
        team1Realm: draft.team1Realm,
        team2Realm: draft.team2Realm,
        fights: fights
          .sort((a, b) => a.fightNumber - b.fightNumber)
          .map((fight) => ({
            fightNumber: fight.fightNumber,
            winnerTeam: fight.winnerTeam,
            classesByPlayer: fight.classesByPlayer,
          })),
        players: players.map((p) => ({
          _id: p._id,
          discordUserId: p.discordUserId,
          displayName: p.displayName,
          avatarUrl: p.avatarUrl,
          team: p.team,
          isCaptain: p.isCaptain,
          selectedClass: p.selectedClass,
        })),
        bans: bans.map((b) => ({
          team: b.team,
          className: b.className,
          source: b.source,
        })),
      });
    }

    return results.sort((a, b) => b._creationTime - a._creationTime);
  },
});

export const moderateDraftResult = mutation({
  args: {
    shortId: v.string(),
    action: v.union(
      v.literal("verify"),
      v.literal("void"),
      v.literal("override_team_1"),
      v.literal("override_team_2")
    ),
    moderatedByClerkUserId: v.string(),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", args.shortId))
      .unique();
    if (!draft) {
      throw new Error("Draft not found");
    }
    if (draft.status !== "complete") {
      throw new Error("Only completed drafts can be moderated");
    }
    if (
      draft.winnerTeam === undefined &&
      (args.action === "verify" || args.action === "void")
    ) {
      throw new Error("Draft has no winner to moderate");
    }

    const trimmedNote = args.note?.trim() ? args.note.trim() : undefined;
    const now = Date.now();

    if (args.action === "override_team_1" || args.action === "override_team_2") {
      const winnerTeam = args.action === "override_team_1" ? 1 : 2;
      const previousWinner = draft.winnerTeam;
      const overrideNote = trimmedNote
        ? `Winner override: Team ${previousWinner ?? "none"} -> Team ${winnerTeam}. ${trimmedNote}`
        : `Winner override: Team ${previousWinner ?? "none"} -> Team ${winnerTeam}.`;
      await ctx.db.patch(draft._id, {
        winnerTeam,
        resultStatus: "verified",
        resultModeratedBy: args.moderatedByClerkUserId,
        resultModeratedAt: now,
        resultModerationNote: overrideNote,
        winnerOverriddenBy: args.moderatedByClerkUserId,
        winnerOverriddenAt: now,
        winnerOverrideNote: overrideNote,
      });

      return { shortId: draft.shortId, resultStatus: "verified", winnerTeam };
    }

    const resultStatus = args.action === "verify" ? "verified" : "voided";

    await ctx.db.patch(draft._id, {
      resultStatus,
      resultModeratedBy: args.moderatedByClerkUserId,
      resultModeratedAt: now,
      resultModerationNote: trimmedNote,
    });

    return { shortId: draft.shortId, resultStatus, winnerTeam: draft.winnerTeam };
  },
});

export const cancelDraftByCreator = mutation({
  args: {
    draftId: v.id("drafts"),
    token: v.string(),
    confirmationText: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db.get(args.draftId);
    if (!draft) {
      throw new Error("Draft not found");
    }
    if (draft.status === "cancelled") {
      throw new Error("Draft is already cancelled");
    }
    if (
      draft.status === "complete" &&
      draft.gameStarted &&
      draft.resultStatus === "verified"
    ) {
      throw new Error("Cannot cancel a draft with a started game");
    }

    const callerPlayer = await ctx.db
      .query("draftPlayers")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !callerPlayer ||
      callerPlayer.draftId !== args.draftId ||
      callerPlayer.discordUserId !== draft.createdBy
    ) {
      throw new Error("Only the draft creator can cancel the draft");
    }

    const normalizedConfirmation = args.confirmationText.trim().toLowerCase();
    if (normalizedConfirmation !== CREATOR_CANCEL_CONFIRMATION_TEXT) {
      throw new Error('Type "cancel this draft" to confirm');
    }

    const now = Date.now();
    await ctx.db.patch(draft._id, {
      status: "cancelled",
      cancelledBy: callerPlayer.discordUserId,
      cancelledAt: now,
      cancelReason: "Cancelled by draft creator",
      cancelledFromStatus: draft.status,
      botPostedLink: false,
      botNotifiedCaptains: false,
    });

    return {
      shortId: draft.shortId,
      status: "cancelled" as const,
      cancelledAt: now,
      cancelledBy: callerPlayer.discordUserId,
    };
  },
});

export const cancelDraftAsAdmin = mutation({
  args: {
    shortId: v.string(),
    cancelledByClerkUserId: v.string(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", args.shortId))
      .unique();
    if (!draft) {
      throw new Error("Draft not found");
    }
    if (draft.status === "cancelled") {
      throw new Error("Draft is already cancelled");
    }
    if (
      draft.status === "complete" &&
      draft.gameStarted &&
      draft.resultStatus === "verified"
    ) {
      throw new Error("Cannot cancel a draft with a started game");
    }

    const trimmedReason = args.reason?.trim() ? args.reason.trim() : undefined;
    const now = Date.now();
    await ctx.db.patch(draft._id, {
      status: "cancelled",
      cancelledBy: args.cancelledByClerkUserId,
      cancelledAt: now,
      cancelReason: trimmedReason,
      cancelledFromStatus: draft.status,
      botPostedLink: true,
      botNotifiedCaptains: true,
    });

    return {
      shortId: draft.shortId,
      status: "cancelled" as const,
      cancelledAt: now,
      cancelledBy: args.cancelledByClerkUserId,
      cancelReason: trimmedReason,
    };
  },
});

export const getCancelableDrafts = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const statuses = [
      "setup",
      "coin_flip",
      "realm_pick",
      "banning",
      "drafting",
      "complete",
    ] as const;
    const drafts = [];
    for (const status of statuses) {
      const byStatus = await ctx.db
        .query("drafts")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect();
      drafts.push(...byStatus);
    }

    const results: Array<{
      _id: (typeof drafts)[number]["_id"];
      shortId: string;
      status: string;
      gameStarted?: boolean;
      discordGuildId: string;
      discordGuildName?: string;
      createdBy: string;
      createdByDisplayName?: string;
      createdByAvatarUrl?: string;
      teamSize: number;
      teamFormation?: Doc<"drafts">["teamFormation"];
      playerCount: number;
      assignedCount: number;
      captainCount: number;
      selectedClassCount: number;
      fightCount: number;
      minimumPlayers: number;
      hasEnoughPlayers: boolean;
      ageMinutes: number;
      isLikelyStale: boolean;
      cancelConfidence: "safe" | "probably_abandoned" | "needs_review";
      cancelReasons: string[];
      _creationTime: number;
    }> = [];
    const draftMetrics: Array<{
      draft: (typeof drafts)[number];
      playerCount: number;
      assignedCount: number;
      captainCount: number;
      selectedClassCount: number;
      fightCount: number;
      minimumPlayers: number;
      hasEnoughPlayers: boolean;
      ageMinutes: number;
      isLikelyStale: boolean;
    }> = [];

    for (const draft of drafts) {
      if (draft.status === "complete" && draft.gameStarted) continue;
      if (
        draft.status === "complete" &&
        (draft.resultStatus === "verified" || draft.resultStatus === "voided")
      ) {
        continue;
      }

      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const captainCount = players.filter((player) => player.isCaptain).length;
      const assignedCount = players.filter(
        (player) => player.team !== undefined
      ).length;
      const selectedClassCount = players.filter(
        (player) => !!player.selectedClass?.trim()
      ).length;
      const fightCount = fights.length;
      const ageMinutes = Math.floor((now - draft._creationTime) / 60000);
      const minimumPlayers = draft.teamSize * 2;
      const hasEnoughPlayers = players.length >= minimumPlayers;
      const hasNoMeaningfulProgress =
        assignedCount === 0 &&
        selectedClassCount === 0 &&
        fightCount === 0 &&
        captainCount === 0;
      const isLikelyStale = ageMinutes >= 30 && hasNoMeaningfulProgress;
      draftMetrics.push({
        draft,
        playerCount: players.length,
        assignedCount,
        captainCount,
        selectedClassCount,
        fightCount,
        minimumPlayers,
        hasEnoughPlayers,
        ageMinutes,
        isLikelyStale,
      });
    }

    for (const row of draftMetrics) {
      const draft = row.draft;
      const {
        playerCount,
        assignedCount,
        captainCount,
        selectedClassCount,
        fightCount,
        minimumPlayers,
        hasEnoughPlayers,
        ageMinutes,
        isLikelyStale,
      } = row;
      const hasNoMeaningfulProgress =
        assignedCount === 0 &&
        selectedClassCount === 0 &&
        fightCount === 0 &&
        captainCount === 0;

      const isEarlyStage =
        draft.status === "setup" || draft.status === "coin_flip";
      const isMidStage =
        draft.status === "realm_pick" ||
        draft.status === "banning" ||
        draft.status === "drafting";

      const cancelReasons: string[] = [];
      let cancelConfidence: "safe" | "probably_abandoned" | "needs_review";

      const hasAnyProgress =
        assignedCount > 0 ||
        selectedClassCount > 0 ||
        fightCount > 0 ||
        captainCount > 0;
      const newerSameGuildDrafts = draftMetrics.filter(
        (other) =>
          other.draft._id !== draft._id &&
          other.draft.discordGuildId === draft.discordGuildId &&
          other.draft.status !== "cancelled" &&
          other.draft._creationTime > draft._creationTime
      );
      const newerSameCreatorInGuild = newerSameGuildDrafts.filter(
        (other) => other.draft.createdBy === draft.createdBy
      );
      const closeParallelStarts = draftMetrics.filter(
        (other) =>
          other.draft._id !== draft._id &&
          other.draft.discordGuildId === draft.discordGuildId &&
          other.draft.status !== "cancelled" &&
          Math.abs(other.draft._creationTime - draft._creationTime) <= 10 * 60 * 1000
      );
      const hasNewerParallelStart = closeParallelStarts.some(
        (other) => other.draft._creationTime > draft._creationTime
      );

      if (
        newerSameCreatorInGuild.length > 0 &&
        fightCount === 0 &&
        selectedClassCount === 0
      ) {
        cancelConfidence = "safe";
        cancelReasons.push("A newer draft by the same creator exists in this guild");
        cancelReasons.push("No fights or class selections on this draft");
      } else if (
        newerSameGuildDrafts.length > 0 &&
        hasNoMeaningfulProgress &&
        fightCount === 0
      ) {
        cancelConfidence = "safe";
        cancelReasons.push("A newer draft exists in this guild");
        cancelReasons.push("This one has no meaningful progress");
      } else if (
        hasNewerParallelStart &&
        fightCount === 0 &&
        assignedCount === 0 &&
        selectedClassCount === 0
      ) {
        cancelConfidence = "safe";
        cancelReasons.push("Multiple drafts were started around the same time");
        cancelReasons.push("This appears to be the older duplicate");
      } else if (isEarlyStage && ageMinutes >= 180 && hasNoMeaningfulProgress) {
        cancelConfidence = "safe";
        cancelReasons.push(
          `Stuck in ${draft.status.replace("_", " ")} for over 3 hours`
        );
        if (playerCount === 0) cancelReasons.push("No players joined");
        else cancelReasons.push("No teams formed, no classes picked");
      } else if (
        isEarlyStage &&
        ageMinutes >= 360 &&
        !hasEnoughPlayers &&
        assignedCount === 0 &&
        captainCount === 0 &&
        selectedClassCount === 0 &&
        fightCount === 0
      ) {
        cancelConfidence = "safe";
        cancelReasons.push(
          `Low participation for over 6 hours in ${draft.status.replace(
            "_",
            " "
          )}`
        );
        cancelReasons.push(`Only ${playerCount}/${minimumPlayers} players`);
      } else if (
        isMidStage &&
        ageMinutes >= 360 &&
        assignedCount === 0 &&
        fightCount === 0 &&
        selectedClassCount === 0
      ) {
        cancelConfidence = "safe";
        cancelReasons.push(
          `Stuck in ${draft.status.replace("_", " ")} for over 6 hours`
        );
        cancelReasons.push("No classes or fights recorded");
      } else if (
        !hasEnoughPlayers &&
        fightCount === 0 &&
        selectedClassCount === 0 &&
        (isEarlyStage || isMidStage)
      ) {
        cancelConfidence = "probably_abandoned";
        cancelReasons.push(`Lobby not filled (${playerCount}/${minimumPlayers} players)`);
        cancelReasons.push("No classes or fights recorded");
      } else if (isEarlyStage && ageMinutes >= 30 && hasNoMeaningfulProgress) {
        cancelConfidence = "probably_abandoned";
        cancelReasons.push(
          `In ${draft.status.replace("_", " ")} for ${ageMinutes} minutes with no progress`
        );
      } else if (isMidStage && ageMinutes >= 120 && fightCount === 0) {
        cancelConfidence = "probably_abandoned";
        cancelReasons.push(
          `In ${draft.status.replace("_", " ")} for over 2 hours`
        );
        cancelReasons.push("No fights started");
      } else if (ageMinutes >= 1440 && !hasAnyProgress && fightCount === 0) {
        cancelConfidence = "probably_abandoned";
        cancelReasons.push("Over 24 hours old with no meaningful progress");
      } else if (draft.status === "complete" && !draft.gameStarted) {
        cancelConfidence = "probably_abandoned";
        cancelReasons.push("Completed without a game starting");
      } else {
        cancelConfidence = "needs_review";
        if (ageMinutes < 30) cancelReasons.push("Recently created");
        else
          cancelReasons.push(
            `${Math.floor(ageMinutes / 60)}h ${ageMinutes % 60}m old`
          );
        if (fightCount > 0)
          cancelReasons.push(
            `${fightCount} fight${fightCount === 1 ? "" : "s"} played`
          );
        if (assignedCount > 0)
          cancelReasons.push(`${assignedCount} players on teams`);
        if (selectedClassCount > 0)
          cancelReasons.push(`${selectedClassCount} classes picked`);
      }

      results.push({
        _id: draft._id,
        shortId: draft.shortId,
        status: draft.status,
        gameStarted: draft.gameStarted,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        createdBy: draft.createdBy,
        createdByDisplayName: draft.createdByDisplayName,
        createdByAvatarUrl: draft.createdByAvatarUrl,
        teamSize: draft.teamSize,
        teamFormation: draft.teamFormation,
        playerCount,
        assignedCount,
        captainCount,
        selectedClassCount,
        fightCount,
        minimumPlayers,
        hasEnoughPlayers,
        ageMinutes,
        isLikelyStale,
        cancelConfidence,
        cancelReasons,
        _creationTime: draft._creationTime,
      });
    }

    const confidenceOrder = {
      safe: 0,
      probably_abandoned: 1,
      needs_review: 2,
    };
    return results.sort((a, b) => {
      const aOrder = confidenceOrder[a.cancelConfidence];
      const bOrder = confidenceOrder[b.cancelConfidence];
      if (aOrder !== bOrder) return aOrder - bOrder;
      return b._creationTime - a._creationTime;
    });
  },
});

export const getCancelledDraftsForAdmin = query({
  args: {},
  handler: async (ctx) => {
    const CANCELLED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - CANCELLED_RETENTION_MS;
    const draftsWithCancelledAt = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status_cancelledAt", (q) =>
          q.eq("status", "cancelled").gte("cancelledAt", cutoff)
        )
        .collect()
    ).filter(
      (draft) =>
        typeof draft.cancelledAt === "number" && draft.cancelledAt >= cutoff
    );
    const legacyDrafts = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status", (q) => q.eq("status", "cancelled"))
        .collect()
    ).filter(
      (draft) =>
        draft.cancelledAt === undefined && draft._creationTime >= cutoff
    );
    const drafts = [...draftsWithCancelledAt, ...legacyDrafts];

    const results = [];
    for (const draft of drafts) {
      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      const assignedCount = players.filter(
        (player) => player.team !== undefined
      ).length;
      const selectedClassCount = players.filter(
        (player) => !!player.selectedClass?.trim()
      ).length;

      const cancelledAt = draft.cancelledAt ?? draft._creationTime;

      results.push({
        _id: draft._id,
        shortId: draft.shortId,
        cancelledAt,
        cancelledBy: draft.cancelledBy,
        cancelReason: draft.cancelReason,
        cancelledFromStatus: draft.cancelledFromStatus,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        createdBy: draft.createdBy,
        createdByDisplayName: draft.createdByDisplayName,
        playerCount: players.length,
        assignedCount,
        selectedClassCount,
        fightCount: fights.length,
        _creationTime: draft._creationTime,
      });
    }

    return results.sort((a, b) => b.cancelledAt - a.cancelledAt);
  },
});

export const restoreCancelledDraftAsAdmin = mutation({
  args: {
    shortId: v.string(),
    restoredByClerkUserId: v.string(),
  },
  handler: async (ctx, args) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", args.shortId))
      .unique();
    if (!draft) {
      throw new Error("Draft not found");
    }
    if (draft.status !== "cancelled") {
      throw new Error("Only cancelled drafts can be restored");
    }

    const restoreStatus = draft.cancelledFromStatus ?? "setup";
    await ctx.db.patch(draft._id, {
      status: restoreStatus,
      cancelledBy: undefined,
      cancelledAt: undefined,
      cancelReason: undefined,
      cancelledFromStatus: undefined,
    });

    return {
      shortId: draft.shortId,
      status: restoreStatus,
      restoredBy: args.restoredByClerkUserId,
      restoredAt: Date.now(),
    };
  },
});

export const purgeExpiredCancelledDrafts = mutation({
  args: {
    retentionDays: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const retentionDays =
      typeof args.retentionDays === "number" && args.retentionDays > 0
        ? args.retentionDays
        : 90;
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

    const expiredWithCancelledAt = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status_cancelledAt", (q) =>
          q.eq("status", "cancelled").lt("cancelledAt", cutoff)
        )
        .collect()
    ).filter(
      (draft) =>
        typeof draft.cancelledAt === "number" && draft.cancelledAt < cutoff
    );
    const expiredLegacy = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status", (q) => q.eq("status", "cancelled"))
        .collect()
    ).filter(
      (draft) =>
        draft.cancelledAt === undefined && draft._creationTime < cutoff
    );
    const cancelledDraftsById = new Map<
      string,
      (typeof expiredWithCancelledAt)[number]
    >();
    for (const draft of [...expiredWithCancelledAt, ...expiredLegacy]) {
      cancelledDraftsById.set(draft._id, draft);
    }
    const cancelledDrafts = Array.from(cancelledDraftsById.values());

    let deletedDrafts = 0;
    for (const draft of cancelledDrafts) {

      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      for (const player of players) {
        await ctx.db.delete(player._id);
      }

      const bans = await ctx.db
        .query("draftBans")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      for (const ban of bans) {
        await ctx.db.delete(ban._id);
      }

      const fights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      for (const fight of fights) {
        await ctx.db.delete(fight._id);
      }

      await ctx.db.delete(draft._id);
      deletedDrafts += 1;
    }

    return { deletedDrafts, retentionDays };
  },
});

/**
 * Dev-only mutation to seed a completed+verified draft directly.
 * Never call this in production.
 */
export const seedVerifiedDraft = mutation({
  args: {
    shortId: v.string(),
    discordGuildId: v.string(),
    discordGuildName: v.optional(v.string()),
    createdBy: v.string(),
    createdByDisplayName: v.optional(v.string()),
    createdByAvatarUrl: v.optional(v.string()),
    winnerTeam: v.union(v.literal(1), v.literal(2)),
    type: v.optional(v.union(v.literal("traditional"), v.literal("pvp"))),
    team1Realm: v.optional(v.string()),
    team2Realm: v.optional(v.string()),
    players: v.array(
      v.object({
        discordUserId: v.string(),
        displayName: v.string(),
        avatarUrl: v.optional(v.string()),
        team: v.union(v.literal(1), v.literal(2)),
        isCaptain: v.boolean(),
      })
    ),
    bans: v.optional(
      v.array(
        v.object({
          team: v.union(v.literal(1), v.literal(2)),
          className: v.string(),
          source: v.optional(v.union(v.literal("captain"), v.literal("auto"))),
        })
      )
    ),
    fightCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const draftType = args.type ?? "traditional";
    const draftData: any = {
      shortId: args.shortId,
      type: draftType,
      status: "complete" as const,
      teamSize: Math.max(
        args.players.filter((p) => p.team === 1).length,
        args.players.filter((p) => p.team === 2).length
      ),
      discordGuildId: args.discordGuildId,
      discordGuildName: args.discordGuildName,
      discordChannelId: "seed-channel",
      createdBy: args.createdBy,
      createdByDisplayName: args.createdByDisplayName,
      createdByAvatarUrl: sanitizeAvatarUrl(args.createdByAvatarUrl),
      winnerTeam: args.winnerTeam,
      pendingWinnerTeam: args.winnerTeam,
      setFinalizedAt: Date.now(),
      setFinalizedBy: args.createdBy,
      resultStatus: "verified" as const,
      resultModeratedBy: "seed-admin",
      resultModeratedAt: Date.now(),
      gameStarted: true,
    };
    if (args.team1Realm) draftData.team1Realm = args.team1Realm;
    if (args.team2Realm) draftData.team2Realm = args.team2Realm;
    const draftId = await ctx.db.insert("drafts", draftData);

    const insertedPlayers: Array<{
      _id: Id<"draftPlayers">;
      discordUserId: string;
      team: 1 | 2;
    }> = [];
    for (const player of args.players) {
      const playerId = await ctx.db.insert("draftPlayers", {
        draftId,
        discordUserId: player.discordUserId,
        displayName: player.displayName,
        avatarUrl: sanitizeAvatarUrl(player.avatarUrl),
        team: player.team,
        isCaptain: player.isCaptain,
        token: `seed-${args.shortId}-${player.discordUserId}`,
      });
      insertedPlayers.push({
        _id: playerId,
        discordUserId: player.discordUserId,
        team: player.team,
      });
    }

    if (args.bans) {
      for (const ban of args.bans) {
        await ctx.db.insert("draftBans", {
          draftId,
          team: ban.team,
          className: ban.className,
          source: ban.source,
        });
      }
    }

    const draftBans = await ctx.db
      .query("draftBans")
      .withIndex("by_draft", (q) => q.eq("draftId", draftId))
      .collect();
    const bannedClassNames = new Set(
      draftBans.map((ban) => ban.className.replace(/\s*\((?:Alb|Mid|Hib)\)$/, ""))
    );

    const fightCount = Math.max(1, Math.min(5, Math.floor(args.fightCount ?? 3)));
    const otherTeam: 1 | 2 = args.winnerTeam === 1 ? 2 : 1;
    const winnerPatternByCount: Record<number, (1 | 2)[]> = {
      1: [args.winnerTeam],
      2: [args.winnerTeam, args.winnerTeam],
      3: [args.winnerTeam, args.winnerTeam, args.winnerTeam],
      4: [args.winnerTeam, otherTeam, args.winnerTeam, args.winnerTeam],
      5: [args.winnerTeam, otherTeam, args.winnerTeam, otherTeam, args.winnerTeam],
    };
    const winnerPattern = winnerPatternByCount[fightCount];

    function randomFrom<T>(items: readonly T[]) {
      return items[Math.floor(Math.random() * items.length)];
    }

    function classPoolForPlayer(player: { team: 1 | 2 }) {
      if (draftType === "pvp") {
        return allClasses;
      }
      const playerRealm = player.team === 1 ? draftData.team1Realm : draftData.team2Realm;
      return classesByRealm[playerRealm] ?? allClasses;
    }

    let team1FightWins = 0;
    let team2FightWins = 0;
    let lastFightClassesByPlayer: Array<{
      playerId: Id<"draftPlayers">;
      discordUserId: string;
      className: string;
    }> = [];
    for (let i = 0; i < fightCount; i += 1) {
      const winnerTeam = winnerPattern[i];
      if (winnerTeam === 1) {
        team1FightWins += 1;
      } else {
        team2FightWins += 1;
      }

      const classesByPlayer = insertedPlayers.map((player) => {
        const classPool = classPoolForPlayer(player).filter(
          (className) => !bannedClassNames.has(className)
        );
        const fallbackPool = classPool.length > 0 ? classPool : classPoolForPlayer(player);
        const rawClassName = randomFrom(fallbackPool);
        const className =
          draftType === "pvp" && rawClassName === "Mauler"
            ? `Mauler (${randomFrom(PVP_MAULER_REALM_TAGS)})`
            : rawClassName;
        return {
          playerId: player._id,
          discordUserId: player.discordUserId,
          className,
        };
      });
      lastFightClassesByPlayer = classesByPlayer;

      await ctx.db.insert("draftFights", {
        draftId,
        fightNumber: i + 1,
        winnerTeam,
        classesByPlayer,
        submittedBy: args.createdBy,
      });
    }

    for (const classEntry of lastFightClassesByPlayer) {
      await ctx.db.patch(classEntry.playerId, { selectedClass: classEntry.className });
    }

    await ctx.db.patch(draftId, {
      team1FightWins,
      team2FightWins,
      setScore: buildSetScore(team1FightWins, team2FightWins),
    });

    return { draftId, shortId: args.shortId };
  },
});

export const seedTrackingDemoDraft = mutation({
  args: {
    discordGuildId: v.string(),
    discordGuildName: v.optional(v.string()),
    createdBy: v.string(),
    players: v.array(
      v.object({
        discordUserId: v.string(),
        displayName: v.string(),
        avatarUrl: v.optional(v.string()),
      })
    ),
  },
  handler: async (ctx, args) => {
    if (args.players.length < 10) {
      throw new Error("Need at least 10 players for tracking demo draft");
    }

    let shortId = `demo-${generateShortId()}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await ctx.db
        .query("drafts")
        .withIndex("by_shortId", (q) => q.eq("shortId", shortId))
        .unique();
      if (!existing) break;
      shortId = `demo-${generateShortId()}`;
    }

    const teamSize = 5;
    const selectedPlayers = args.players.slice(0, teamSize * 2);
    const team1 = selectedPlayers.slice(0, teamSize);
    const team2 = selectedPlayers.slice(teamSize, teamSize * 2);

    const draftId = await ctx.db.insert("drafts", {
      shortId,
      type: "traditional",
      status: "complete",
      teamSize,
      discordGuildId: args.discordGuildId,
      discordGuildName: args.discordGuildName,
      discordChannelId: "demo-channel",
      createdBy: args.createdBy,
      team1CaptainId: team1[0]?.discordUserId,
      team2CaptainId: team2[0]?.discordUserId,
      team1Realm: "Albion",
      team2Realm: "Midgard",
      gameStarted: true,
      team1FightWins: 1,
      team2FightWins: 0,
      setScore: "1-0",
    });

    const playerTokens: { discordUserId: string; token: string }[] = [];
    const draftedRows: {
      _id: Id<"draftPlayers">;
      discordUserId: string;
      className: string;
      team: 1 | 2;
    }[] = [];

    for (let i = 0; i < team1.length; i += 1) {
      const player = team1[i];
      const className = classesByRealm.Albion[i % classesByRealm.Albion.length];
      const token = generateToken();
      const playerId = await ctx.db.insert("draftPlayers", {
        draftId,
        discordUserId: player.discordUserId,
        displayName: player.displayName,
        avatarUrl: sanitizeAvatarUrl(player.avatarUrl),
        team: 1,
        isCaptain: i === 0,
        token,
        selectedClass: className,
      });
      playerTokens.push({ discordUserId: player.discordUserId, token });
      draftedRows.push({
        _id: playerId,
        discordUserId: player.discordUserId,
        className,
        team: 1,
      });
    }

    for (let i = 0; i < team2.length; i += 1) {
      const player = team2[i];
      const className = classesByRealm.Midgard[i % classesByRealm.Midgard.length];
      const token = generateToken();
      const playerId = await ctx.db.insert("draftPlayers", {
        draftId,
        discordUserId: player.discordUserId,
        displayName: player.displayName,
        avatarUrl: sanitizeAvatarUrl(player.avatarUrl),
        team: 2,
        isCaptain: i === 0,
        token,
        selectedClass: className,
      });
      playerTokens.push({ discordUserId: player.discordUserId, token });
      draftedRows.push({
        _id: playerId,
        discordUserId: player.discordUserId,
        className,
        team: 2,
      });
    }

    await ctx.db.insert("draftBans", {
      draftId,
      team: 1,
      className: "Berserker",
    });
    await ctx.db.insert("draftBans", {
      draftId,
      team: 2,
      className: "Cleric",
    });

    await ctx.db.insert("draftFights", {
      draftId,
      fightNumber: 1,
      winnerTeam: 1,
      classesByPlayer: draftedRows.map((row) => ({
        playerId: row._id,
        discordUserId: row.discordUserId,
        className: row.className,
      })),
      submittedBy: args.createdBy,
    });

    return { draftId, shortId, playerTokens };
  },
});

/**
 * Dev-only mutation to delete all seed drafts (shortId starts with "seed-").
 */
export const cleanupSeedDrafts = mutation({
  args: {},
  handler: async (ctx) => {
    const allDrafts = await ctx.db.query("drafts").collect();
    let deleted = 0;
    for (const draft of allDrafts) {
      if (draft.shortId.startsWith("seed-")) {
        // Delete associated players
        const players = await ctx.db
          .query("draftPlayers")
          .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
          .collect();
        for (const player of players) {
          await ctx.db.delete(player._id);
        }
        // Delete associated bans
        const bans = await ctx.db
          .query("draftBans")
          .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
          .collect();
        for (const ban of bans) {
          await ctx.db.delete(ban._id);
        }
        const fights = await ctx.db
          .query("draftFights")
          .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
          .collect();
        for (const fight of fights) {
          await ctx.db.delete(fight._id);
        }
        await ctx.db.delete(draft._id);
        deleted += 1;
      }
    }
    return { deleted };
  },
});

export const devBackfillCompletedDraftTracking = mutation({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.max(1, Math.min(args.limit ?? 200, 1000));
    const drafts = await ctx.db.query("drafts").collect();
    let patchedDrafts = 0;
    let insertedFights = 0;
    const touchedShortIds: string[] = [];

    const resolveRealmForTeam = (draft: any, team: 1 | 2): string | undefined =>
      team === 1 ? draft.team1Realm : draft.team2Realm;

    const parseSetScore = (
      score: string | undefined,
      winnerTeam: 1 | 2 | undefined
    ): { team1Wins: number; team2Wins: number } => {
      if (score && /^\d+-\d+$/.test(score)) {
        const [a, b] = score.split("-").map((value) => Number(value));
        if (
          Number.isFinite(a) &&
          Number.isFinite(b) &&
          a >= 0 &&
          b >= 0 &&
          a + b <= MAX_FIGHTS &&
          (a >= REQUIRED_WINS || b >= REQUIRED_WINS)
        ) {
          return { team1Wins: a, team2Wins: b };
        }
      }
      if (winnerTeam === 2) return { team1Wins: 1, team2Wins: REQUIRED_WINS };
      return { team1Wins: REQUIRED_WINS, team2Wins: 1 };
    };

    const buildWinnerSequence = (
      team1Wins: number,
      team2Wins: number
    ): (1 | 2)[] => {
      const winnerTeam: 1 | 2 = team1Wins > team2Wins ? 1 : 2;
      const loserTeam: 1 | 2 = winnerTeam === 1 ? 2 : 1;
      const winnerWins = Math.max(team1Wins, team2Wins);
      const loserWins = Math.min(team1Wins, team2Wins);
      const sequence: (1 | 2)[] = [];
      for (let i = 0; i < loserWins; i += 1) {
        sequence.push(i % 2 === 0 ? winnerTeam : loserTeam);
      }
      while (sequence.filter((team) => team === winnerTeam).length < winnerWins - 1) {
        sequence.push(winnerTeam);
      }
      while (sequence.filter((team) => team === loserTeam).length < loserWins) {
        sequence.push(loserTeam);
      }
      sequence.push(winnerTeam);
      return sequence.slice(0, winnerWins + loserWins);
    };

    for (const draft of drafts) {
      if (patchedDrafts >= limit) break;
      if (draft.status !== "complete") continue;

      const existingFights = await ctx.db
        .query("draftFights")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      if (existingFights.length > 0) continue;

      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();
      if (players.length === 0) continue;

      const winnerTeam =
        draft.winnerTeam === 1 || draft.winnerTeam === 2 ? draft.winnerTeam : 1;
      const parsed = parseSetScore(draft.setScore, winnerTeam);
      const team1Wins = parsed.team1Wins;
      const team2Wins = parsed.team2Wins;
      const winnerSequence = buildWinnerSequence(team1Wins, team2Wins);

      for (let fightIndex = 0; fightIndex < winnerSequence.length; fightIndex += 1) {
        const fightNumber = fightIndex + 1;
        const classesByPlayer = players.map((player, playerIndex) => {
          const realm = resolveRealmForTeam(draft, player.team ?? 1);
          const pool =
            (realm && classesByRealm[realm as keyof typeof classesByRealm]) || allClasses;
          const className =
            player.selectedClass || pool[(playerIndex + fightIndex) % pool.length];
          return {
            playerId: player._id,
            discordUserId: player.discordUserId,
            className,
          };
        });

        await ctx.db.insert("draftFights", {
          draftId: draft._id,
          fightNumber,
          winnerTeam: winnerSequence[fightIndex],
          classesByPlayer,
          submittedBy: draft.createdBy,
        });
        insertedFights += 1;
      }

      const lastFightIndex = winnerSequence.length - 1;
      for (let playerIndex = 0; playerIndex < players.length; playerIndex += 1) {
        const player = players[playerIndex];
        const realm = resolveRealmForTeam(draft, player.team ?? 1);
        const pool =
          (realm && classesByRealm[realm as keyof typeof classesByRealm]) || allClasses;
        const className =
          player.selectedClass || pool[(playerIndex + lastFightIndex) % pool.length];
        await ctx.db.patch(player._id, { selectedClass: className });
      }

      await ctx.db.patch(draft._id, {
        gameStarted: true,
        team1FightWins: team1Wins,
        team2FightWins: team2Wins,
        setScore: buildSetScore(team1Wins, team2Wins),
        winnerTeam: team1Wins > team2Wins ? 1 : 2,
        pendingWinnerTeam: team1Wins > team2Wins ? 1 : 2,
        setFinalizedAt: Date.now(),
        setFinalizedBy: draft.createdBy,
      });

      patchedDrafts += 1;
      touchedShortIds.push(draft.shortId);
    }

    return {
      patchedDrafts,
      insertedFights,
      touchedShortIds,
    };
  },
});

export const getActiveDrafts = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const statuses = ["setup", "coin_flip", "realm_pick", "banning", "drafting"] as const;
    const active = [];
    for (const status of statuses) {
      const drafts = await ctx.db
        .query("drafts")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect();
      active.push(...drafts);
    }
    const completedNotStartedFalse = await ctx.db
      .query("drafts")
      .withIndex("by_status_gameStarted", (q) =>
        q.eq("status", "complete").eq("gameStarted", false)
      )
      .collect();
    const completedNotStartedUnset = (
      await ctx.db
        .query("drafts")
        .withIndex("by_status", (q) => q.eq("status", "complete"))
        .collect()
    ).filter((d) => d.gameStarted === undefined);
    active.push(...completedNotStartedFalse, ...completedNotStartedUnset);

    const results = [];
    for (const draft of active) {
      const ageMs = now - draft._creationTime;
      if (ageMs >= STALE_DRAFT_MAX_AGE_MS) {
        continue;
      }

      const players = await ctx.db
        .query("draftPlayers")
        .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
        .collect();

      const hasAssignedPlayers = players.some((player) => player.team !== undefined);
      const hasSelectedClasses = players.some(
        (player) => !!player.selectedClass?.trim()
      );
      const hasCaptains = players.some((player) => player.isCaptain);
      const hasProgress = hasAssignedPlayers || hasSelectedClasses || hasCaptains;

      if (ageMs >= STALE_DRAFT_NO_PROGRESS_MS && !hasProgress) {
        continue;
      }

      results.push({
        shortId: draft.shortId,
        createdAtMs: draft._creationTime,
        status: draft.status,
        gameStarted: draft.gameStarted,
        discordGuildId: draft.discordGuildId,
        discordGuildName: draft.discordGuildName,
        discordTextChannelId: draft.discordTextChannelId,
        team1CaptainId: draft.team1CaptainId,
        team2CaptainId: draft.team2CaptainId,
        botPostedLink: draft.botPostedLink,
        botNotifiedCaptains: draft.botNotifiedCaptains,
        players: players.map((p) => ({
          discordUserId: p.discordUserId,
          displayName: p.displayName,
          avatarUrl: p.avatarUrl,
          team: p.team,
        })),
      });
    }

    return results.sort((a, b) => b.createdAtMs - a.createdAtMs);
  },
});

export const getActiveDraftTokens = internalQuery({
  args: { shortId: v.string() },
  handler: async (ctx, { shortId }) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", shortId))
      .unique();
    if (!draft) return null;
    const players = await ctx.db
      .query("draftPlayers")
      .withIndex("by_draft", (q) => q.eq("draftId", draft._id))
      .collect();
    return players.map((p) => ({
      discordUserId: p.discordUserId,
      token: p.token,
    }));
  },
});

export const markBotPostedLink = mutation({
  args: { shortId: v.string() },
  handler: async (ctx, args) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", args.shortId))
      .unique();
    if (!draft) throw new Error("Draft not found");
    await ctx.db.patch(draft._id, { botPostedLink: true });
  },
});

export const markBotNotifiedCaptains = mutation({
  args: { shortId: v.string() },
  handler: async (ctx, args) => {
    const draft = await ctx.db
      .query("drafts")
      .withIndex("by_shortId", (q) => q.eq("shortId", args.shortId))
      .unique();
    if (!draft) throw new Error("Draft not found");
    await ctx.db.patch(draft._id, { botNotifiedCaptains: true });
  },
});

export const getGuildSettings = query({
  args: { discordGuildId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("draftGuildSettings")
      .withIndex("by_guild", (q) => q.eq("discordGuildId", args.discordGuildId))
      .unique();
  },
});

export const upsertGuildSettings = mutation({
  args: {
    discordGuildId: v.string(),
    team1ChannelId: v.string(),
    team2ChannelId: v.string(),
    lobbyChannelId: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("draftGuildSettings")
      .withIndex("by_guild", (q) => q.eq("discordGuildId", args.discordGuildId))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        team1ChannelId: args.team1ChannelId,
        team2ChannelId: args.team2ChannelId,
        lobbyChannelId: args.lobbyChannelId,
      });
      return existing._id;
    }

    return await ctx.db.insert("draftGuildSettings", {
      discordGuildId: args.discordGuildId,
      team1ChannelId: args.team1ChannelId,
      team2ChannelId: args.team2ChannelId,
      lobbyChannelId: args.lobbyChannelId,
    });
  },
});
