-- K-06 (ADR-0106): zadania synchronizacji pracownika z Core. Zmiana umowy zapisuje (w tej samej transakcji) zadanie
-- „wyślij do Core stan kadrowy tej osoby” z datą `next_run_on`. Proces w tle wysyła stanowisko, grafik z etatu
-- i status zatrudnienia, a potem przestawia zadanie na najbliższą przyszłą datę zmiany umowy albo je usuwa.
CREATE TABLE "public"."core_employee_sync" (
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "next_run_on" DATE NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "core_employee_sync_pkey" PRIMARY KEY ("organization_id", "employee_id"),
    CONSTRAINT "core_employee_sync_attempts_check" CHECK ("attempts" >= 0),
    CONSTRAINT "core_employee_sync_last_error_check" CHECK ("last_error" IS NULL OR char_length("last_error") <= 500)
);

CREATE INDEX "core_employee_sync_due_idx" ON "public"."core_employee_sync"("next_run_on");

REVOKE ALL ON "public"."core_employee_sync" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."core_employee_sync" TO hira_hr_app;

ALTER TABLE "public"."core_employee_sync" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."core_employee_sync" FORCE ROW LEVEL SECURITY;

-- Osoba z firmy i proces w kontekście jednej firmy: tylko wiersze tej firmy
CREATE POLICY organization_isolation ON "public"."core_employee_sync"
    USING ("organization_id" = "public"."current_organization_id"())
    WITH CHECK ("organization_id" = "public"."current_organization_id"());

-- Proces w tle (bez kontekstu firmy) widzi tylko listę zadań do wykonania
CREATE POLICY worker_read ON "public"."core_employee_sync"
    FOR SELECT
    USING ("public"."is_outbox_worker"());
