import { TimesheetMonthKey } from "@hirahr/contracts";
import { route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getCompanyTimesheetMonth } from "@/server/timesheet-service";

export const dynamic = "force-dynamic";

export const GET = route<{ month: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  return getCompanyTimesheetMonth(caller, TimesheetMonthKey.parse(params.month));
});
