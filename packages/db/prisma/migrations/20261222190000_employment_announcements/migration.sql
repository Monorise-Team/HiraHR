-- K-07 (ADR-0123): stan ogłoszeń początku i końca zatrudnienia wysyłanych do kanału zdarzeń Core
-- (`hirahr.employment.starting` i `hirahr.employment.ending`).
-- `id` to trwały identyfikator zatrudnienia (ciągłego okresu pracy) wysyłany jako `resourceId` zdarzeń.
-- `contract_id` celowo NIE ma klucza obcego do `employment_contracts`: wiersz musi przetrwać usunięcie umowy,
-- żeby uzgodnienie mogło wysłać wycofanie (`cancelled: true`) z wcześniej ogłoszoną datą.
CREATE TABLE "public"."employment_announcements" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "contract_id" UUID NOT NULL,
    "announced_start_date" DATE,
    "announced_last_day" DATE,
    "next_check_on" DATE,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employment_announcements_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "employment_announcements_organization_id_employee_id_idx"
    ON "public"."employment_announcements"("organization_id", "employee_id");
CREATE INDEX "employment_announcements_next_check_on_idx"
    ON "public"."employment_announcements"("next_check_on")
    WHERE "next_check_on" IS NOT NULL;

REVOKE ALL ON "public"."employment_announcements" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."employment_announcements" TO hira_hr_app;

ALTER TABLE "public"."employment_announcements" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."employment_announcements" FORCE ROW LEVEL SECURITY;

-- Osoba z firmy i proces w kontekście jednej firmy: tylko wiersze tej firmy
CREATE POLICY organization_isolation ON "public"."employment_announcements"
    USING ("organization_id" = "public"."current_organization_id"())
    WITH CHECK ("organization_id" = "public"."current_organization_id"());

-- Proces w tle (bez kontekstu firmy) widzi tylko wiersze do sprawdzenia
CREATE POLICY worker_read ON "public"."employment_announcements"
    FOR SELECT
    USING ("public"."is_outbox_worker"());

-- Jednorazowe uzupełnienie dla umów terminowych zapisanych przed tą zmianą: jedna pozycja na osobę
-- z umową kończącą się dziś lub później (wskazuje umowę o najpóźniejszej dacie końca), żeby proces w tle
-- ogłosił ich koniec w oknie 30 dni. Z powodu FORCE ROW LEVEL SECURITY chwilowo wyłączamy FORCE na obu
-- tabelach (rola migracji jest ich właścicielem) i od razu je przywracamy.
ALTER TABLE "public"."employment_contracts" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "public"."employment_announcements" NO FORCE ROW LEVEL SECURITY;

INSERT INTO "public"."employment_announcements" (
    "id",
    "organization_id",
    "employee_id",
    "contract_id",
    "announced_start_date",
    "announced_last_day",
    "next_check_on"
)
SELECT
    gen_random_uuid(),
    c."organization_id",
    c."employee_id",
    c."id",
    NULL,
    NULL,
    CURRENT_DATE
FROM (
    SELECT DISTINCT ON ("organization_id", "employee_id")
        "organization_id",
        "employee_id",
        "id"
    FROM "public"."employment_contracts"
    WHERE "end_date" >= CURRENT_DATE
    ORDER BY "organization_id", "employee_id", "end_date" DESC, "id" DESC
) c
WHERE NOT EXISTS (
    SELECT 1
    FROM "public"."employment_announcements" a
    WHERE a."organization_id" = c."organization_id"
      AND a."employee_id" = c."employee_id"
);

ALTER TABLE "public"."employment_announcements" FORCE ROW LEVEL SECURITY;
ALTER TABLE "public"."employment_contracts" FORCE ROW LEVEL SECURITY;
