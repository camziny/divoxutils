import test from "node:test";
import assert from "node:assert/strict";
import * as draftFns from "../convex/drafts";
import { classesByRealm } from "../convex/constants";
import { rollTeams } from "../convex/randomTeams";
import {
  canUndoRandomTeams,
  getEditableTeams,
  getRandomTeamsSummary,
} from "../src/app/draft/[id]/_components/settingsUtils";
import { makeCtx } from "./helpers/mockConvex";

type Row = Record<string, any>;

const call = (ctx: unknown, name: keyof typeof draftFns, args: Row) =>
  (draftFns[name] as any)._handler(ctx, args);

async function setupDraft(options: {
  playerCount: number;
  teamSize: number;
  type?: "traditional" | "pvp";
  bansPerCaptain?: number;
  banTimingMode?: string;
}) {
  const ctx = makeCtx();
  const created = await call(ctx, "createDraft", {
    discordGuildId: "g",
    discordChannelId: "c",
    createdBy: "u0",
    players: Array.from({ length: options.playerCount }, (_, i) => ({
      discordUserId: `u${i}`,
      displayName: `Player ${i}`,
    })),
  });
  const tokens = new Map<string, string>(
    created.playerTokens.map((entry: Row) => [entry.discordUserId, entry.token])
  );
  const { draftId, shortId } = created;
  const creator = tokens.get("u0")!;
  const settings = {
    draftId,
    token: creator,
    type: options.type ?? "traditional",
    teamSize: options.teamSize,
    bansPerCaptain: options.bansPerCaptain ?? 0,
    banTimingMode: options.banTimingMode ?? "before_picks",
  };
  await call(ctx, "updateSettings", { ...settings, teamFormation: "random" });
  return {
    ctx,
    draftId,
    tokens,
    settings,
    creator,
    read: () => call(ctx, "getDraft", { shortId }) as Promise<Row>,
    status: () => call(ctx, "getDraftStatus", { shortId }) as Promise<Row>,
    start: () => call(ctx, "startDraft", { draftId, token: creator }),
    undo: () => call(ctx, "undoLastAction", { draftId, token: creator }),
  };
}

type Draft = Awaited<ReturnType<typeof setupDraft>>;

const REALM_ORDER = ["Albion", "Midgard"];
const PVP_BANS = [
  "Armsman", "Cabalist", "Cleric", "Friar", "Heretic",
  "Bard", "Druid", "Eldritch", "Hero", "Warden",
];

function captainId(state: Row, team: number) {
  return team === 1 ? state.team1CaptainId : state.team2CaptainId;
}

async function takeTurn(draft: Draft) {
  const state = await draft.read();
  if (state.status === "realm_pick") {
    const picked = [state.team1Realm, state.team2Realm].filter(Boolean);
    const team =
      picked.length === 0
        ? state.firstRealmPickTeam
        : 3 - state.firstRealmPickTeam;
    await call(draft.ctx, "pickRealm", {
      draftId: draft.draftId,
      realm: REALM_ORDER.find((realm) => !picked.includes(realm)),
      token: draft.tokens.get(captainId(state, team)),
    });
    return;
  }
  assert.equal(state.status, "banning");
  const team = state.banSequence[state.currentBanIndex];
  const banned = new Set(state.bans.map((ban: Row) => ban.className));
  const options =
    state.type === "pvp"
      ? PVP_BANS
      : classesByRealm[team === 1 ? state.team2Realm : state.team1Realm];
  await call(draft.ctx, "banClass", {
    draftId: draft.draftId,
    className: options.find((name) => !banned.has(name)),
    token: draft.tokens.get(captainId(state, team)),
  });
}

async function playToComplete(draft: Draft) {
  let turns = 0;
  while ((await draft.read()).status !== "complete") {
    await takeTurn(draft);
    turns += 1;
    assert.ok(turns <= 12, "draft never completed");
  }
  return turns;
}

test("rolls are unique, high rolls beat low rolls, and the lowest sit out", () => {
  for (let run = 0; run < 500; run += 1) {
    const result = rollTeams(Array.from({ length: 11 }, (_, i) => i), 4);
    const rolls = result.map((entry) => entry.roll);
    assert.equal(new Set(rolls).size, 11);
    assert.ok(rolls.every((roll) => Number.isInteger(roll) && roll >= 1 && roll <= 100));
    assert.deepEqual(rolls, [...rolls].sort((a, b) => b - a));
    assert.deepEqual(
      result.map((entry) => entry.team),
      [1, 1, 1, 1, 2, 2, 2, 2, undefined, undefined, undefined]
    );
  }
});

