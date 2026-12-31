\set ON_ERROR_STOP on
BEGIN;

INSERT INTO "User" ("clerkUserId", "email") VALUES ('yir_verify', 'yir_verify@example.test');
INSERT INTO "Character" ("webId") VALUES ('yir_verify');

DO $$
DECLARE
  cid INTEGER;
  today DATE := (now() AT TIME ZONE 'America/New_York')::date;
BEGIN
  SELECT "id" INTO cid FROM "Character" WHERE "webId" = 'yir_verify';

  ASSERT (SELECT count(*) FROM "CharacterSnapshot" WHERE "characterId" = cid) = 0,
    'a character without herald stats must not be snapshotted';

  UPDATE "Character" SET
    "heraldRealmPoints" = 5000000, "heraldTotalKills" = 100, "heraldTotalSoloKills" = 10,
    "heraldTotalDeaths" = 50, "heraldTotalDeathBlows" = 30
  WHERE "id" = cid;
  ASSERT (SELECT "realmPoints" FROM "CharacterSnapshot" WHERE "characterId" = cid AND "recordedOn" = today) = 5000000,
    'first herald stats must create the starting snapshot';

  UPDATE "CharacterSnapshot" SET "recordedOn" = today - 1 WHERE "characterId" = cid;
  UPDATE "Character" SET "heraldGuildName" = 'Verify', "heraldRealmPoints" = 5000000 WHERE "id" = cid;
  ASSERT (SELECT count(*) FROM "CharacterSnapshot" WHERE "characterId" = cid) = 1,
    'an update without stat changes must not add a snapshot';

  UPDATE "Character" SET "heraldRealmPoints" = 5001000 WHERE "id" = cid;
  UPDATE "Character" SET "heraldRealmPoints" = 5002000 WHERE "id" = cid;
  ASSERT (SELECT array_agg("realmPoints" ORDER BY "recordedOn") FROM "CharacterSnapshot" WHERE "characterId" = cid) = ARRAY[5000000, 5002000],
    'repeated changes on one day must converge to the latest totals';

  INSERT INTO "UserCharacter" ("clerkUserId", "characterId") VALUES ('yir_verify', cid);
  ASSERT (SELECT "createdAt" FROM "UserCharacter" WHERE "characterId" = cid) IS NOT NULL,
    'a new link must be dated';
  DELETE FROM "UserCharacter" WHERE "characterId" = cid;

  DELETE FROM "Character" WHERE "id" = cid;
  ASSERT (SELECT count(*) FROM "CharacterSnapshot" WHERE "characterId" = cid) = 0,
    'deleting a character must delete its snapshots';

  INSERT INTO "ClassChampion" (
    "heraldServerName", "canonicalClassName", "realm", "webId", "heraldName", "heraldRealmPoints",
    "source", "sourceUrl", "sourceRank", "sourceFetchedAt", "validationStatus", "updatedAt"
  ) VALUES ('yir_verify', 'Friar', 'Albion', '', '', 0, 'x', 'x', 1, now(), 'stale', now());
  UPDATE "ClassChampion" SET "validationStatus" = 'valid', "webId" = 'a', "heraldName" = 'A' WHERE "heraldServerName" = 'yir_verify';
  UPDATE "ClassChampion" SET "heraldRealmPoints" = 1 WHERE "heraldServerName" = 'yir_verify';
  UPDATE "ClassChampion" SET "validationStatus" = 'stale' WHERE "heraldServerName" = 'yir_verify';
  UPDATE "ClassChampion" SET "validationStatus" = 'valid' WHERE "heraldServerName" = 'yir_verify';
  UPDATE "ClassChampion" SET "webId" = 'b', "heraldName" = 'B' WHERE "heraldServerName" = 'yir_verify';
  UPDATE "ClassChampion" SET "webId" = 'a', "heraldName" = 'A' WHERE "heraldServerName" = 'yir_verify';
  ASSERT (SELECT array_agg("webId" ORDER BY "id") FROM "ClassChampionReign" WHERE "heraldServerName" = 'yir_verify') = ARRAY['a', 'b', 'a'],
    'only changes of holder must open a reign';
END;
$$;

ROLLBACK;
\echo 'year in review capture verified'
