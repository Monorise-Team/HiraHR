import "server-only";
import type { CoreClient } from "@monorise-team/sdk";
import { uuidv7 } from "@hirahr/db";
import { ApiFailure } from "./api";
import { getMachineCoreClient } from "./core";

/** Krótki limit czasu dla wpisu w dzienniku Core (ms), żeby awaria Core szybko dała zrozumiały błąd. */
export const DEFAULT_AUDIT_TIMEOUT_MS = 3_000;

export const AUDIT_UNAVAILABLE_MESSAGE =
  "Nie udało się zapisać tej czynności w dzienniku firmy, więc jej nie wykonano. Spróbuj ponownie za chwilę.";

export interface AuditEntryInput {
  readonly organizationId: string;
  /** Akcja z prefiksem produktu, np. `hirahr.timesheets.exported`. */
  readonly action: `hirahr.${string}`;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly actorAccountId: string;
  /** Tylko okres, rodzaj pliku, liczby, nazwa widoku i identyfikatory: bez nazwisk, godzin i danych wrażliwych. */
  readonly metadata: Readonly<Record<string, string | number | boolean | null>>;
}

export interface AuditEntryOptions {
  core?: Pick<CoreClient, "createProductAuditEntry">;
  timeoutMs?: number;
}

/**
 * Wpis HiraHR we wspólnym dzienniku zdarzeń firmy w Core (ADR-0105), widoczny w Portalu. Wpis jest warunkiem
 * czynności: gdy Core go nie przyjmie, rzuca `503`, a wywołujący nie wydaje danych. Każde wywołanie to osobny wpis
 * (własny `Idempotency-Key`), bo dwa pobrania tego samego zestawienia to dwa zdarzenia.
 */
export async function recordAuditEntry(input: AuditEntryInput, options: AuditEntryOptions = {}): Promise<void> {
  const core = options.core ?? getMachineCoreClient();
  try {
    await core.createProductAuditEntry({
      path: { organizationId: input.organizationId },
      body: {
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        actorAccountId: input.actorAccountId,
        metadata: { ...input.metadata },
      },
      headers: { "Idempotency-Key": `${input.action}:${uuidv7()}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS),
    });
  } catch (error) {
    console.warn(
      `[hirahr.audit] Nie udało się zapisać wpisu ${input.action} w dzienniku Core (${error instanceof Error ? error.name : "błąd"}).`,
    );
    throw new ApiFailure(503, "INTERNAL_ERROR", AUDIT_UNAVAILABLE_MESSAGE);
  }
}
