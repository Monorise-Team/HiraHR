import { TimesheetExportQuery, TimesheetMonthKey } from "@hirahr/contracts";
import { route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { exportCompanyTimesheets } from "@/server/timesheet-service";

export const dynamic = "force-dynamic";

export const GET = route<{ month: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const query = TimesheetExportQuery.parse({ rows: request.nextUrl.searchParams.get("rows") ?? undefined });
  return exportCompanyTimesheets(caller, TimesheetMonthKey.parse(params.month), query);
});
