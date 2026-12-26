/**
 * Trasy API HiraHR dla testów, które wołają prawdziwe handlery Next.js bez serwera (kontrakt produktu, tryb wsparcia).
 * Test kontraktu pilnuje, że lista zgadza się z katalogiem `ROUTES`.
 */
import type { ProductContractBaseConfig } from "@monorise-team/testing";
import { NextRequest } from "next/server";
import * as health from "@/app/api/v1/health/route";
import * as contractById from "@/app/api/v1/contracts/[contractId]/route";
import * as documentContent from "@/app/api/v1/documents/[documentId]/content/route";
import * as documentById from "@/app/api/v1/documents/[documentId]/route";
import * as documentStorageUsage from "@/app/api/v1/documents/storage-usage/route";
import * as laborCostPeople from "@/app/api/v1/labor-costs/[month]/people/route";
import * as laborCostPublications from "@/app/api/v1/labor-costs/[month]/publications/route";
import * as laborCostMonth from "@/app/api/v1/labor-costs/[month]/route";
import * as laborCostUnit from "@/app/api/v1/labor-costs/cost-units/[employeeId]/route";
import * as laborCostSettings from "@/app/api/v1/labor-costs/settings/route";
import * as leaveCalendar from "@/app/api/v1/leave/calendar/route";
import * as leaveDaysOff from "@/app/api/v1/leave/days-off/route";
import * as leaveRequestCancel from "@/app/api/v1/leave/requests/[requestId]/cancel/route";
import * as leaveRequestDecision from "@/app/api/v1/leave/requests/[requestId]/decision/route";
import * as leaveRequests from "@/app/api/v1/leave/requests/route";
import * as leaveWorkingDays from "@/app/api/v1/leave/working-days/route";
import * as me from "@/app/api/v1/me/route";
import * as person from "@/app/api/v1/people/[employeeId]/route";
import * as personContracts from "@/app/api/v1/people/[employeeId]/contracts/route";
import * as personDocuments from "@/app/api/v1/people/[employeeId]/documents/route";
import * as personDocumentsSummary from "@/app/api/v1/people/[employeeId]/documents-summary/route";
import * as personLeaveBalance from "@/app/api/v1/people/[employeeId]/leave-balance/route";
import * as personLeaveEntitlement from "@/app/api/v1/people/[employeeId]/leave-entitlements/[year]/route";
import * as personAccessLog from "@/app/api/v1/people/[employeeId]/sensitive-access-log/route";
import * as personTimesheet from "@/app/api/v1/people/[employeeId]/timesheets/[month]/route";
import * as personTimesheets from "@/app/api/v1/people/[employeeId]/timesheets/route";
import * as companyTimesheetsCsv from "@/app/api/v1/timesheets/[month]/csv/route";
import * as companyTimesheets from "@/app/api/v1/timesheets/[month]/route";
import * as personSensitive from "@/app/api/v1/people/[employeeId]/sensitive/route";
import * as people from "@/app/api/v1/people/route";
import * as positionById from "@/app/api/v1/positions/[positionId]/route";
import * as positions from "@/app/api/v1/positions/route";
import * as workforceReport from "@/app/api/v1/reports/workforce/route";
import * as units from "@/app/api/v1/units/route";

