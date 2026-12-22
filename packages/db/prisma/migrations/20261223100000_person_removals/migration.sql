-- Usunięcie danych osoby (K-26, ADR-0120).
--
-- Core zleca usunięcie, a HiraHR od razu usuwa kontakty prywatne, numer konta, numer dokumentu tożsamości, notatki,
-- niezatwierdzone urlopy i dokumenty dodatkowe. Akta osobowe A-E, umowy, zatwierdzone urlopy i miesiące czasu pracy
-- zostają do "retained_until" tylko do odczytu, a potem znikają razem z plikami. Baza pilnuje, że:
--   1. zapisy i usuwanie po zleceniu wykonuje tylko transakcja usuwania danych tej osoby,
--   2. samo ustawienie zmiennej transakcji bez zlecenia w "person_removals" nie usuwa żadnego wiersza,
--   3. podczas usuwania zmieniają się wyłącznie wyznaczone pola (notatki i dane kontaktowe lub wrażliwe do wyczyszczenia),
--   4. zatrzymanych akt i dzienników nie da się usunąć, dopóki zlecenie ma ustawiony termin przechowywania.

-- Zlecenia: tylko identyfikatory (osoba w Core nie ma już wtedy danych) i daty, dlatego bez RLS.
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

-- CreateIndex
CREATE UNIQUE INDEX "person_removals_organization_id_employee_id_key" ON "public"."person_removals"("organization_id", "employee_id");

REVOKE ALL ON "public"."person_removals" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE ON "public"."person_removals" TO hira_hr_app;

