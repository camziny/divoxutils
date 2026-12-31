CREATE TABLE "CharacterSnapshot" (
    "characterId" INTEGER NOT NULL,
    "recordedOn" DATE NOT NULL,
    "realmPoints" INTEGER NOT NULL,
    "kills" INTEGER NOT NULL,
    "soloKills" INTEGER NOT NULL,
    "deaths" INTEGER NOT NULL,
    "deathBlows" INTEGER NOT NULL,

    CONSTRAINT "CharacterSnapshot_pkey" PRIMARY KEY ("characterId", "recordedOn")
);

ALTER TABLE "CharacterSnapshot" ADD CONSTRAINT "CharacterSnapshot_characterId_fkey" FOREIGN KEY ("characterId") REFERENCES "Character"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ClassChampionReign" (
    "id" SERIAL NOT NULL,
    "heraldServerName" TEXT NOT NULL,
    "canonicalClassName" TEXT NOT NULL,
    "realm" TEXT NOT NULL,
    "webId" TEXT NOT NULL,
    "heraldName" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClassChampionReign_pkey" PRIMARY KEY ("id")
);

CREATE FUNCTION record_character_snapshot() RETURNS trigger AS $$
DECLARE
  is_first_snapshot BOOLEAN := num_nulls(
    OLD."heraldRealmPoints",
    OLD."heraldTotalKills",
    OLD."heraldTotalSoloKills",
    OLD."heraldTotalDeaths",
    OLD."heraldTotalDeathBlows"
  ) > 0;
BEGIN
  IF num_nulls(
    NEW."heraldRealmPoints",
    NEW."heraldTotalKills",
    NEW."heraldTotalSoloKills",
    NEW."heraldTotalDeaths",
    NEW."heraldTotalDeathBlows"
  ) > 0 THEN
    RETURN NULL;
  END IF;

  IF ROW(
    NEW."heraldRealmPoints",
    NEW."heraldTotalKills",
    NEW."heraldTotalSoloKills",
    NEW."heraldTotalDeaths",
    NEW."heraldTotalDeathBlows"
  ) IS NOT DISTINCT FROM ROW(
    OLD."heraldRealmPoints",
    OLD."heraldTotalKills",
    OLD."heraldTotalSoloKills",
    OLD."heraldTotalDeaths",
    OLD."heraldTotalDeathBlows"
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO "CharacterSnapshot" (
    "characterId", "recordedOn", "realmPoints", "kills", "soloKills", "deaths", "deathBlows"
  ) VALUES (
    NEW."id",
    (now() AT TIME ZONE 'America/New_York')::date - is_first_snapshot::int,
    NEW."heraldRealmPoints",
    NEW."heraldTotalKills",
    NEW."heraldTotalSoloKills",
    NEW."heraldTotalDeaths",
    NEW."heraldTotalDeathBlows"
  )
  ON CONFLICT ("characterId", "recordedOn") DO UPDATE SET
    "realmPoints" = EXCLUDED."realmPoints",
    "kills" = EXCLUDED."kills",
    "soloKills" = EXCLUDED."soloKills",
    "deaths" = EXCLUDED."deaths",
    "deathBlows" = EXCLUDED."deathBlows";

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER character_snapshot_trigger
AFTER INSERT OR UPDATE OF
  "heraldRealmPoints",
  "heraldTotalKills",
  "heraldTotalSoloKills",
  "heraldTotalDeaths",
  "heraldTotalDeathBlows"
ON "Character"
FOR EACH ROW EXECUTE FUNCTION record_character_snapshot();

CREATE FUNCTION record_class_champion_reign() RETURNS trigger AS $$
BEGIN
  IF NEW."webId" <> '' AND NEW."webId" IS DISTINCT FROM OLD."webId" THEN
    INSERT INTO "ClassChampionReign" (
      "heraldServerName", "canonicalClassName", "realm", "webId", "heraldName"
    ) VALUES (
      NEW."heraldServerName", NEW."canonicalClassName", NEW."realm", NEW."webId", NEW."heraldName"
    );
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER class_champion_reign_trigger
AFTER INSERT OR UPDATE ON "ClassChampion"
FOR EACH ROW EXECUTE FUNCTION record_class_champion_reign();

INSERT INTO "CharacterSnapshot" (
  "characterId", "recordedOn", "realmPoints", "kills", "soloKills", "deaths", "deathBlows"
)
SELECT
  c."id",
  (now() AT TIME ZONE 'America/New_York')::date,
  c."heraldRealmPoints",
  c."heraldTotalKills",
  c."heraldTotalSoloKills",
  c."heraldTotalDeaths",
  c."heraldTotalDeathBlows"
FROM "Character" c
WHERE num_nulls(
    c."heraldRealmPoints",
    c."heraldTotalKills",
    c."heraldTotalSoloKills",
    c."heraldTotalDeaths",
    c."heraldTotalDeathBlows"
  ) = 0;

INSERT INTO "ClassChampionReign" (
  "heraldServerName", "canonicalClassName", "realm", "webId", "heraldName"
)
SELECT "heraldServerName", "canonicalClassName", "realm", "webId", "heraldName"
FROM "ClassChampion"
WHERE "webId" <> '';

ALTER TABLE "UserCharacter" ADD COLUMN "createdAt" TIMESTAMP(3);
ALTER TABLE "UserCharacter" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
