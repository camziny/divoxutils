const MAX_ROLL = 100;

type RolledPlayer<Player> = {
  player: Player;
  roll: number;
  team: 1 | 2 | undefined;
};

function drawDistinctRolls(count: number): number[] {
  const remaining = Array.from(
    { length: Math.max(MAX_ROLL, count) },
    (_, index) => index + 1
  );
  return Array.from(
    { length: count },
    () => remaining.splice(Math.floor(Math.random() * remaining.length), 1)[0]
  );
}

export function rollTeams<Player>(
  players: Player[],
  teamSize: number
): RolledPlayer<Player>[] {
  const rolls = drawDistinctRolls(players.length);
  return players
    .map((player, index) => ({ player, roll: rolls[index] }))
    .sort((a, b) => b.roll - a.roll)
    .map((entry, rank) => ({
      ...entry,
      team: rank < teamSize ? 1 : rank < teamSize * 2 ? 2 : undefined,
    }));
}
