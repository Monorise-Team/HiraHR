/**
 * Typowany klient API HiraHR dla przeglądarki (sesja BFF w ciasteczku HttpOnly, ADR-0050)
 * oraz wywołań z tokenem Bearer (`getToken`).
 */
import {
  API_PREFIX,
  type ApiErrorBody,
  type ApiResponse,
  type CalendarAbsence,
  type CompanyDaysOff,
  type CompanyTimesheetMonth,
  type CreateContractInput,
  type CreateLeaveRequestInput,
  type CreatePositionInput,
  type CursorQuery,
  type DecideLeaveRequestInput,
  type DocumentCategory,
  type DocumentsSummary,
  type DocumentStorageUsage,
  type EmployeeCostUnit,
  type EmployeeDocument,
  type EmployeeTimesheet,
  type EmployeeTimesheetDetails,
  type EmploymentContract,
  type ErrorCode,
  type HiredEmployee,
  type HireEmployeeInput,
  type LaborCostMonth,
  type LaborCostPeople,
  type LaborCostPublication,
  type LaborCostSettings,
  type LeaveBalance,
  type LeaveRequest,
  type LeaveStatus,
  type Me,
  type PaginatedResult,
  type PeopleListQuery,
  type PersonCard,
  type PersonListItem,
  type Position,
  type SensitiveAccessLogEntry,
  type SensitiveData,
  type TimesheetExportQuery,
  type Unit,
  type UpdateContractInput,
  type UpdateDocumentInput,
  type UpdateLeaveEntitlementInput,
  type UpdatePositionInput,
  type UpdateProfileInput,
  type UpdateSensitiveInput,
  type WorkforceReport,
  type WorkingDays,
} from "@hirahr/contracts";

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: ApiErrorBody["details"];

  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = "ApiError";
    this.code = body.code;
    this.status = status;
    this.details = body.details;
  }
}

export interface ClientOptions {
  /** Adres serwera, np. `https://hira.monorise.studio`; pusty w przeglądarce (ten sam adres). */
  baseUrl?: string;
  /** Opcjonalny token Bearer; przeglądarka go nie używa (korzysta z ciasteczka sesji BFF). */
  getToken?: () => string | null | Promise<string | null>;
  fetch?: typeof fetch;
}

export type HiraHRClient = ReturnType<typeof createClient>;