test("every player is equally likely to land on either team or sit out", () => {
  const runs = 20000;
  const counts = Array.from({ length: 7 }, () => ({ one: 0, two: 0, out: 0 }));
  for (let run = 0; run < runs; run += 1) {
    for (const { player, team } of rollTeams([0, 1, 2, 3, 4, 5, 6], 3)) {
      counts[player][team === 1 ? "one" : team === 2 ? "two" : "out"] += 1;
    }
  }
  for (const { one, two, out } of counts) {
    assert.ok(Math.abs(one / runs - 3 / 7) < 0.025);
    assert.ok(Math.abs(two / runs - 3 / 7) < 0.025);
    assert.ok(Math.abs(out / runs - 1 / 7) < 0.025);
  }
});

test("full random drafts complete for every size, type and ban count", async () => {
  for (const type of ["traditional", "pvp"] as const) {
    for (let teamSize = 2; teamSize <= 8; teamSize += 1) {
      for (const extras of [0, 1, 3]) {
        for (let bansPerCaptain = 0; bansPerCaptain <= 5; bansPerCaptain += 1) {
          const draft = await setupDraft({
            playerCount: teamSize * 2 + extras,
            teamSize,
            type,
            bansPerCaptain,
            banTimingMode: "after_2_picks",
          });
          await draft.start();
          const rolled = await draft.read();
          const turns = await playToComplete(draft);
          assert.equal(turns, bansPerCaptain * 2 + (type === "traditional" ? 2 : 0));

          const done = await draft.read();
          const team = (n?: number) => done.players.filter((p: Row) => p.team === n);
          assert.equal(team(1).length, teamSize);
          assert.equal(team(2).length, teamSize);
          assert.equal(team(undefined).length, extras);
          assert.ok(done.players.every((p: Row) => p.isCaptain === false));
          assert.deepEqual(
            done.players.map((p: Row) => [p.roll, p.team]),
            rolled.players.map((p: Row) => [p.roll, p.team])
          );
          for (const n of [1, 2]) {
            const top = team(n).sort((a: Row, b: Row) => b.roll - a.roll)[0];
            assert.equal(captainId(done, n), top.discordUserId);
          }
        }
      }
    }
  }
});

test("a random draft can be played and finalized like any other", async () => {
  const draft = await setupDraft({ playerCount: 5, teamSize: 2 });
  await draft.start();
  await playToComplete(draft);
  const { draftId, creator, ctx } = draft;
  await call(ctx, "beginGame", { draftId, token: creator });
  const state = await draft.read();
  const classesByPlayer = state.players
    .filter((p: Row) => p.team !== undefined)
    .map((p: Row) => ({
      playerId: p._id,
      className: (p.team === 1 ? state.team1Realm : state.team2Realm) === "Albion"
        ? "Cleric"
        : "Healer",
    }));
  for (let fight = 0; fight < 3; fight += 1) {
    await call(ctx, "recordFightResult", {
      draftId, token: creator, winnerTeam: 2, classesByPlayer,
    });
  }
  await call(ctx, "finalizeSetResult", { draftId, token: creator });
  const done = await draft.read();
  assert.equal(done.winnerTeam, 2);
  assert.equal(done.setScore, "0-3");
});

test("the first realm pick is a toss independent of the rolls", async () => {
  let teamOneFirst = 0;
  const runs = 600;
  for (let run = 0; run < runs; run += 1) {
    const draft = await setupDraft({ playerCount: 4, teamSize: 2 });
    await draft.start();
    if ((await draft.read()).firstRealmPickTeam === 1) teamOneFirst += 1;
  }
  assert.ok(teamOneFirst > runs * 0.38 && teamOneFirst < runs * 0.62, `${teamOneFirst}`);
});

test("starting twice never rerolls", async () => {
  const draft = await setupDraft({ playerCount: 8, teamSize: 4 });
  await draft.start();
  const before = await draft.read();
  await draft.start();
  assert.deepEqual(await draft.read(), before);
});

test("undo walks back bans and realms but never the roll", async () => {
  const draft = await setupDraft({ playerCount: 6, teamSize: 3, bansPerCaptain: 2 });
  await draft.start();
  const rolled = await draft.read();
  await playToComplete(draft);
  for (let step = 0; step < 6; step += 1) await draft.undo();

  const undone = await draft.read();
  assert.equal(undone.status, "realm_pick");
  assert.equal(undone.team1Realm, undefined);
  assert.equal(undone.team2Realm, undefined);
  assert.deepEqual(undone.players, rolled.players);
  assert.deepEqual(undone.bans.map((ban: Row) => ban.source), ["auto"]);
  await assert.rejects(draft.undo(), /final/);

  assert.equal(await playToComplete(draft), 6);
});

