import { TimesheetMonthKey } from "@hirahr/contracts";
import { parseUuidParam, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getEmployeeTimesheet } from "@/server/timesheet-service";

export const dynamic = "force-dynamic";

export const GET = route<{ employeeId: string; month: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const employeeId = parseUuidParam(params.employeeId, "employeeId", "Niepoprawny identyfikator osoby");
  return getEmployeeTimesheet(caller, employeeId, TimesheetMonthKey.parse(params.month));
});
