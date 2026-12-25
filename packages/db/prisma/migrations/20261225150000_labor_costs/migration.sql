-- K-19 (ADR-0128): koszty pracy w sumach na jednostki i projekty dla FynraFinance.
--
-- HiraHR liczy koszt osoby na bieżąco i nigdzie go nie zapisuje. W bazie są tylko:
--   1. narzuty pracodawcy i jednostka kosztów osoby (wpisują je kadry),
--   2. nazwy projektów i minuty osoby na projektach z KivoTasks (zapisuje je tylko odbiór zdarzeń),
--   3. znacznik przekazanego miesiąca: wersja, skrót sum, liczba osób, kto i kiedy. Bez kwot i bez osób.

CREATE TABLE "public"."labor_cost_settings" (
    "organization_id" UUID NOT NULL,
    "employment_surcharge_bp" INTEGER,
    "mandate_surcharge_bp" INTEGER,
    "specific_task_surcharge_bp" INTEGER,
    "updated_by_account_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "labor_cost_settings_pkey" PRIMARY KEY ("organization_id"),
    -- Setne części procentu: od 0% do 100%
    CONSTRAINT "labor_cost_settings_surcharges_check" CHECK (
        "employment_surcharge_bp" BETWEEN 0 AND 10000
        AND "mandate_surcharge_bp" BETWEEN 0 AND 10000
        AND "specific_task_surcharge_bp" BETWEEN 0 AND 10000
    )
);

CREATE TABLE "public"."employee_cost_units" (
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "unit_id" UUID NOT NULL,
    "updated_by_account_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_cost_units_pkey" PRIMARY KEY ("organization_id", "employee_id")
);

CREATE TABLE "public"."kivotasks_projects" (
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "resource_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kivotasks_projects_pkey" PRIMARY KEY ("organization_id", "project_id"),
    CONSTRAINT "kivotasks_projects_version_check" CHECK ("resource_version" > 0)
);

CREATE TABLE "public"."employee_project_months" (
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "resource_version" INTEGER NOT NULL,
    "projects" JSONB NOT NULL,
    "other_minutes" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_project_months_pkey" PRIMARY KEY ("organization_id", "employee_id", "month"),
    CONSTRAINT "employee_project_months_month_check" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "employee_project_months_version_check" CHECK ("resource_version" > 0),
    CONSTRAINT "employee_project_months_minutes_check" CHECK (
        jsonb_typeof("projects") = 'array' AND "other_minutes" >= 0
    )
);

CREATE INDEX "employee_project_months_organization_id_month_idx"
    ON "public"."employee_project_months"("organization_id", "month");

CREATE TABLE "public"."labor_cost_publications" (
    "organization_id" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "employee_count" INTEGER NOT NULL,
    "missing_count" INTEGER NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL,
    "published_by_account_id" UUID NOT NULL,

    CONSTRAINT "labor_cost_publications_pkey" PRIMARY KEY ("organization_id", "month"),
    CONSTRAINT "labor_cost_publications_month_check" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "labor_cost_publications_fingerprint_check" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$'),
    -- Najmniejsza grupa to trzy osoby, także dla całej firmy
    CONSTRAINT "labor_cost_publications_counts_check" CHECK (
        "revision" > 0 AND "employee_count" >= 3 AND "missing_count" >= 0
    )
);