test("undo reopens the last ban from a completed draft", async () => {
  const draft = await setupDraft({ playerCount: 4, teamSize: 2, type: "pvp", bansPerCaptain: 1 });
  await draft.start();
  await playToComplete(draft);
  await draft.undo();
  const state = await draft.read();
  assert.equal(state.status, "banning");
  assert.equal(state.currentBanIndex, 1);
  await playToComplete(draft);
});

test("undo cannot reach a coin flip in a random pvp draft", async () => {
  for (const bansPerCaptain of [0, 2]) {
    const draft = await setupDraft({ playerCount: 4, teamSize: 2, type: "pvp", bansPerCaptain });
    await draft.start();
    const before = await draft.read();
    await assert.rejects(draft.undo(), /final/);
    assert.deepEqual(await draft.read(), before);
  }
});

test("only the captain on the clock can pick realm without standing in", async () => {
  const draft = await setupDraft({ playerCount: 6, teamSize: 3 });
  await draft.start();
  const state = await draft.read();
  const onClock = captainId(state, state.firstRealmPickTeam);
  for (const [userId, token] of Array.from(draft.tokens)) {
    if (userId === onClock) continue;
    await assert.rejects(
      call(draft.ctx, "pickRealm", { draftId: draft.draftId, realm: "Albion", token }),
      /Not your turn/
    );
  }
});

test("switching to random clears captains, and switching back restores the captain flow", async () => {
  const draft = await setupDraft({ playerCount: 4, teamSize: 2 });
  const { ctx, settings, draftId, creator } = draft;
  const assign = (discordUserId: string, team: number) =>
    call(ctx, "assignCaptain", { draftId, token: creator, discordUserId, team });

  await assert.rejects(assign("u1", 1), /set by the roll/);
  await call(ctx, "updateSettings", { ...settings, teamFormation: "captains" });
  await assert.rejects(draft.start(), /Both captains must be assigned/);
  await assign("u1", 1);
  await assign("u2", 2);

  await call(ctx, "updateSettings", { ...settings, teamFormation: "random" });
  const random = await draft.read();
  assert.equal(random.team1CaptainId, undefined);
  assert.equal(random.team2CaptainId, undefined);
  assert.ok(random.players.every((p: Row) => !p.isCaptain && p.team === undefined));

  await call(ctx, "updateSettings", { ...settings, teamFormation: "captains" });
  await assign("u1", 1);
  await assign("u2", 2);
  await draft.start();
  assert.equal((await draft.read()).status, "coin_flip");
});

test("settings updates from an older client keep the chosen formation", async () => {
  const draft = await setupDraft({ playerCount: 6, teamSize: 3 });
  await call(draft.ctx, "updateSettings", { ...draft.settings, teamSize: 2 });
  assert.equal((await draft.read()).teamFormation, "random");
});

test("the bot sees both captains as soon as the draft leaves setup", async () => {
  const draft = await setupDraft({ playerCount: 5, teamSize: 2 });
  assert.equal((await draft.status()).team1CaptainId, undefined);
  await draft.start();
  const status = await draft.status();
  assert.equal(status.teamFormation, "random");
  assert.notEqual(status.status, "setup");
  assert.ok(draft.tokens.has(status.team1CaptainId));
  assert.ok(draft.tokens.has(status.team2CaptainId));
  assert.equal(status.players.filter((p: Row) => p.team === undefined).length, 1);
});

test("setup summary says how many sit out", () => {
  const summary = (count: number) =>
    getRandomTeamsSummary({ teamSize: 3, players: Array.from({ length: count }) });
  assert.doesNotMatch(summary(6), /sit/);
  assert.match(summary(7), /lowest roll sits out/);
  assert.match(summary(9), /lowest 3 rolls sit out/);
});

test("the creator can set classes for both teams only when teams are random", () => {
  const captains = { team1CaptainId: "a", team2CaptainId: "b" };
  const random = { ...captains, teamFormation: "random" as const };
  const teams = (draft: typeof captains, discordUserId?: string, isCreator = false) =>
    getEditableTeams({ draft, discordUserId, isCreator });
  assert.deepEqual(teams(random, "creator", true), [1, 2]);
  assert.deepEqual(teams(random, "a", true), [1, 2]);
  assert.deepEqual(teams(random, "b"), [2]);
  assert.deepEqual(teams(random, "someone"), []);
  assert.deepEqual(teams(random), []);
  assert.deepEqual(teams(captains, "creator", true), []);
  assert.deepEqual(teams(captains, "a", true), [1]);
});

