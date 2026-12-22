import "server-only";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { withOrganizationSystem } from "@hirahr/db";
import { createStorageLimit, type StorageAllowance, type StorageLimit } from "@monorise-team/sdk";
import { getUsageCoreClient } from "./core";
import { getDb } from "./db";

/**
 * Wspólny limit miejsca na pliki firmy (K-22, ADR-0121). Core zna limit firmy i sumę plików ze wszystkich aplikacji,
 * a HiraHR zgłasza mu swoją sumę i w odpowiedzi dostaje, ile może zająć. Pamięć na minutę, odstępy między raportami
 * i zachowanie przy awarii Core (plik jest przyjmowany) są w `createStorageLimit` z `@monorise-team/sdk`.
 */

/** Suma dokumentów firmy, liczona pod jej RLS (także poza żądaniem użytkownika, np. raz na dobę). */
async function measureDocuments(organizationId: string): Promise<number> {
  const aggregate = await withOrganizationSystem(getDb(), organizationId, (tx) =>
    tx.employeeDocument.aggregate({ _sum: { sizeBytes: true } }),
  );
  return Number(aggregate._sum.sizeBytes ?? 0);
}

// Jeden pomocnik na proces: osobne kopie modułów (trasy, instrumentacja, HMR) mają widzieć te same raporty i odstępy
const processGlobal = globalThis as typeof globalThis & { __hirahrStorageLimit?: StorageLimit };

function getStorageLimit(): StorageLimit {
  processGlobal.__hirahrStorageLimit ??= createStorageLimit({
    core: { reportProductUsage: (request) => getUsageCoreClient().reportProductUsage(request) },
    productKey: HIRAHR_PERMISSIONS.product,
    measure: measureDocuments,
    onError: (error, organizationId) => {
      console.warn(
        `[hirahr.storage] Nie udało się zgłosić zużycia miejsca firmy ${organizationId} do MonoriseCore:`,
        error instanceof Error ? error.message : error,
      );
    },
  });
  return processGlobal.__hirahrStorageLimit;
}

/** Ile miejsca mogą zająć dokumenty firmy. `null`, gdy Core nie odpowiada: wtedy dokument jest przyjmowany. */
export function getStorageAllowance(organizationId: string): Promise<StorageAllowance | null> {
  return getStorageLimit().allowance(organizationId);
}

/** Po dodaniu albo usunięciu dokumentu: zgłoszenie nowej sumy do Core w tle, najwyżej raz na minutę na firmę. */
export function reportStorageChange(organizationId: string): void {
  getStorageLimit().changed(organizationId);
}

/** Przelicza i zgłasza po kolei wskazane firmy (zadanie w tle raz na dobę). */
export function reportStorageUsage(organizationIds: Iterable<string>): Promise<void> {
  return getStorageLimit().reportAll(organizationIds);
}

/** Zapomina zapamiętany stan firm (testy). */
export function resetStorageLimitForTests(): void {
  processGlobal.__hirahrStorageLimit = undefined;
}
