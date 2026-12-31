ALTER TABLE "UserCharacter" ADD COLUMN "createdAt" TIMESTAMP(3);
ALTER TABLE "UserCharacter" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;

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

CREATE INDEX "CharacterSnapshot_recordedOn_idx" ON "CharacterSnapshot"("recordedOn");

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

CREATE INDEX "ClassChampionReign_heraldServerName_canonicalClassName_real_idx" ON "ClassChampionReign"("heraldServerName", "canonicalClassName", "realm", "firstSeenAt");

CREATE INDEX "ClassChampionReign_webId_idx" ON "ClassChampionReign"("webId");

CREATE FUNCTION record_character_snapshot() RETURNS trigger AS $$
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

  IF TG_OP = 'UPDATE' AND ROW(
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
    (now() AT TIME ZONE 'America/New_York')::date,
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
AFTER INSERT OR UPDATE ON "Character"
FOR EACH ROW EXECUTE FUNCTION record_character_snapshot();

CREATE FUNCTION record_class_champion_reign() RETURNS trigger AS $$
DECLARE
  current_holder TEXT;
BEGIN
  IF NEW."validationStatus" <> 'valid' OR NEW."webId" = '' THEN
    RETURN NULL;
  END IF;

  SELECT "webId" INTO current_holder
  FROM "ClassChampionReign"
  WHERE "heraldServerName" = NEW."heraldServerName"
    AND "canonicalClassName" = NEW."canonicalClassName"
    AND "realm" = NEW."realm"
  ORDER BY "firstSeenAt" DESC, "id" DESC
  LIMIT 1;

  IF current_holder IS DISTINCT FROM NEW."webId" THEN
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

DO $$
BEGIN
  IF to_regclass('baseline_2027_character') IS NOT NULL THEN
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
    ) = 0;
  END IF;

  IF to_regclass('baseline_2027_user_character') IS NOT NULL THEN
    UPDATE "UserCharacter" uc
    SET "createdAt" = CURRENT_TIMESTAMP
    WHERE NOT EXISTS (
      SELECT 1
      FROM baseline_2027_user_character b
      WHERE b."clerkUserId" = uc."clerkUserId"
        AND b."characterId" = uc."characterId"
    );
  END IF;
END;
$$;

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
  ) = 0
  AND NOT EXISTS (
    SELECT 1
    FROM "CharacterSnapshot" s
    WHERE s."characterId" = c."id"
      AND s."realmPoints" = c."heraldRealmPoints"
      AND s."kills" = c."heraldTotalKills"
      AND s."soloKills" = c."heraldTotalSoloKills"
      AND s."deaths" = c."heraldTotalDeaths"
      AND s."deathBlows" = c."heraldTotalDeathBlows"
  )
ON CONFLICT ("characterId", "recordedOn") DO UPDATE SET
  "realmPoints" = EXCLUDED."realmPoints",
  "kills" = EXCLUDED."kills",
  "soloKills" = EXCLUDED."soloKills",
  "deaths" = EXCLUDED."deaths",
  "deathBlows" = EXCLUDED."deathBlows";

INSERT INTO "ClassChampionReign" (
  "heraldServerName", "canonicalClassName", "realm", "webId", "heraldName"
)
SELECT "heraldServerName", "canonicalClassName", "realm", "webId", "heraldName"
FROM "ClassChampion"
WHERE "validationStatus" = 'valid' AND "webId" <> '';
