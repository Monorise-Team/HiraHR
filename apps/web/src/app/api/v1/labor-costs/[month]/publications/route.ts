import { TimesheetMonthKey } from "@hirahr/contracts";
import { readJson, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { publishLaborCosts } from "@/server/labor-cost-service";

export const dynamic = "force-dynamic";

export const POST = route<{ month: string }>(
  async ({ request, params }) => {
    const caller = await requireUser(request);
    return publishLaborCosts(caller, TimesheetMonthKey.parse(params.month), await readJson(request));
  },
  { status: 201 },
);
