import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const teamNumber = v.union(v.literal(1), v.literal(2));
export const teamFormationValidator = v.union(
  v.literal("captains"),
  v.literal("random")
);
const draftClassSnapshot = v.object({
  playerId: v.id("draftPlayers"),
  discordUserId: v.string(),
  className: v.string(),
  substituteMode: v.optional(v.union(v.literal("known"), v.literal("manual"))),
  substituteDiscordUserId: v.optional(v.string()),
  substituteDisplayName: v.optional(v.string()),
  substituteAvatarUrl: v.optional(v.string()),
});

export default defineSchema({
  drafts: defineTable({
    shortId: v.string(),
    type: v.union(v.literal("traditional"), v.literal("pvp")),
    status: v.union(
      v.literal("setup"),
      v.literal("coin_flip"),
      v.literal("realm_pick"),
      v.literal("banning"),
      v.literal("drafting"),
      v.literal("complete"),
      v.literal("cancelled")
    ),
    teamSize: v.number(),
    teamFormation: v.optional(teamFormationValidator),
    coinFlipWinnerId: v.optional(v.string()),
    coinFlipChoice: v.optional(v.string()),
    team1Realm: v.optional(v.string()),
    team2Realm: v.optional(v.string()),
    team1CaptainId: v.optional(v.string()),
    team2CaptainId: v.optional(v.string()),
    firstPickTeam: v.optional(teamNumber),
    firstRealmPickTeam: v.optional(teamNumber),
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
    safeClassNames: v.optional(v.array(v.string())),
    pickSequence: v.optional(v.array(teamNumber)),
    currentPickIndex: v.optional(v.number()),
    banSequence: v.optional(v.array(teamNumber)),
    initialBanSequence: v.optional(v.array(teamNumber)),
    currentBanIndex: v.optional(v.number()),
    activeBanPhase: v.optional(v.union(v.literal("initial"), v.literal("deferred"))),
    deferredBanSequence: v.optional(v.array(teamNumber)),
    deferredBanTriggerPickCount: v.optional(v.number()),
    deferredBanTriggered: v.optional(v.boolean()),
    discordGuildId: v.string(),
    discordGuildName: v.optional(v.string()),
    discordChannelId: v.string(),
    discordTextChannelId: v.optional(v.string()),
    createdBy: v.string(),
    createdByDisplayName: v.optional(v.string()),
    createdByAvatarUrl: v.optional(v.string()),
    winnerTeam: v.optional(teamNumber),
    pendingWinnerTeam: v.optional(teamNumber),
    setFinalizedAt: v.optional(v.number()),
    setFinalizedBy: v.optional(v.string()),
    gameStarted: v.optional(v.boolean()),
    team1FightWins: v.optional(v.number()),
    team2FightWins: v.optional(v.number()),
    setScore: v.optional(v.string()),
    resultStatus: v.optional(
      v.union(
        v.literal("unverified"),
        v.literal("verified"),
        v.literal("voided")
      )
    ),
    resultModeratedBy: v.optional(v.string()),
    resultModeratedAt: v.optional(v.number()),
    resultModerationNote: v.optional(v.string()),
    winnerOverriddenBy: v.optional(v.string()),
    winnerOverriddenAt: v.optional(v.number()),
    winnerOverrideNote: v.optional(v.string()),
    cancelledBy: v.optional(v.string()),
    cancelledAt: v.optional(v.number()),
    cancelReason: v.optional(v.string()),
    cancelledFromStatus: v.optional(
      v.union(
        v.literal("setup"),
        v.literal("coin_flip"),
        v.literal("realm_pick"),
        v.literal("banning"),
        v.literal("drafting"),
        v.literal("complete")
      )
    ),
    botPostedLink: v.optional(v.boolean()),
    botNotifiedCaptains: v.optional(v.boolean()),
    reviewNotificationSentAt: v.optional(v.number()),
  })
    .index("by_shortId", ["shortId"])
    .index("by_status", ["status"])
    .index("by_status_resultStatus", ["status", "resultStatus"])
    .index("by_status_gameStarted", ["status", "gameStarted"])
    .index("by_status_cancelledAt", ["status", "cancelledAt"]),

  draftPlayers: defineTable({
    draftId: v.id("drafts"),
    discordUserId: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
    team: v.optional(teamNumber),
    isCaptain: v.boolean(),
    pickOrder: v.optional(v.number()),
    roll: v.optional(v.number()),
    selectedClass: v.optional(v.string()),
    token: v.string(),
  })
    .index("by_draft", ["draftId"])
    .index("by_token", ["token"]),

  draftBans: defineTable({
    draftId: v.id("drafts"),
    team: teamNumber,
    className: v.string(),
    source: v.optional(v.union(v.literal("captain"), v.literal("auto"))),
    phase: v.optional(v.union(v.literal("initial"), v.literal("deferred"))),
  }).index("by_draft", ["draftId"]),

  draftFights: defineTable({
    draftId: v.id("drafts"),
    fightNumber: v.number(),
    winnerTeam: teamNumber,
    classesByPlayer: v.array(draftClassSnapshot),
    submittedBy: v.string(),
  })
    .index("by_draft", ["draftId"])
    .index("by_draft_fight", ["draftId", "fightNumber"]),

  draftGuildSettings: defineTable({
    discordGuildId: v.string(),
    lobbyChannelId: v.string(),
    team1ChannelId: v.string(),
    team2ChannelId: v.string(),
  }).index("by_guild", ["discordGuildId"]),

  knownPlayers: defineTable({
    discordGuildId: v.string(),
    discordUserId: v.string(),
    displayName: v.string(),
    avatarUrl: v.optional(v.string()),
    lastSeenAt: v.number(),
  })
    .index("by_guild_and_user", ["discordGuildId", "discordUserId"])
    .searchIndex("search_displayName", {
      searchField: "displayName",
      filterFields: ["discordGuildId"],
    }),
});
