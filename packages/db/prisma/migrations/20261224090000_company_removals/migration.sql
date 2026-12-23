-- Usunięcie danych firmy po końcu umowy (K-26, ADR-0120).
--
-- Core zleca usunięcie, a HiraHR usuwa wszystkie wiersze i pliki firmy, także akta osobowe i ewidencję, które trzymał
-- z mocy prawa: obowiązek przechowywania ma firma, a dostała je w eksporcie. Baza pilnuje, że:
--   1. usuwać może tylko transakcja w trybie usuwania jednej firmy, dla której jest wpis w "company_removals",
--   2. ten tryb pozwala wyłącznie czytać i usuwać, niczego nie dodaje ani nie zmienia.

-- Znacznik usuniętej firmy: tylko identyfikatory i data, bez RLS, jak "person_removals". Zostaje na stałe, żeby spóźnione
-- zdarzenie z innej aplikacji nie odtworzyło danych.
CREATE TABLE "public"."company_removals" (
    "organization_id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "company_removals_pkey" PRIMARY KEY ("organization_id")
);

REVOKE ALL ON "public"."company_removals" FROM hira_hr_app;
GRANT SELECT, INSERT ON "public"."company_removals" TO hira_hr_app;

-- ── Kontekst transakcji (withCompanyRemoval w @hirahr/db) ─────────────────────────────────────────
CREATE FUNCTION "public"."is_company_removal"("target_organization_id" uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT COALESCE(
      current_setting('app.company_removal', true) = 'on'
      AND "target_organization_id" = "public"."current_organization_id"()
      AND EXISTS (
        SELECT 1 FROM "public"."company_removals" r WHERE r."organization_id" = "target_organization_id"
      ), false) $$;

-- Każda polityka zaczyna się od warunku firmy, tak jak `organization_isolation`. Dzięki temu baza wyciąga go przed OR
-- i dalej używa indeksów po "organization_id". Bez tego zwykły odczyt przeglądałby wiersze wszystkich firm.
-- Ustawienie transakcji jest sprawdzane przed funkcją, bo jest tanie: w zwykłych zapytaniach funkcja się nie wykonuje.
-- Polityki restrykcyjne scope/no_insert/no_update sprawiają, że w trybie usuwania firmy polityki organization_isolation
-- (FOR ALL) i system_insert/system_update nie pozwalają czytać bez znacznika ani nic dodać czy zmienić.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY[
    'positions',
    'employee_profiles',
    'employment_contracts',
    'sensitive_access_log',
    'leave_entitlements',
    'leave_requests',
    'employee_documents',
    'document_access_log',
    'outbox_events',
    'core_employee_sync',
    'employment_announcements',
    'employee_timesheets'
  ] LOOP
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
END;
$$;

-- Do tej pory rola aplikacji nie mogła usuwać stanowisk ani zdarzeń. Ponieważ obie tabele mają politykę
-- organization_isolation (FOR ALL), restrykcyjna polityka ogranicza DELETE wyłącznie do usuwania firmy.
GRANT DELETE ON "public"."positions", "public"."outbox_events" TO hira_hr_app;
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY['positions', 'outbox_events'] LOOP
    EXECUTE format(
      'CREATE POLICY company_removal_delete_only ON "public".%I AS RESTRICTIVE FOR DELETE
         USING (current_setting(''app.company_removal'', true) = ''on''
           AND "public"."is_company_removal"("organization_id"))', "name");
  END LOOP;
END;
$$;

-- Zlecenia usunięcia danych osób nie mają RLS, więc pilnuje ich wyzwalacz.
GRANT DELETE ON "public"."person_removals" TO hira_hr_app;
CREATE FUNCTION "public"."guard_person_removal_delete"() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT "public"."is_company_removal"(OLD."organization_id") THEN
    RAISE EXCEPTION 'Zlecenie usunięcia danych osoby znika tylko razem z firmą';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "person_removals_delete_guard"
  BEFORE DELETE ON "public"."person_removals"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_person_removal_delete"();

-- Restrykcyjne polityki DELETE z usuwania danych osoby muszą przepuszczać tryb usuwania całej firmy.
-- Polityki UPDATE (person_removal_scope_update_guard) pozostają bez zmian.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY[
    'document_access_log',
    'employee_profiles',
    'employee_timesheets',
    'leave_entitlements',
    'leave_requests',
    'sensitive_access_log'
  ] LOOP
    EXECUTE format(
      'ALTER POLICY person_removal_delete_only ON "public".%I
         USING ("public"."is_company_removal"("organization_id")
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_purge"("organization_id", "employee_id")))', "name");
  END LOOP;
END;
$$;

DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY['employment_contracts', 'employee_documents'] LOOP
    EXECUTE format(
      'ALTER POLICY person_removal_scope_delete_guard ON "public".%I
         USING ("public"."is_company_removal"("organization_id")
           OR (
             "public"."current_removed_employee_id"() IS NULL
             OR ("employee_id" = "public"."current_removed_employee_id"()
               AND "public"."is_person_purge"("organization_id", "employee_id"))
           ))', "name");
  END LOOP;
END;
$$;

DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY['core_employee_sync', 'employment_announcements'] LOOP
    EXECUTE format(
      'ALTER POLICY person_removal_scope_delete_guard ON "public".%I
         USING ("public"."is_company_removal"("organization_id")
           OR (
             "public"."current_removed_employee_id"() IS NULL
             OR ("employee_id" = "public"."current_removed_employee_id"()
               AND "public"."is_person_removal"("organization_id", "employee_id"))
           ))', "name");
  END LOOP;
END;
$$;

-- Zatrzymane akta usuniętej osoby nie są przeszkodą, gdy znika cała firma.
CREATE OR REPLACE FUNCTION "public"."guard_removed_person_record"() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF "public"."has_person_removal"(NEW."organization_id", NEW."employee_id") THEN
      RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
        OR NEW."employee_id" IS DISTINCT FROM OLD."employee_id")
       AND "public"."has_person_removal"(NEW."organization_id", NEW."employee_id") THEN
      RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać';
    END IF;
    IF NOT "public"."has_person_removal"(OLD."organization_id", OLD."employee_id") THEN
      RETURN NEW;
    END IF;
    IF NOT "public"."is_person_removal"(OLD."organization_id", OLD."employee_id") THEN
      RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać';
    END IF;
    PERFORM "public"."assert_only_columns_cleared"(to_jsonb(OLD), to_jsonb(NEW), TG_ARGV);
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' AND "public"."is_company_removal"(OLD."organization_id") THEN
    RETURN OLD;
  END IF;

  IF NOT "public"."has_person_removal"(OLD."organization_id", OLD."employee_id") THEN
    RETURN OLD;
  END IF;
  IF NOT "public"."is_person_purge"(OLD."organization_id", OLD."employee_id") THEN
    RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać';
  END IF;
  RETURN OLD;
END;
$$;
