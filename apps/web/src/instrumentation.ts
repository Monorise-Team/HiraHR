/**
 * Punkt startowy serwera Next.js: w środowisku Node.js uruchamia cykliczne odpytywanie kanału zdarzeń Core,
 * ponawianie wysyłki outboxu zdarzeń produktu (integracje K-05 i K-07), zmian kadrowych do Core (K-06),
 * sprawdzanie ogłoszeń końca zatrudnienia (K-07), przeliczanie zużycia miejsca na pliki raz na dobę (K-22, ADR-0121),
 * potwierdzanie usunięcia danych osób oraz eksport danych firmy (K-26, ADR-0120).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [
      { startCoreEventPolling },
      { startAbsenceOutboxPolling },
      { startCoreEmployeeSyncPolling },
      { startEmploymentAnnouncementsPolling },
      { startStorageUsageJob },
      { startPersonRemovals },
      { startDataExports },
    ] = await Promise.all([
      import("./server/event-feed"),
      import("./server/absence-events"),
      import("./server/core-employee-sync"),
      import("./server/employment-events"),
      import("./server/storage-usage-job"),
      import("./server/person-removals"),
      import("./server/data-exports"),
    ]);
    startCoreEventPolling();
    startAbsenceOutboxPolling();
    startCoreEmployeeSyncPolling();
    startEmploymentAnnouncementsPolling();
    startStorageUsageJob();
    startPersonRemovals();
    startDataExports();
  }
}