-- Kolejka plików do usunięcia z magazynu S3 po usunięciu wiersza dokumentu. Tylko identyfikatory, bez RLS.
CREATE TABLE "public"."person_removal_files" (
    "storage_key" TEXT NOT NULL,
    "request_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_removal_files_pkey" PRIMARY KEY ("storage_key"),
    CONSTRAINT "person_removal_files_request_id_fkey"
        FOREIGN KEY ("request_id") REFERENCES "public"."person_removals"("request_id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "person_removal_files_request_id_idx" ON "public"."person_removal_files"("request_id");

REVOKE ALL ON "public"."person_removal_files" FROM hira_hr_app;
GRANT SELECT, INSERT, DELETE ON "public"."person_removal_files" TO hira_hr_app;

-- ── Kontekst transakcji (applyPersonRemovalScope w @hirahr/db) ───────────────────────────────────
-- app.removed_employee_id = '<uuid>' w firmie z app.organization_id i bez konta użytkownika.
-- Samo ustawienie nie wystarcza: funkcje sprawdzają też zlecenie w "person_removals".
CREATE FUNCTION "public"."current_removed_employee_id"() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.removed_employee_id', true), '')::uuid $$;

CREATE FUNCTION "public"."is_person_removal"("target_organization_id" uuid, "target_employee_id" uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT COALESCE(
      "target_organization_id" = "public"."current_organization_id"()
      AND "target_employee_id" = "public"."current_removed_employee_id"()
      AND "public"."current_account_id"() IS NULL
      AND EXISTS (
        SELECT 1 FROM "public"."person_removals" r
        WHERE r."organization_id" = "target_organization_id" AND r."employee_id" = "target_employee_id"
      ), false) $$;

CREATE FUNCTION "public"."is_person_purge"("target_organization_id" uuid, "target_employee_id" uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT "public"."is_person_removal"("target_organization_id", "target_employee_id")
           AND NOT EXISTS (
             SELECT 1 FROM "public"."person_removals" r
             WHERE r."organization_id" = "target_organization_id" AND r."employee_id" = "target_employee_id"
               AND r."retained_until" IS NOT NULL
           ) $$;

-- ── Prawa DELETE i restrykcyjne polityki RLS ─────────────────────────────────────────────────────
-- Rola aplikacji dostaje DELETE na tych sześciu tabelach dopiero tutaj. Dzienniki pozostają bez UPDATE.
GRANT DELETE ON
  "public"."employee_profiles",
  "public"."leave_entitlements",
  "public"."leave_requests",
  "public"."employee_timesheets",
  "public"."sensitive_access_log",
  "public"."document_access_log"
TO hira_hr_app;

-- "employee_timesheets" nie ma polityki FOR ALL ani FOR DELETE, więc potrzebuje też zwykłej polityki DELETE.
CREATE POLICY person_removal_delete ON "public"."employee_timesheets"
    FOR DELETE
    USING (
        "employee_id" = "public"."current_removed_employee_id"()
        AND "public"."is_person_purge"("organization_id", "employee_id")
    );

-- Polityki restrykcyjne ograniczają nowe prawo DELETE wyłącznie do czyszczenia danych ze zleceniem bez terminu.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY[
    'employee_profiles',
    'leave_entitlements',
    'leave_requests',
    'employee_timesheets',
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

-- Tabele z wcześniejszym prawem DELETE: gdy ustawiono app.removed_employee_id, operacja wymaga zlecenia.
DO $$
DECLARE
  "name" text;
BEGIN
  FOREACH "name" IN ARRAY ARRAY['employment_contracts', 'employee_documents'] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_delete_guard ON "public".%I AS RESTRICTIVE FOR DELETE
         USING ("public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_purge"("organization_id", "employee_id")))', "name");
  END LOOP;
  FOREACH "name" IN ARRAY ARRAY['core_employee_sync', 'employment_announcements'] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_delete_guard ON "public".%I AS RESTRICTIVE FOR DELETE
         USING ("public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_removal"("organization_id", "employee_id")))', "name");
  END LOOP;
  FOREACH "name" IN ARRAY ARRAY[
    'employee_profiles',
    'employment_contracts',
    'leave_entitlements',
    'leave_requests',
    'employee_documents'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY person_removal_update_guard ON "public".%I AS RESTRICTIVE FOR UPDATE
         USING ("public"."current_removed_employee_id"() IS NULL
           OR ("employee_id" = "public"."current_removed_employee_id"()
             AND "public"."is_person_removal"("organization_id", "employee_id")))', "name");
  END LOOP;
END;
$$;

-- ── Wyzwalacze ochrony akt po usunięciu osoby ────────────────────────────────────────────────────
-- W transakcji usuwania danych osoby można zmieniać wyłącznie wskazane kolumny (poza "updated_at").
CREATE FUNCTION "public"."assert_only_columns_changed"("old_row" jsonb, "new_row" jsonb, "allowed_columns" text[]) RETURNS void
  LANGUAGE plpgsql IMMUTABLE
  AS $$
BEGIN
  IF ("new_row" - "allowed_columns" - 'updated_at') IS DISTINCT FROM ("old_row" - "allowed_columns" - 'updated_at') THEN
    RAISE EXCEPTION 'Usuwanie danych osoby zmienia tylko wyznaczone pola';
  END IF;
END;
$$;

CREATE FUNCTION "public"."guard_removed_person_record"() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  "target_organization_id" uuid;
  "target_employee_id" uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    "target_organization_id" := NEW."organization_id";
    "target_employee_id" := NEW."employee_id";
  ELSE
    "target_organization_id" := OLD."organization_id";
    "target_employee_id" := OLD."employee_id";
  END IF;

  IF TG_OP = 'UPDATE'
    AND (NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
      OR NEW."employee_id" IS DISTINCT FROM OLD."employee_id")
    AND EXISTS (
      SELECT 1 FROM "public"."person_removals" r
      WHERE r."organization_id" = NEW."organization_id" AND r."employee_id" = NEW."employee_id"
    )
  THEN
    RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "public"."person_removals" r
    WHERE r."organization_id" = "target_organization_id" AND r."employee_id" = "target_employee_id"
  ) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF NOT "public"."is_person_removal"("target_organization_id", "target_employee_id") THEN
    RAISE EXCEPTION 'Dane tej osoby usunięto. Akta można tylko przeglądać.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'Usuwanie danych osoby nie może dopisywać wierszy do akt.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF NOT "public"."is_person_purge"("target_organization_id", "target_employee_id") THEN
      RAISE EXCEPTION 'Nie można usunąć akt przed końcem terminu przechowywania.';
    END IF;
    RETURN OLD;
  END IF;

  PERFORM "public"."assert_only_columns_changed"(to_jsonb(OLD), to_jsonb(NEW), TG_ARGV);
  RETURN NEW;
END;
$$;

CREATE TRIGGER "person_removal_record_guard"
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

CREATE TRIGGER "person_removal_record_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."employment_contracts"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('notes');

CREATE TRIGGER "person_removal_record_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."leave_entitlements"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('notes');

CREATE TRIGGER "person_removal_record_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."leave_requests"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('note', 'decision_note');

CREATE TRIGGER "person_removal_record_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "public"."employee_documents"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_removed_person_record"('notes');
