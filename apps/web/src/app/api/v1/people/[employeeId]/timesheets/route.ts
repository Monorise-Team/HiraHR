import { paginated, parseUuidParam, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { listEmployeeTimesheets } from "@/server/timesheet-service";

export const dynamic = "force-dynamic";

export const GET = route<{ employeeId: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const employeeId = parseUuidParam(params.employeeId, "employeeId", "Niepoprawny identyfikator osoby");
  const { items, nextCursor } = await listEmployeeTimesheets(caller, employeeId, request.nextUrl.searchParams);
  return paginated(items, nextCursor);
});
