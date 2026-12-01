-- Etap 3 HiraHR (ADR-0104): akta osobowe w częściach A–E i dokumenty dodatkowe.
-- Plik leży zaszyfrowany w aplikacji (AES-256-GCM) w magazynie zgodnym z S3; w bazie tylko metadane i dziennik.

-- CreateEnum
CREATE TYPE "public"."DocumentCategory" AS ENUM ('A', 'B', 'C', 'D', 'E', 'OTHER');
CREATE TYPE "public"."DocumentLogAction" AS ENUM ('UPLOAD', 'DOWNLOAD', 'UPDATE', 'DELETE');

-- CreateTable
CREATE TABLE "public"."employee_documents" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "category" "public"."DocumentCategory" NOT NULL,
    "title" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "encryption_key_id" TEXT NOT NULL,
    "document_date" DATE,
    "visible_to_employee" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "uploaded_by_account_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "employee_documents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "employee_documents_title_check" CHECK (char_length("title") BETWEEN 1 AND 200 AND btrim("title") <> ''),
    CONSTRAINT "employee_documents_file_name_check" CHECK (char_length("file_name") BETWEEN 1 AND 255),
    CONSTRAINT "employee_documents_content_type_check" CHECK (char_length("content_type") BETWEEN 1 AND 100),
    -- Twardy sufit 100 MB; zwykły limit pliku (25 MB) pilnuje aplikacja
    CONSTRAINT "employee_documents_size_check" CHECK ("size_bytes" BETWEEN 1 AND 104857600),
    CONSTRAINT "employee_documents_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
    -- Klucz obiektu wynika z wiersza: plik nie może wskazywać obiektu innej osoby ani firmy we wspólnym zasobniku
    CONSTRAINT "employee_documents_storage_key_check" CHECK (
        "storage_key" = 'documents/' || "organization_id"::text || '/' || "employee_id"::text || '/' || "id"::text
    ),
    CONSTRAINT "employee_documents_encryption_key_id_check" CHECK ("encryption_key_id" ~ '^[A-Za-z0-9_-]{1,32}$'),
    CONSTRAINT "employee_documents_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 1000)
);

CREATE TABLE "public"."document_access_log" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "actor_account_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "document_title" TEXT NOT NULL,
    "category" "public"."DocumentCategory" NOT NULL,
    "action" "public"."DocumentLogAction" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_access_log_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "document_access_log_title_check" CHECK (char_length("document_title") BETWEEN 1 AND 200)
);

-- CreateIndex
CREATE INDEX "employee_documents_organization_id_employee_id_created_at_i_idx" ON "public"."employee_documents"("organization_id", "employee_id", "created_at", "id");
CREATE UNIQUE INDEX "employee_documents_organization_id_id_key" ON "public"."employee_documents"("organization_id", "id");
CREATE UNIQUE INDEX "employee_documents_storage_key_key" ON "public"."employee_documents"("storage_key");
CREATE INDEX "document_access_log_org_employee_created_idx" ON "public"."document_access_log"("organization_id", "employee_id", "created_at", "id");

-- ── Uprawnienia roli aplikacji ─────────────────────────────────────────────────────────────────────
-- Migracja początkowa nadaje domyślnie pełne prawa do nowych tabel; odbieramy je i nadajemy potrzebne.
-- Dokument wpisany przez pomyłkę można usunąć (DELETE); dziennik akt jest tylko do dopisywania.
REVOKE ALL ON "public"."employee_documents", "public"."document_access_log" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."employee_documents" TO hira_hr_app;
GRANT SELECT, INSERT ON "public"."document_access_log" TO hira_hr_app;

-- ── Separacja firm przez RLS (ADR-0037) ────────────────────────────────────────────────────────────
ALTER TABLE "public"."employee_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."employee_documents" FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_isolation ON "public"."employee_documents"
    USING ("organization_id" = "public"."current_organization_id"())
    WITH CHECK ("organization_id" = "public"."current_organization_id"());

ALTER TABLE "public"."document_access_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."document_access_log" FORCE ROW LEVEL SECURITY;
-- Wpis zawsze w imieniu zalogowanej osoby z jej firmy
CREATE POLICY organization_isolation ON "public"."document_access_log"
    USING ("organization_id" = "public"."current_organization_id"())
    WITH CHECK (
        "organization_id" = "public"."current_organization_id"()
        AND "actor_account_id" = "public"."current_account_id"()
    );
