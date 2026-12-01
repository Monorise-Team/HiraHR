import { parseUuidParam, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getDocumentsSummary } from "@/server/documents-service";

export const dynamic = "force-dynamic";

export const GET = route<{ employeeId: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const employeeId = parseUuidParam(params.employeeId, "employeeId", "Niepoprawny identyfikator osoby");
  return getDocumentsSummary(caller, employeeId);
});