export type NextRouteHandler = (
  request: NextRequest,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>;

function adapt<P>(fn: (request: NextRequest, context: { params: Promise<P> }) => Promise<Response>): NextRouteHandler {
  return (request, context) => fn(request, context as unknown as { params: Promise<P> });
}

export const ROUTE_HANDLERS: Readonly<Record<string, NextRouteHandler>> = {
  "GET /api/v1/health": adapt(health.GET),
  "GET /api/v1/me": adapt(me.GET),
  "GET /api/v1/people": adapt(people.GET),
  "POST /api/v1/people": adapt(people.POST),
  "GET /api/v1/people/{employeeId}": adapt(person.GET),
  "PATCH /api/v1/people/{employeeId}": adapt(person.PATCH),
  "GET /api/v1/people/{employeeId}/sensitive": adapt(personSensitive.GET),
  "PUT /api/v1/people/{employeeId}/sensitive": adapt(personSensitive.PUT),
  "GET /api/v1/people/{employeeId}/sensitive-access-log": adapt(personAccessLog.GET),
  "POST /api/v1/people/{employeeId}/contracts": adapt(personContracts.POST),
  "PATCH /api/v1/contracts/{contractId}": adapt(contractById.PATCH),
  "DELETE /api/v1/contracts/{contractId}": adapt(contractById.DELETE),
  "GET /api/v1/positions": adapt(positions.GET),
  "POST /api/v1/positions": adapt(positions.POST),
  "PATCH /api/v1/positions/{positionId}": adapt(positionById.PATCH),
  "GET /api/v1/units": adapt(units.GET),
  "GET /api/v1/leave/requests": adapt(leaveRequests.GET),
  "POST /api/v1/leave/requests": adapt(leaveRequests.POST),
  "POST /api/v1/leave/requests/{requestId}/decision": adapt(leaveRequestDecision.POST),
  "POST /api/v1/leave/requests/{requestId}/cancel": adapt(leaveRequestCancel.POST),
  "GET /api/v1/leave/calendar": adapt(leaveCalendar.GET),
  "GET /api/v1/leave/days-off": adapt(leaveDaysOff.GET),
  "GET /api/v1/leave/working-days": adapt(leaveWorkingDays.GET),
  "GET /api/v1/people/{employeeId}/leave-balance": adapt(personLeaveBalance.GET),
  "PUT /api/v1/people/{employeeId}/leave-entitlements/{year}": adapt(personLeaveEntitlement.PUT),
  "GET /api/v1/people/{employeeId}/documents": adapt(personDocuments.GET),
  "POST /api/v1/people/{employeeId}/documents": adapt(personDocuments.POST),
  "GET /api/v1/people/{employeeId}/documents-summary": adapt(personDocumentsSummary.GET),
  "GET /api/v1/documents/storage-usage": adapt(documentStorageUsage.GET),
  "GET /api/v1/people/{employeeId}/timesheets": adapt(personTimesheets.GET),
  "GET /api/v1/people/{employeeId}/timesheets/{month}": adapt(personTimesheet.GET),
  "GET /api/v1/timesheets/{month}": adapt(companyTimesheets.GET),
  "GET /api/v1/timesheets/{month}/csv": adapt(companyTimesheetsCsv.GET),
  "GET /api/v1/labor-costs/settings": adapt(laborCostSettings.GET),
  "PUT /api/v1/labor-costs/settings": adapt(laborCostSettings.PUT),
  "PUT /api/v1/labor-costs/cost-units/{employeeId}": adapt(laborCostUnit.PUT),
  "GET /api/v1/labor-costs/{month}": adapt(laborCostMonth.GET),
  "GET /api/v1/labor-costs/{month}/people": adapt(laborCostPeople.GET),
  "POST /api/v1/labor-costs/{month}/publications": adapt(laborCostPublications.POST),
  "GET /api/v1/documents/{documentId}/content": adapt(documentContent.GET),
  "PATCH /api/v1/documents/{documentId}": adapt(documentById.PATCH),
  "DELETE /api/v1/documents/{documentId}": adapt(documentById.DELETE),
  "GET /api/v1/reports/workforce": adapt(workforceReport.GET),
};

function matchTemplate(template: string, pathname: string): Record<string, string> | null {
  const names: string[] = [];
  const pattern = template.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    names.push(name);
    return "([^/]+)";
  });
  const match = new RegExp(`^${pattern}$`).exec(pathname);
  if (!match) return null;
  return Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1]!)]));
}

/** Trasa API jak w Next.js: szuka handlera po metodzie i ścieżce i podaje mu parametry z adresu. */
export async function dispatchNextRoute(
  request: Request,
  handlers: Readonly<Record<string, NextRouteHandler>> = ROUTE_HANDLERS,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const key = `${method} ${url.pathname}`;
  let handler: NextRouteHandler | undefined;
  let params: Record<string, string> = {};
  // Ścieżki bez parametrów mają pierwszeństwo przed szablonami z {parametrem}
  const entries = Object.entries(handlers).sort(([a], [b]) => (a.includes("{") ? 1 : 0) - (b.includes("{") ? 1 : 0));
  for (const [routeKey, candidate] of entries) {
    const [routeMethod, template] = routeKey.split(" ") as [string, string];
    if (routeMethod !== method) continue;
    const matched = matchTemplate(template, url.pathname);
    if (matched) {
      handler = candidate;
      params = matched;
      break;
    }
  }
  if (!handler) {
    return new Response(
      JSON.stringify({
        data: null,
        meta: { requestId: "req_dispatch_404" },
        error: { code: "NOT_FOUND", message: `Nieznana trasa API: ${key}`, details: [] },
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  }

  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
  const nextRequest = new NextRequest(request.url, {
    method: request.method,
    headers: request.headers,
    ...(body !== undefined && body.length > 0 ? { body } : {}),
  });
  return handler(nextRequest, { params: Promise.resolve(params) });
}

export const CONTRACT_ROUTES: ProductContractBaseConfig["routes"] = [
  // Trasa BFF `/me` zwraca profil i capabilities nawet przed włączeniem HiraHR i nie wymaga osobnego uprawnienia
  { method: "GET", path: "/api/v1/me", skipPermissionCheck: true, skipProductAccessCheck: true },
  { method: "GET", path: "/api/v1/timesheets/2026-10" },
  { method: "GET", path: "/api/v1/timesheets/2026-10/csv" },
  { method: "GET", path: "/api/v1/labor-costs/2026-10" },
  { method: "GET", path: "/api/v1/labor-costs/2026-10/people" },
  { method: "GET", path: "/api/v1/labor-costs/settings" },
  { method: "GET", path: "/api/v1/reports/workforce?year=2026" },
];
