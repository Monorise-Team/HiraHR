import { TimesheetMonthKey } from "@hirahr/contracts";
import { route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getLaborCostMonth } from "@/server/labor-cost-service";

export const dynamic = "force-dynamic";

export const GET = route<{ month: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  return getLaborCostMonth(caller, TimesheetMonthKey.parse(params.month));
});
