-- K-22 (ADR-0121): lista firm, które mają dokumenty. Tylko identyfikatory, bez danych firmowych i bez RLS; przeliczenie
-- zużycia miejsca raz na dobę bierze z niej firmy, a sumę plików każdej z nich liczy pod jej RLS.
CREATE TABLE "public"."document_organizations" (
    "organization_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_organizations_pkey" PRIMARY KEY ("organization_id")
);

REVOKE ALL ON "public"."document_organizations" FROM hira_hr_app;
GRANT SELECT, INSERT, DELETE ON "public"."document_organizations" TO hira_hr_app;

-- Uzupełnienie z istniejących dokumentów. Migrację uruchamia właściciel tabel, a `employee_documents` ma FORCE RLS,
-- więc na czas odczytu wyłączamy je i przywracamy w tej samej transakcji.
ALTER TABLE "public"."employee_documents" NO FORCE ROW LEVEL SECURITY;

INSERT INTO "public"."document_organizations" ("organization_id")
SELECT DISTINCT "organization_id" FROM "public"."employee_documents"
ON CONFLICT ("organization_id") DO NOTHING;

ALTER TABLE "public"."employee_documents" FORCE ROW LEVEL SECURITY;
