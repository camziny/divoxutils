\set ON_ERROR_STOP on
BEGIN;

INSERT INTO "CharacterSnapshot" (
  "characterId", "recordedOn", "realmPoints", "kills", "soloKills", "deaths", "deathBlows"
)
SELECT
  b."id",
  (b."takenAt" AT TIME ZONE 'America/New_York')::date,
  b."heraldRealmPoints",
  b."heraldTotalKills",
  b."heraldTotalSoloKills",
  b."heraldTotalDeaths",
  b."heraldTotalDeathBlows"
FROM baseline_2027_character b
JOIN "Character" c ON c."id" = b."id"
WHERE num_nulls(
  b."heraldRealmPoints",
  b."heraldTotalKills",
  b."heraldTotalSoloKills",
  b."heraldTotalDeaths",
  b."heraldTotalDeathBlows"
) = 0
ON CONFLICT ("characterId", "recordedOn") DO NOTHING;

UPDATE "UserCharacter" uc
SET "createdAt" = CURRENT_TIMESTAMP
WHERE uc."createdAt" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM baseline_2027_user_character b
    WHERE b."clerkUserId" = uc."clerkUserId"
      AND b."characterId" = uc."characterId"
  );

COMMIT;
