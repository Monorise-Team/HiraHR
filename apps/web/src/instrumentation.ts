/**
 * Punkt startowy serwera Next.js: w środowisku Node.js uruchamia cykliczne odpytywanie kanału zdarzeń Core
 * oraz ponawianie wysyłki outboxu zdarzeń produktu (integracja K-05) i zmian kadrowych do Core (K-06).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ startCoreEventPolling }, { startAbsenceOutboxPolling }, { startCoreEmployeeSyncPolling }] =
      await Promise.all([
        import("./server/event-feed"),
        import("./server/absence-events"),
        import("./server/core-employee-sync"),
      ]);
    startCoreEventPolling();
    startAbsenceOutboxPolling();
    startCoreEmployeeSyncPolling();
  }
}
