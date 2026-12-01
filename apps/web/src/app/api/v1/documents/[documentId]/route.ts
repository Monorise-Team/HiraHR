import { parseUuidParam, readJson, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { deleteEmployeeDocument, updateEmployeeDocument } from "@/server/documents-service";

export const dynamic = "force-dynamic";

const INVALID_ID = "Niepoprawny identyfikator dokumentu";

export const PATCH = route<{ documentId: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const documentId = parseUuidParam(params.documentId, "documentId", INVALID_ID);
  return updateEmployeeDocument(caller, documentId, await readJson(request));
});

export const DELETE = route<{ documentId: string }>(
  async ({ request, params }) => {
    const caller = await requireUser(request);
    await deleteEmployeeDocument(caller, parseUuidParam(params.documentId, "documentId", INVALID_ID));
  },
  { status: 204 },
);
