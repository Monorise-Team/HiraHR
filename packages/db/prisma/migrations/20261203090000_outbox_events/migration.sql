-- Integracja K-05 HiraHR (ADR-0045, ADR-0105): transakcyjny outbox zdarzeń produktu dla MonoriseCore.
-- Zdarzenie powstaje w tej samej transakcji withUser co zmiana nieobecności, a proces wysyłający
-- (withOutboxWorker) publikuje oczekujące wiersze partiami do Core bez prawa do INSERT, DELETE
-- i bez możliwości zmiany treści zapisanej koperty.

-- CreateTable
CREATE TABLE "public"."outbox_events" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "resource_version" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "published_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "failed_at" TIMESTAMPTZ(3),
    "last_error" TEXT,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "outbox_events_type_check" CHECK ("type" ~ '^hirahr(\.[a-z][a-z0-9_]*)+$' AND char_length("type") <= 128),
    CONSTRAINT "outbox_events_version_check" CHECK ("version" BETWEEN 1 AND 1000),
    CONSTRAINT "outbox_events_resource_type_check" CHECK ("resource_type" ~ '^[a-z][a-z0-9_]{0,63}$'),
    CONSTRAINT "outbox_events_resource_id_check" CHECK (char_length("resource_id") BETWEEN 1 AND 128),
    CONSTRAINT "outbox_events_resource_version_check" CHECK ("resource_version" >= 1),
    CONSTRAINT "outbox_events_payload_check" CHECK (jsonb_typeof("payload") = 'object'),
    CONSTRAINT "outbox_events_attempts_check" CHECK ("attempts" >= 0),
    CONSTRAINT "outbox_events_last_error_check" CHECK ("last_error" IS NULL OR char_length("last_error") <= 500),
    CONSTRAINT "outbox_events_state_check" CHECK (NOT ("published_at" IS NOT NULL AND "failed_at" IS NOT NULL))
);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_resource_version_key" ON "public"."outbox_events"("organization_id", "resource_type", "resource_id", "resource_version");
CREATE INDEX "outbox_events_pending_idx" ON "public"."outbox_events"("next_attempt_at", "occurred_at", "id");
CREATE INDEX "outbox_events_unpublished_idx" ON "public"."outbox_events"("next_attempt_at", "occurred_at", "resource_version", "id")
    WHERE ("published_at" IS NULL AND "failed_at" IS NULL);

-- ── Niezmienność koperty zdarzenia przy UPDATE ────────────────────────────────────────────────────
CREATE FUNCTION "public"."guard_outbox_event_immutable"() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
    OR NEW."type" IS DISTINCT FROM OLD."type"
    OR NEW."version" IS DISTINCT FROM OLD."version"
    OR NEW."resource_type" IS DISTINCT FROM OLD."resource_type"
    OR NEW."resource_id" IS DISTINCT FROM OLD."resource_id"
    OR NEW."resource_version" IS DISTINCT FROM OLD."resource_version"
    OR NEW."payload" IS DISTINCT FROM OLD."payload"
    OR NEW."occurred_at" IS DISTINCT FROM OLD."occurred_at"
  THEN
    RAISE EXCEPTION 'Koperta zdarzenia w outbox_events jest niezmienna';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "outbox_events_immutable_envelope"
  BEFORE UPDATE ON "public"."outbox_events"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."guard_outbox_event_immutable"();

-- ── Uprawnienia roli aplikacji ────────────────────────────────────────────────────────────────────
-- Bez DELETE: opublikowane wiersze mają ustawione published_at, a błędne (np. 409) failed_at,
-- dzięki czemu licznik wersji zasobu (resource_version) nigdy się nie cofa.
REVOKE ALL ON "public"."outbox_events" FROM hira_hr_app;
GRANT SELECT, INSERT, UPDATE ON "public"."outbox_events" TO hira_hr_app;

-- ── Separacja firm przez RLS i kontekst procesu wysyłającego (ADR-0037, ADR-0045) ────────────────
CREATE FUNCTION "public"."is_outbox_worker"() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT current_setting('app.outbox_worker', true) = 'true'
           AND "public"."current_organization_id"() IS NULL
           AND "public"."current_account_id"() IS NULL $$;

ALTER TABLE "public"."outbox_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."outbox_events" FORCE ROW LEVEL SECURITY;

CREATE POLICY organization_isolation ON "public"."outbox_events"
    USING ("organization_id" = "public"."current_organization_id"())
    WITH CHECK ("organization_id" = "public"."current_organization_id"());

CREATE POLICY outbox_worker_select ON "public"."outbox_events"
    FOR SELECT
    USING ("public"."is_outbox_worker"());

CREATE POLICY outbox_worker_update ON "public"."outbox_events"
    FOR UPDATE
    USING ("public"."is_outbox_worker"())
    WITH CHECK ("public"."is_outbox_worker"());