test("the creator can pick realms and bans for both teams", async () => {
  const draft = await setupDraft({ playerCount: 6, teamSize: 3, bansPerCaptain: 1 });
  const { ctx, draftId, creator } = draft;
  await draft.start();
  const first = (await draft.read()).firstRealmPickTeam;
  await call(ctx, "pickRealm", { draftId, token: creator, realm: "Albion", forTeam: first });
  await call(ctx, "pickRealm", { draftId, token: creator, realm: "Midgard", forTeam: 3 - first });
  for (let turn = 0; turn < 2; turn += 1) {
    const state = await draft.read();
    const team = state.banSequence[state.currentBanIndex];
    const realm = team === 1 ? state.team2Realm : state.team1Realm;
    await call(ctx, "banClass", {
      draftId, token: creator, className: classesByRealm[realm][0], forTeam: team,
    });
  }
  const done = await draft.read();
  assert.equal(done.status, "complete");
  assert.deepEqual(
    done.bans.filter((ban: Row) => ban.source === "captain").map((ban: Row) => ban.team),
    done.banSequence
  );
});

test("a late creator click never lands on the other team's turn", async () => {
  for (let run = 0; run < 20; run += 1) {
    const draft = await setupDraft({ playerCount: 4, teamSize: 2, bansPerCaptain: 1 });
    const { ctx, draftId, creator } = draft;
    await draft.start();
    const first = (await draft.read()).firstRealmPickTeam;
    await takeTurn(draft);
    const afterRealm = await draft.read();
    await assert.rejects(
      call(ctx, "pickRealm", { draftId, token: creator, realm: "Hibernia", forTeam: first }),
      /Not your turn/
    );
    assert.deepEqual(await draft.read(), afterRealm);

    await takeTurn(draft);
    const banTeam = (await draft.read()).banSequence[0];
    await takeTurn(draft);
    await assert.rejects(
      call(ctx, "banClass", { draftId, token: creator, className: "Mauler", forTeam: banTeam }),
      /Not your turn/
    );
  }
});

test("other players cannot stand in, and creators cannot in captains mode", async () => {
  const draft = await setupDraft({ playerCount: 6, teamSize: 3 });
  const { ctx, draftId, creator, tokens } = draft;
  await draft.start();
  const state = await draft.read();
  const forTeam = state.firstRealmPickTeam;
  const bystander = state.players.find(
    (p: Row) => p.discordUserId !== "u0" && p.discordUserId !== captainId(state, forTeam)
  ).discordUserId;
  await assert.rejects(
    call(ctx, "pickRealm", { draftId, token: tokens.get(bystander), realm: "Albion", forTeam }),
    /Not your turn/
  );

  await ctx.db.patch(draftId, {
    teamFormation: "captains",
    team1CaptainId: "u1",
    team2CaptainId: "u2",
  });
  await assert.rejects(
    call(ctx, "pickRealm", { draftId, token: creator, realm: "Albion", forTeam }),
    /Not your turn/
  );
});

test("the undo button shows exactly when the server can undo", async () => {
  for (const type of ["traditional", "pvp"] as const) {
    for (let turns = 0; turns <= (type === "pvp" ? 2 : 4); turns += 1) {
      const draft = await setupDraft({
        playerCount: 6,
        teamSize: 3,
        type,
        bansPerCaptain: 1,
      });
      await draft.start();
      for (let turn = 0; turn < turns; turn += 1) await takeTurn(draft);
      const shown = canUndoRandomTeams((await draft.read()) as any);
      assert.equal(shown, turns > 0, `${type} after ${turns} turns`);
      if (shown) await draft.undo();
      else await assert.rejects(draft.undo(), /final/);
    }
  }
});

test("the undo button hides once the set starts or the draft is cancelled", () => {
  const draft = { team1Realm: "Albion", team2Realm: "Midgard", bans: [] };
  assert.equal(canUndoRandomTeams({ ...draft, status: "complete" }), true);
  assert.equal(
    canUndoRandomTeams({ ...draft, status: "complete", gameStarted: true }),
    false
  );
  assert.equal(canUndoRandomTeams({ ...draft, status: "cancelled" }), false);
});
