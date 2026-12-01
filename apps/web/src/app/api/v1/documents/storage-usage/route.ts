import { route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { getDocumentStorageUsage } from "@/server/documents-service";

export const dynamic = "force-dynamic";

export const GET = route(async ({ request }) => {
  const caller = await requireUser(request);
  return getDocumentStorageUsage(caller);
});
