-- Usunięcie danych osoby (K-26, ADR-0120).
--
-- Core zleca usunięcie, a HiraHR od razu usuwa kontakty prywatne, numer konta, numer dokumentu tożsamości,
-- notatki, dokumenty dodatkowe (OTHER), niezatwierdzone urlopy, zadania synchronizacji, ogłoszenia zatrudnienia
-- i sesje. Akta A do E, umowy, zaakceptowane urlopy, salda, miesiące czasu pracy i dzienniki zostają do
-- "retained_until" tylko do odczytu (dzienniki nadal przyjmują wpisy o odczytach). Baza pilnuje, że:
--   1. zapisy i usuwanie dla usuniętej osoby przechodzą tylko przez transakcję usuwania ze zleceniem,
--   2. w zatrzymanych aktach można wyłącznie wyczyścić wskazane kolumny,
--   3. zatrzymanych danych nie da się usunąć, dopóki zlecenie ma ustawiony termin przechowywania.

-- Zlecenia: tylko identyfikatory (osoba w Core nie ma już wtedy danych) i daty, dlatego bez RLS, jak "processed_events".
-- Proces w tle czyta z niej zlecenia wszystkich firm.
CREATE TABLE "public"."person_removals" (
    "request_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "retained_until" DATE,
    "confirmed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_removals_pkey" PRIMARY KEY ("request_id")
);

CREATE UNIQUE INDEX "person_removals_organization_id_employee_id_key" ON "public"."person_removals"("organization_id", "employee_id");

REVOKE ALL ON "public"."person_removals" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE ON "public"."person_removals" TO hira_hr_app;

