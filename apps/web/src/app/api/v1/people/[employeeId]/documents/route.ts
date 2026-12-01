import { paginated, parseUuidParam, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { listEmployeeDocuments, uploadEmployeeDocument } from "@/server/documents-service";

export const dynamic = "force-dynamic";

const INVALID_ID = "Niepoprawny identyfikator osoby";

export const GET = route<{ employeeId: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const employeeId = parseUuidParam(params.employeeId, "employeeId", INVALID_ID);
  const page = await listEmployeeDocuments(caller, employeeId, request.nextUrl.searchParams);
  return paginated(page.items, page.nextCursor);
});

export const POST = route<{ employeeId: string }>(
  async ({ request, params }) => {
    const caller = await requireUser(request);
    const employeeId = parseUuidParam(params.employeeId, "employeeId", INVALID_ID);
    return uploadEmployeeDocument(caller, employeeId, request);
  },
  { status: 201 },
);
