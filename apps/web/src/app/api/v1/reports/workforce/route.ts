import { route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getWorkforceReport } from "@/server/workforce-report-service";

export const dynamic = "force-dynamic";

export const GET = route(async ({ request }) => {
  const caller = await requireUser(request);
  return getWorkforceReport(caller, request.nextUrl.searchParams);
});
