import { readJson, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getLaborCostSettings, updateLaborCostSettings } from "@/server/labor-cost-service";

export const dynamic = "force-dynamic";

export const GET = route(async ({ request }) => getLaborCostSettings(await requireUser(request)));

export const PUT = route(async ({ request }) => {
  const caller = await requireUser(request);
  return updateLaborCostSettings(caller, await readJson(request));
});
