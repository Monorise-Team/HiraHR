import { parseUuidParam, readJson, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { updateCostUnit } from "@/server/labor-cost-service";

export const dynamic = "force-dynamic";

export const PUT = route<{ employeeId: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const employeeId = parseUuidParam(params.employeeId, "employeeId", "Niepoprawny identyfikator osoby");
  return updateCostUnit(caller, employeeId, await readJson(request));
});
