-- K-11 (ADR-0122): ewidencja czasu pracy z zatwierdzonych miesięcy TimoTime
-- (`timotime.timesheet.approved` i `timotime.timesheet.reopened` z kanału zdarzeń Core).
-- Jeden wiersz to miesiąc jednej osoby. `resource_version` rośnie z każdym zdarzeniem tego miesiąca (obu typów),
-- więc spóźnione starsze zdarzenie nigdy nie nadpisze nowszego stanu.
CREATE TYPE "public"."TimesheetState" AS ENUM ('APPROVED', 'REOPENED');

CREATE TABLE "public"."employee_timesheets" (
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "state" "public"."TimesheetState" NOT NULL,
    "resource_version" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "days" JSONB,
    "totals" JSONB,
    "approved_at" TIMESTAMPTZ(3),
    "reopened_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_timesheets_pkey" PRIMARY KEY ("organization_id", "employee_id", "month"),
    CONSTRAINT "employee_timesheets_month_check" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "employee_timesheets_versions_check" CHECK ("resource_version" > 0 AND "revision" > 0),
    -- Dni, sumy i data zatwierdzenia są zawsze razem: komplet z jednego zatwierdzenia albo nic
    CONSTRAINT "employee_timesheets_snapshot_check" CHECK (
        ("days" IS NULL AND "totals" IS NULL AND "approved_at" IS NULL)
        OR (
            "days" IS NOT NULL AND "totals" IS NOT NULL AND "approved_at" IS NOT NULL
            AND jsonb_typeof("days") = 'array' AND jsonb_typeof("totals") = 'object'
        )
    ),
    CONSTRAINT "employee_timesheets_state_check" CHECK (
        ("state" = 'APPROVED' AND "days" IS NOT NULL AND "reopened_at" IS NULL)
        OR ("state" = 'REOPENED' AND "reopened_at" IS NOT NULL)
    )
);

CREATE INDEX "employee_timesheets_organization_id_month_idx"
    ON "public"."employee_timesheets"("organization_id", "month");

-- Bez DELETE: ewidencja czasu pracy jest dokumentacją pracowniczą (ADR-0120, ADR-0122)
REVOKE ALL ON "public"."employee_timesheets" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE ON "public"."employee_timesheets" TO hira_hr_app;

ALTER TABLE "public"."employee_timesheets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."employee_timesheets" FORCE ROW LEVEL SECURITY;

CREATE POLICY organization_read ON "public"."employee_timesheets"
    FOR SELECT
    USING ("organization_id" = "public"."current_organization_id"());

-- Zapisuje tylko odbiór zdarzeń (kontekst firmy bez osoby): z HiraHR nikt nie zmieni zatwierdzonych godzin
CREATE POLICY system_insert ON "public"."employee_timesheets"
    FOR INSERT
    WITH CHECK (
        "organization_id" = "public"."current_organization_id"()
        AND "public"."current_account_id"() IS NULL
    );

CREATE POLICY system_update ON "public"."employee_timesheets"
    FOR UPDATE
    USING (
        "organization_id" = "public"."current_organization_id"()
        AND "public"."current_account_id"() IS NULL
    )
    WITH CHECK (
        "organization_id" = "public"."current_organization_id"()
        AND "public"."current_account_id"() IS NULL
    );