-- ── Uprawnienia i polityki RLS ────────────────────────────────────────────────────────────────────
-- Każda polityka zezwalająca zaczyna się od warunku firmy, inaczej baza nie używa indeksów po "organization_id".
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY[
    'labor_cost_settings',
    'employee_cost_units',
    'kivotasks_projects',
    'employee_project_months',
    'labor_cost_publications'
  ] LOOP
    EXECUTE format('REVOKE ALL ON "public".%I FROM hira_hr_app', "name");
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON "public".%I TO hira_hr_app', "name");
    EXECUTE format('ALTER TABLE "public".%I ENABLE ROW LEVEL SECURITY', "name");
    EXECUTE format('ALTER TABLE "public".%I FORCE ROW LEVEL SECURITY', "name");
    EXECUTE format(
      'CREATE POLICY organization_read ON "public".%I FOR SELECT
         USING ("organization_id" = "public"."current_organization_id"())', "name");

    -- Usunięcie danych firmy po końcu umowy (ADR-0120): te same polityki co w "company_removals"
    EXECUTE format(
      'CREATE POLICY company_removal_select ON "public".%I FOR SELECT
         USING ("organization_id" = "public"."current_organization_id"()
           AND current_setting(''app.company_removal'', true) = ''on''
           AND "public"."is_company_removal"("organization_id"))', "name");
    EXECUTE format(
      'CREATE POLICY company_removal_delete ON "public".%I FOR DELETE
         USING ("organization_id" = "public"."current_organization_id"()
           AND current_setting(''app.company_removal'', true) = ''on''
           AND "public"."is_company_removal"("organization_id"))', "name");
    EXECUTE format(
      'CREATE POLICY company_removal_scope_select ON "public".%I AS RESTRICTIVE FOR SELECT
         USING (current_setting(''app.company_removal'', true) IS DISTINCT FROM ''on''
           OR "public"."is_company_removal"("organization_id"))', "name");
    EXECUTE format(
      'CREATE POLICY company_removal_scope_delete ON "public".%I AS RESTRICTIVE FOR DELETE
         USING (current_setting(''app.company_removal'', true) IS DISTINCT FROM ''on''
           OR "public"."is_company_removal"("organization_id"))', "name");
    EXECUTE format(
      'CREATE POLICY company_removal_no_insert ON "public".%I AS RESTRICTIVE FOR INSERT
         WITH CHECK (current_setting(''app.company_removal'', true) IS DISTINCT FROM ''on'')', "name");
    EXECUTE format(
      'CREATE POLICY company_removal_no_update ON "public".%I AS RESTRICTIVE FOR UPDATE
         USING (current_setting(''app.company_removal'', true) IS DISTINCT FROM ''on'')
         WITH CHECK (current_setting(''app.company_removal'', true) IS DISTINCT FROM ''on'')', "name");
  END LOOP;

  -- Wpisują osoby z firmy
  FOREACH "name" IN ARRAY ARRAY['labor_cost_settings', 'employee_cost_units', 'labor_cost_publications'] LOOP
    EXECUTE format(
      'CREATE POLICY user_insert ON "public".%I FOR INSERT
         WITH CHECK ("organization_id" = "public"."current_organization_id"()
           AND "public"."current_account_id"() IS NOT NULL)', "name");
    EXECUTE format(
      'CREATE POLICY user_update ON "public".%I FOR UPDATE
         USING ("organization_id" = "public"."current_organization_id"()
           AND "public"."current_account_id"() IS NOT NULL)
         WITH CHECK ("organization_id" = "public"."current_organization_id"()
           AND "public"."current_account_id"() IS NOT NULL)', "name");
  END LOOP;

  -- Zapisuje tylko odbiór zdarzeń z KivoTasks (kontekst firmy bez osoby)
  FOREACH "name" IN ARRAY ARRAY['kivotasks_projects', 'employee_project_months'] LOOP
    EXECUTE format(
      'CREATE POLICY system_insert ON "public".%I FOR INSERT
         WITH CHECK ("organization_id" = "public"."current_organization_id"()
           AND "public"."current_account_id"() IS NULL)', "name");
    EXECUTE format(
      'CREATE POLICY system_update ON "public".%I FOR UPDATE
         USING ("organization_id" = "public"."current_organization_id"()
           AND "public"."current_account_id"() IS NULL)
         WITH CHECK ("organization_id" = "public"."current_organization_id"()
           AND "public"."current_account_id"() IS NULL)', "name");
  END LOOP;

  -- Dane jednej osoby znikają od razu przy usunięciu jej danych i nie mogą wrócić ze spóźnionym zdarzeniem
  FOREACH "name" IN ARRAY ARRAY['employee_cost_units', 'employee_project_months'] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_delete ON "public".%I FOR DELETE
         USING ("organization_id" = "public"."current_organization_id"()
           AND "employee_id" = "public"."current_removed_employee_id"()
           AND "public"."is_person_removal"("organization_id", "employee_id"))', "name");
    EXECUTE format(
      'CREATE POLICY person_removal_no_insert ON "public".%I AS RESTRICTIVE FOR INSERT
         WITH CHECK (NOT "public"."has_person_removal"("organization_id", "employee_id"))', "name");
    EXECUTE format(
      'CREATE POLICY person_removal_no_update ON "public".%I AS RESTRICTIVE FOR UPDATE
         USING (NOT "public"."has_person_removal"("organization_id", "employee_id"))
         WITH CHECK (NOT "public"."has_person_removal"("organization_id", "employee_id"))', "name");
  END LOOP;
END;
$$;

-- Kadry mogą też wycofać wybór jednostki kosztów
CREATE POLICY user_delete ON "public"."employee_cost_units"
  FOR DELETE
  USING (
    "organization_id" = "public"."current_organization_id"()
    AND "public"."current_account_id"() IS NOT NULL
  );
