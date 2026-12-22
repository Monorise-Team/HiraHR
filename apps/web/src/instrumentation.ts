/**
 * Punkt startowy serwera Next.js: w środowisku Node.js uruchamia cykliczne odpytywanie kanału zdarzeń Core,
 * ponawianie wysyłki outboxu zdarzeń produktu (integracje K-05 i K-07), zmian kadrowych do Core (K-06)
 * oraz sprawdzanie ogłoszeń końca zatrudnienia (K-07).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [
      { startCoreEventPolling },
      { startAbsenceOutboxPolling },
      { startCoreEmployeeSyncPolling },
      { startEmploymentAnnouncementsPolling },
    ] = await Promise.all([
      import("./server/event-feed"),
      import("./server/absence-events"),
      import("./server/core-employee-sync"),
      import("./server/employment-events"),
    ]);
    startCoreEventPolling();
    startAbsenceOutboxPolling();
    startCoreEmployeeSyncPolling();
    startEmploymentAnnouncementsPolling();
  }
}