export interface UploadDocumentClientFields {
  category: DocumentCategory;
  title?: string;
  documentDate?: string;
  visibleToEmployee?: boolean;
  notes?: string;
  fileName?: string;
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/** Zwraca względny lub pełny adres pobierania zawartości dokumentu. */
export function documentContentUrl(documentId: string, baseUrl = ""): string {
  return `${baseUrl}${API_PREFIX}/documents/${segment(documentId)}/content`;
}

/** Plik pobrany z API: treść i nazwa z nagłówka `Content-Disposition`. */
export interface DownloadedFile {
  readonly fileName: string;
  readonly blob: Blob;
}

function queryString(query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if ((typeof value === "string" && value !== "") || typeof value === "number") params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function createClient({ baseUrl = "", getToken, fetch: fetchImpl = fetch }: ClientOptions = {}) {
  async function open(method: string, path: string, body?: unknown, accept = "application/json"): Promise<Response> {
    const headers: Record<string, string> = { Accept: accept };
    const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
    if (body !== undefined && !isFormData) headers["Content-Type"] = "application/json";
    const token = getToken ? await getToken() : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      return await fetchImpl(`${baseUrl}${API_PREFIX}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : isFormData ? body : JSON.stringify(body),
        credentials: getToken ? "omit" : "same-origin",
      });
    } catch {
      throw new ApiError(0, { code: "INTERNAL_ERROR", message: "Brak połączenia z serwerem HiraHR", details: [] });
    }
  }

  async function send<T>(method: string, path: string, body?: unknown): Promise<ApiResponse<T>> {
    const response = await open(method, path, body);
    const payload = (await response.json().catch(() => null)) as ApiResponse<T> | null;
    if (response.status === 204) {
      return { data: null, meta: {}, error: null };
    }
    if (!response.ok || !payload || payload.error) {
      throw new ApiError(
        response.status,
        payload?.error ?? { code: "INTERNAL_ERROR", message: `Błąd serwera (${response.status})`, details: [] },
      );
    }
    return payload;
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await send<T>(method, path, body)).data as T;
  }

  async function requestPage<T>(path: string): Promise<PaginatedResult<T>> {
    const payload = await send<T[]>("GET", path);
    const nextCursor = typeof payload.meta.nextCursor === "string" ? payload.meta.nextCursor : null;
    return { items: payload.data ?? [], nextCursor };
  }

  /** Plik zamiast koperty JSON; odmowa przychodzi zwykłą kopertą błędu, więc interfejs pokaże jej powód. */
  async function download(path: string, accept: string, fallbackName: string): Promise<DownloadedFile> {
    const response = await open("GET", path, undefined, accept);
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as ApiResponse<null> | null;
      throw new ApiError(
        response.status,
        payload?.error ?? { code: "INTERNAL_ERROR", message: `Błąd serwera (${response.status})`, details: [] },
      );
    }
    const fileName = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1];
    return { fileName: fileName ?? fallbackName, blob: await response.blob() };
  }

  return {
    people: {
      list: (query: PeopleListQuery = {}) => requestPage<PersonListItem>(`/people${queryString(query)}`),
      hire: (input: HireEmployeeInput) => request<HiredEmployee>("POST", "/people", input),
      get: (employeeId: string) => request<PersonCard>("GET", `/people/${segment(employeeId)}`),
      update: (employeeId: string, input: UpdateProfileInput) =>
        request<PersonCard>("PATCH", `/people/${segment(employeeId)}`, input),
      sensitive: (employeeId: string) => request<SensitiveData>("GET", `/people/${segment(employeeId)}/sensitive`),
      updateSensitive: (employeeId: string, input: UpdateSensitiveInput) =>
        request<PersonCard>("PUT", `/people/${segment(employeeId)}/sensitive`, input),
      accessLog: (employeeId: string, query: CursorQuery = {}) =>
        requestPage<SensitiveAccessLogEntry>(
          `/people/${segment(employeeId)}/sensitive-access-log${queryString(query)}`,
        ),
      createContract: (employeeId: string, input: CreateContractInput) =>
        request<EmploymentContract>("POST", `/people/${segment(employeeId)}/contracts`, input),
    },
    timesheets: {
      /** Miesiące czasu pracy osoby z TimoTime, od najnowszego. */
      list: (employeeId: string, query: CursorQuery = {}) =>
        requestPage<EmployeeTimesheet>(`/people/${segment(employeeId)}/timesheets${queryString(query)}`),
      get: (employeeId: string, month: string) =>
        request<EmployeeTimesheetDetails>("GET", `/people/${segment(employeeId)}/timesheets/${segment(month)}`),
      /** Zestawienie miesiąca firmy dla płac (`hirahr.timesheets.export`). */
      company: (month: string) => request<CompanyTimesheetMonth>("GET", `/timesheets/${segment(month)}`),
      /** CSV dla płac; każde pobranie trafia do dziennika firmy. */
      downloadCsv: (month: string, rows: TimesheetExportQuery["rows"] = "SUMMARY") =>
        download(`/timesheets/${segment(month)}/csv?rows=${rows}`, "text/csv, application/json", `${month}.csv`),
    },
    laborCosts: {
      /** Sumy miesiąca od trzech osób, braki i ostatnie przekazanie (`hirahr.labor_costs.manage`). */
      month: (month: string) => request<LaborCostMonth>("GET", `/labor-costs/${segment(month)}`),
      /** Koszt pojedynczych osób; każde pobranie trafia do dziennika dostępu do danych wrażliwych. */
      people: (month: string) => request<LaborCostPeople>("GET", `/labor-costs/${segment(month)}/people`),
      /** Przekazuje do FynraFinance sumy z ekranu (`sums.fingerprint`). */
      publish: (month: string, fingerprint: string) =>
        request<LaborCostPublication>("POST", `/labor-costs/${segment(month)}/publications`, { fingerprint }),
      settings: () => request<LaborCostSettings>("GET", "/labor-costs/settings"),
      updateSettings: (input: LaborCostSettings) => request<LaborCostSettings>("PUT", "/labor-costs/settings", input),
      /** Jednostka, do której trafia koszt osoby z kilku jednostek; `null` wycofuje wybór. */
      setCostUnit: (employeeId: string, unitId: string | null) =>
        request<EmployeeCostUnit>("PUT", `/labor-costs/cost-units/${segment(employeeId)}`, { unitId }),
    },
    reports: {
      /** Raport kadrowy za rok (`hirahr.employees.read`). */
      workforce: (query: { year: number; unitId?: string }) =>
        request<WorkforceReport>("GET", `/reports/workforce${queryString(query)}`),
    },
    contracts: {
      update: (contractId: string, input: UpdateContractInput) =>
        request<EmploymentContract>("PATCH", `/contracts/${segment(contractId)}`, input),
      delete: async (contractId: string) => {
        await send<null>("DELETE", `/contracts/${segment(contractId)}`);
      },
    },
    positions: {
      list: (options: { includeArchived?: boolean; limit?: number; cursor?: string } = {}) =>
        requestPage<Position>(
          `/positions${queryString({
            includeArchived: options.includeArchived ? "true" : undefined,
            limit: options.limit,
            cursor: options.cursor,
          })}`,
        ),
      create: (input: CreatePositionInput) => request<Position>("POST", "/positions", input),
      update: (positionId: string, input: UpdatePositionInput) =>
        request<Position>("PATCH", `/positions/${segment(positionId)}`, input),
    },
    units: {
      list: (query: CursorQuery = {}) => requestPage<Unit>(`/units${queryString(query)}`),
    },
    leave: {
      /** Własne wnioski, wnioski osoby (`employeeId`) albo oczekujące do rozpatrzenia (`approvals: true`). */
      requests: (
        query: { employeeId?: string; approvals?: boolean; status?: LeaveStatus; limit?: number; cursor?: string } = {},
      ) =>
        requestPage<LeaveRequest>(
          `/leave/requests${queryString({ ...query, approvals: query.approvals ? "true" : undefined })}`,
        ),
      create: (input: CreateLeaveRequestInput) => request<LeaveRequest>("POST", "/leave/requests", input),
      decide: (requestId: string, input: DecideLeaveRequestInput) =>
        request<LeaveRequest>("POST", `/leave/requests/${segment(requestId)}/decision`, input),
      cancel: (requestId: string) => request<LeaveRequest>("POST", `/leave/requests/${segment(requestId)}/cancel`),
      calendar: (query: { from: string; to: string; unitId?: string; limit?: number; cursor?: string }) =>
        requestPage<CalendarAbsence>(`/leave/calendar${queryString(query)}`),
      /** Dni wolne firmy w roku z kalendarza MonoriseCore (święta ustawowe i dni wolne firmy z nazwami). */
      daysOff: (year: number) => request<CompanyDaysOff>("GET", `/leave/days-off${queryString({ year })}`),
      workingDays: (query: { from: string; to: string; employeeId?: string }) =>
        request<WorkingDays>("GET", `/leave/working-days${queryString(query)}`),
      balance: (employeeId: string, year?: number) =>
        request<LeaveBalance>("GET", `/people/${segment(employeeId)}/leave-balance${queryString({ year })}`),
      updateEntitlement: (employeeId: string, year: number, input: UpdateLeaveEntitlementInput) =>
        request<LeaveBalance>("PUT", `/people/${segment(employeeId)}/leave-entitlements/${year}`, input),
    },
    documents: {
      list: (employeeId: string, query: { category?: DocumentCategory; limit?: number; cursor?: string } = {}) =>
        requestPage<EmployeeDocument>(`/people/${segment(employeeId)}/documents${queryString(query)}`),
      summary: (employeeId: string) =>
        request<DocumentsSummary>("GET", `/people/${segment(employeeId)}/documents-summary`),
      upload: (employeeId: string, file: File | Blob, fields: UploadDocumentClientFields) => {
        const formData = new FormData();
        const fileName =
          fields.fileName || ("name" in file && typeof file.name === "string" && file.name ? file.name : "plik");
        formData.append("file", file, fileName);
        formData.append("category", fields.category);
        if (fields.title !== undefined && fields.title !== "") formData.append("title", fields.title);
        if (fields.documentDate !== undefined && fields.documentDate !== "") {
          formData.append("documentDate", fields.documentDate);
        }
        if (fields.visibleToEmployee !== undefined) {
          formData.append("visibleToEmployee", fields.visibleToEmployee ? "true" : "false");
        }
        if (fields.notes !== undefined && fields.notes !== "") formData.append("notes", fields.notes);
        return request<EmployeeDocument>("POST", `/people/${segment(employeeId)}/documents`, formData);
      },
      update: (documentId: string, input: UpdateDocumentInput) =>
        request<EmployeeDocument>("PATCH", `/documents/${segment(documentId)}`, input),
      delete: async (documentId: string) => {
        await send<null>("DELETE", `/documents/${segment(documentId)}`);
      },
      storageUsage: () => request<DocumentStorageUsage>("GET", "/documents/storage-usage"),
      /** Adres treści dla przeglądarki z sesją BFF (link „Otwórz”/„Pobierz”). */
      contentUrl: (documentId: string) => documentContentUrl(documentId, baseUrl),
      /** Pobranie treści z uwierzytelnieniem klienta (także z tokenem `Bearer`, którego link nie przeniesie). */
      download: async (documentId: string): Promise<Blob> => {
        const token = getToken ? await getToken() : null;
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}${API_PREFIX}/documents/${segment(documentId)}/content`, {
            method: "GET",
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            credentials: getToken ? "omit" : "same-origin",
          });
        } catch {
          throw new ApiError(0, { code: "INTERNAL_ERROR", message: "Brak połączenia z serwerem HiraHR", details: [] });
        }
        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as ApiResponse<unknown> | null;
          throw new ApiError(
            response.status,
            payload?.error ?? { code: "INTERNAL_ERROR", message: `Błąd serwera (${response.status})`, details: [] },
          );
        }
        return response.blob();
      },
    },
    session: {
      me: () => request<Me>("GET", "/me"),
      /**
       * Wylogowanie w przeglądarce (BFF): serwer kończy sesję i unieważnia token w Core. Odpowiedź to
       * przekierowanie, którego nie śledzimy; potem wystarczy ponownie zapytać o `me`.
       */
      signOut: async () => {
        await fetchImpl(`${baseUrl}/api/auth/sign-out`, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
        });
      },
    },
  };
}

export * from "@hirahr/contracts";
