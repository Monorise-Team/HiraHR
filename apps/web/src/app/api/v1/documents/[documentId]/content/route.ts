import { parseUuidParam, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getDocumentContent } from "@/server/documents-service";

export const dynamic = "force-dynamic";

export const GET = route<{ documentId: string }>(async ({ request, params }) => {
  const caller = await requireUser(request);
  const documentId = parseUuidParam(params.documentId, "documentId", "Niepoprawny identyfikator dokumentu");
  return getDocumentContent(caller, documentId, request);
});