-- Kolejka plików do usunięcia z magazynu S3 po transakcji bazy (tylko identyfikatory, bez RLS).
CREATE TABLE "public"."person_removal_files" (
    "storage_key" TEXT NOT NULL,
    "request_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_removal_files_pkey" PRIMARY KEY ("storage_key"),
    CONSTRAINT "person_removal_files_request_id_fkey"
        FOREIGN KEY ("request_id") REFERENCES "public"."person_removals"("request_id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "person_removal_files_request_id_idx" ON "public"."person_removal_files"("request_id");

REVOKE ALL ON "public"."person_removal_files" FROM hira_hr_app;
GRANT SELECT, INSERT, DELETE ON "public"."person_removal_files" TO hira_hr_app;

-- ── Kontekst transakcji (applyPersonRemovalScope w @hirahr/db) ──────────────────────────────────
-- app.removed_employee_id = '<uuid>' w firmie z app.organization_id. Samo ustawienie nie wystarcza, musi być zlecenie.
CREATE FUNCTION "public"."current_removed_employee_id"() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.removed_employee_id', true), '')::uuid $$;

CREATE FUNCTION "public"."has_person_removal"("target_organization_id" uuid, "target_employee_id" uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT EXISTS (
      SELECT 1 FROM "public"."person_removals" r
      WHERE r."organization_id" = "target_organization_id" AND r."employee_id" = "target_employee_id"
    ) $$;

CREATE FUNCTION "public"."is_person_removal"("target_organization_id" uuid, "target_employee_id" uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT COALESCE(
      "target_organization_id" = "public"."current_organization_id"()
      AND "target_employee_id" = "public"."current_removed_employee_id"()
      AND "public"."current_account_id"() IS NULL
      AND "public"."has_person_removal"("target_organization_id", "target_employee_id"), false) $$;

CREATE FUNCTION "public"."is_person_purge"("target_organization_id" uuid, "target_employee_id" uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT "public"."is_person_removal"("target_organization_id", "target_employee_id")
           AND NOT EXISTS (
             SELECT 1 FROM "public"."person_removals" r
             WHERE r."organization_id" = "target_organization_id" AND r."employee_id" = "target_employee_id"
               AND r."retained_until" IS NOT NULL
           ) $$;

-- ── Uprawnienia DELETE i polityki RLS ────────────────────────────────────────────────────────────
-- Dzienniki dostępu nadal nie mają UPDATE; DELETE działa wyłącznie w transakcji usuwania bez terminu.
GRANT DELETE ON
  "public"."employee_profiles",
  "public"."leave_entitlements",
  "public"."leave_requests",
  "public"."employee_timesheets",
  "public"."sensitive_access_log",
  "public"."document_access_log"
TO hira_hr_app;

-- Tabele, które wcześniej nie miały DELETE i mają już politykę organization_isolation (FOR ALL).
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY[
    'employee_profiles',
    'leave_entitlements',
    'leave_requests',
    'sensitive_access_log',
    'document_access_log'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_delete_only ON "public".%I AS RESTRICTIVE FOR DELETE
         USING ("employee_id" = "public"."current_removed_employee_id"()
           AND "public"."is_person_purge"("organization_id", "employee_id"))', "name");
  END LOOP;
END;
$$;

-- employee_timesheets nie ma polityki FOR ALL ani FOR DELETE, więc potrzebuje polityki zezwalającej i restrykcyjnej.
CREATE POLICY person_removal_delete ON "public"."employee_timesheets"
  FOR DELETE
  USING (
    "employee_id" = "public"."current_removed_employee_id"()
    AND "public"."is_person_purge"("organization_id", "employee_id")
  );
CREATE POLICY person_removal_delete_only ON "public"."employee_timesheets"
  AS RESTRICTIVE FOR DELETE
  USING (
    "employee_id" = "public"."current_removed_employee_id"()
    AND "public"."is_person_purge"("organization_id", "employee_id")
  );

-- W transakcji usuwania danych osoby nawet tabele z wcześniejszym prawem DELETE sprawdzają zlecenie i brak terminu.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY['employment_contracts', 'employee_documents'] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_scope_delete_guard ON "public".%I AS RESTRICTIVE FOR DELETE
         USING (
           "public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_purge"("organization_id", "employee_id"))
         )', "name");
  END LOOP;
END;
$$;

-- Zadania synchronizacji i ogłoszenia znikają zawsze od razu, ale w transakcji usuwania też wymagają zlecenia.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY['core_employee_sync', 'employment_announcements'] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_scope_delete_guard ON "public".%I AS RESTRICTIVE FOR DELETE
         USING (
           "public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_removal"("organization_id", "employee_id"))
         )', "name");
  END LOOP;
END;
$$;

-- W transakcji usuwania danych osoby aktualizacje dotyczą tylko osoby ze zleceniem.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY[
    'employee_profiles',
    'employment_contracts',
    'leave_entitlements',
    'leave_requests',
    'employee_documents'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_scope_update_guard ON "public".%I AS RESTRICTIVE FOR UPDATE
         USING (
           "public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_removal"("organization_id", "employee_id"))
         )
         WITH CHECK (
           "public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_removal"("organization_id", "employee_id"))
         )', "name");
  END LOOP;
END;
$$;

-- ── Wyzwalacze: akta usuniętej osoby tylko do odczytu ────────────────────────────────────────────
CREATE FUNCTION "public"."assert_only_columns_cleared"(
  "old_row" jsonb,
  "new_row" jsonb,
  "cleared_columns" text[]
) RETURNS void
  LANGUAGE plpgsql IMMUTABLE
  AS $$
DECLARE
  "col" text;
BEGIN
  IF ("new_row" - "cleared_columns" - 'updated_at') IS DISTINCT FROM ("old_row" - "cleared_columns" - 'updated_at') THEN
    RAISE EXCEPTION 'Usuwanie danych osoby może wyczyścić w aktach wyłącznie wskazane kolumny';
  END IF;
  FOREACH "col" IN ARRAY "cleared_columns" LOOP
    IF ("new_row" -> "col") IS DISTINCT FROM ("old_row" -> "col")
       AND ("new_row" -> "col") IS DISTINCT FROM 'null'::jsonb THEN
      RAISE EXCEPTION 'Usuwanie danych osoby może wyłącznie wyczyścić wskazane kolumny';
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION "public"."guard_removed_person_record"() RETURNS trigger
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

  IF NOT "public"."has_person_removal"(OLD."organization_id", OLD."employee_id") THEN
    RETURN OLD;
  END IF;
  IF NOT "public"."is_person_purge"(OLD."organization_id", OLD."employee_id") THEN
    RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "employee_profiles_person_removal_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."employee_profiles"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"(
    'personal_email',
    'personal_phone',
    'mailing_address',
    'emergency_contact',
    'bank_account_encrypted',
    'id_document_encrypted'
  );

CREATE TRIGGER "employment_contracts_person_removal_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."employment_contracts"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('notes');

CREATE TRIGGER "leave_entitlements_person_removal_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."leave_entitlements"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('notes');

CREATE TRIGGER "leave_requests_person_removal_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."leave_requests"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('note', 'decision_note');

CREATE TRIGGER "employee_documents_person_removal_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."employee_documents"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('notes');
