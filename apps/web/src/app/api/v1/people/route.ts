import { paginated, readJson, route } from "@/server/api";
import { requireUser } from "@/server/auth";
import { hireEmployee, listPeople } from "@/server/people-service";

export const dynamic = "force-dynamic";

export const GET = route(async ({ request }) => {
  const caller = await requireUser(request);
  const page = await listPeople(caller, request.nextUrl.searchParams);
  return paginated(page.items, page.nextCursor);
});

export const POST = route(
  async ({ request }) => {
    const caller = await requireUser(request);
    return hireEmployee(caller, await readJson(request));
  },
  { status: 201 },
);
