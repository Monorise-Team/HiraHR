/**
 * Katalog ścieżek API HiraHR (`/api/v1/*`): jedno źródło prawdy dla generatora OpenAPI 3.1
 * (`openapi.ts`) i testów zgodności z kontraktem produktu (ADR-0044, ADR-0046).
 *
 * Moduł celowo nie importuje `server-only` i używa wyłącznie składni usuwalnej typów TypeScript,
 * dzięki czemu Node 24 uruchamia generator OpenAPI bez dodatkowego kompilatora.
 */
import {
  API_PREFIX,
  CalendarAbsence,
  CompanyDaysOff,
  CompanyTimesheetMonth,
  CreateContractInput,
  CreateLeaveRequestInput,
  CreatePositionInput,
  DecideLeaveRequestInput,
  DOCUMENT_CONTENT_TYPES,
  DocumentCategory,
  DocumentsSummary,
  DocumentStorageUsage,
  EmployeeCostUnit,
  EmployeeDocument,
  EmployeeTimesheet,
  EmployeeTimesheetDetails,
  EmploymentContract,
  Health,
  LaborCostMonth,
  LaborCostPeople,
  LaborCostPublication,
  LaborCostSettings,
  LeaveBalance,
  LeaveRequest,
  LeaveStatus,
  Me,
  PersonCard,
  HireEmployeeInput,
  HiredEmployee,
  PersonListItem,
  Position,
  PublishLaborCostsInput,
  SensitiveAccessLogEntry,
  SensitiveData,
  TimesheetMonthKey,
  Unit,
  UpdateContractInput,
  UpdateCostUnitInput,
  UpdateDocumentInput,
  UpdateLaborCostSettingsInput,
  UpdateLeaveEntitlementInput,
  UpdatePositionInput,
  UpdateProfileInput,
  UpdateSensitiveInput,
  WorkforceReport,
  WorkingDays,
  type ErrorCode,
} from "@hirahr/contracts";
import { z } from "zod";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RouteTag =
  | "System"
  | "Session"
  | "People"
  | "Contracts"
  | "Positions"
  | "Units"
  | "Leave"
  | "Documents"
  | "Timesheets"
  | "LaborCosts"
  | "Reports";

/**
 * Wymagane uwierzytelnienie trasy:
 * - `false`: publiczna (bez tokenu i bez sesji),
 * - `"session"`: wyłącznie sesja BFF przeglądarki w ciasteczku `HttpOnly`,
 * - `"user"`: token użytkownika `Bearer` albo sesja BFF przeglądarki.
 */
export type RouteAuth = false | "session" | "user";

export interface TagDefinition {
  name: RouteTag;
  description: string;
}

export const TAGS: readonly TagDefinition[] = [
  { name: "System", description: "Stan usługi HiraHR." },
  { name: "Session", description: "Dane zalogowanej osoby, firmy i możliwości widoczne w przeglądarce (BFF)." },
  {
    name: "People",
    description:
      "Kartoteka pracowników (etap 1, ADR-0104): lista ludzi w zasięgu uprawnień, karta osoby, dane wrażliwe z dziennikiem dostępu.",
  },
  { name: "Contracts", description: "Umowy pracowników z historią; wynagrodzenie jest daną wrażliwą." },
  { name: "Positions", description: "Katalog stanowisk firmy." },
  { name: "Units", description: "Jednostki struktury firmy z MonoriseCore (nazwy do filtrów)." },
  {
    name: "Leave",
    description:
      "Urlopy i nieobecności (etap 2, ADR-0104): roczne salda, wnioski z akceptacją kierownika, wpisy kadr " +
      "i kalendarz zespołu. Dni liczone w dniach pracy według wymiaru pracy z MonoriseCore i polskich świąt.",
  },
  {
    name: "Documents",
    description:
      "Akta osobowe w częściach A–E i dokumenty dodatkowe (etap 3, ADR-0104): szyfrowane pliki w magazynie " +
      "zgodnym z S3, dziennik dostępu, terminy przechowywania (art. 94 pkt 9b KP) i limit miejsca firmy.",
  },
  {
    name: "Timesheets",
    description:
      "Ewidencja czasu pracy (K-11, ADR-0122): miesiące zatwierdzone w TimoTime, z rodzajem nieobecności z wniosków " +
      "HiraHR, oraz zestawienie miesiąca firmy dla płac.",
  },
  {
    name: "LaborCosts",
    description:
      "Koszty pracy (K-19, ADR-0128): szacunkowy koszt miesiąca w sumach od trzech osób na jednostki i projekty, " +
      "przekazywany do FynraFinance. Wszystkie trasy wymagają `hirahr.labor_costs.manage` w zakresie całej firmy.",
  },
  {
    name: "Reports",
    description:
      "Raporty kadrowe: stan zatrudnienia, przyjęcia, odejścia, rotacja i nieobecności w skali roku. " +
      "Wyłącznie liczby zbiorcze, bez imion i identyfikatorów pracowników.",
  },
];

export type SuccessStatus = 200 | 201 | 204;
export type ErrorStatus = 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503;
export type RouteErrors = Partial<Record<ErrorStatus, readonly ErrorCode[]>>;

export interface ParameterDefinition {
  name: string;
  in: "path" | "query";
  required: boolean;
  description: string;
  schema: z.ZodType;
}

export interface RouteDefinition {
  method: HttpMethod;
  /** Ścieżka w formacie OpenAPI (np. `/api/v1/me`). */
  path: string;
  operationId: string;
  tag: RouteTag;
  summary: string;
  description?: string;
  auth: RouteAuth;
  /** Kod odpowiedzi sukcesu. */
  successStatus: SuccessStatus;
  /** Czy odpowiedź sukcesu jest owinięta w kopertę `{ data, meta, error }` (nie dotyczy 204 i odpowiedzi binarnych). */
  envelope: boolean;
  /** Lista ze stronicowaniem kursorowym (`meta.nextCursor`). */
  paginated?: boolean;
  /** Parametry ścieżki (`path`) i zapytania (`query`). */
  parameters?: readonly ParameterDefinition[];
  /** Nazwa i schemat treści żądania (dla POST/PUT/PATCH). */
  requestBodySchemaName?: string;
  requestBodySchema?: z.ZodType;
  /** Typ treści żądania (domyślnie `application/json`; np. `multipart/form-data` dla plików). */
  requestBodyContentType?: "application/json" | "multipart/form-data";
  /** Surowy schemat treści żądania (np. dla `multipart/form-data`, gdy brak schematu Zod). */
  requestBodyRawSchema?: Record<string, unknown>;
  requestBodyRequired?: boolean;
  requestBodyDescription?: string;
  /** Nazwa schematu danych w `components/schemas` (brak przy 204 i odpowiedziach binarnych). */
  dataSchemaName?: string;
  dataSchema?: z.ZodType;
  /** Nazwa schematu odpowiedzi w `components/schemas` dla odpowiedzi z kopertą (np. `MeResponse`). */
  responseSchemaName?: string;
  /** Czy odpowiedź sukcesu jest strumieniem binarnym (poza kopertą JSON). */
  binaryResponse?: {
    readonly contentTypes: readonly string[];
    readonly notModifiedDescription?: string;
  };
  responseDescription: string;
  errors: RouteErrors;
}

const UUID = z.string().uuid();
const LIMIT = z.number().int().min(1).max(100);
const CURSOR = z.string().min(1).max(256);
const EMPLOYEE_ID: ParameterDefinition = {
  name: "employeeId",
  in: "path",
  required: true,
  description: "Identyfikator pracownika w MonoriseCore.",
  schema: UUID,
};
const CONTRACT_ID: ParameterDefinition = {
  name: "contractId",
  in: "path",
  required: true,
  description: "Identyfikator umowy.",
  schema: UUID,
};
const REQUEST_ID: ParameterDefinition = {
  name: "requestId",
  in: "path",
  required: true,
  description: "Identyfikator wniosku urlopowego.",
  schema: UUID,
};
const DOCUMENT_ID: ParameterDefinition = {
  name: "documentId",
  in: "path",
  required: true,
  description: "Identyfikator dokumentu w aktach osobowych.",
  schema: UUID,
};
const MONTH: ParameterDefinition = {
  name: "month",
  in: "path",
  required: true,
  description: "Miesiąc `RRRR-MM`, np. `2026-11`.",
  schema: TimesheetMonthKey,
};
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const PAGE_PARAMETERS: readonly ParameterDefinition[] = [
  {
    name: "limit",
    in: "query",
    required: false,
    description: "Liczba pozycji na stronie (1–100, domyślnie 50).",
    schema: LIMIT,
  },
  {
    name: "cursor",
    in: "query",
    required: false,
    description: "Kursor następnej strony z `meta.nextCursor`.",
    schema: CURSOR,
  },
];
const AUTH_401 = ["UNAUTHENTICATED"] as const;
const ACCESS_403 = ["PRODUCT_ACCESS_REQUIRED", "PERMISSION_DENIED"] as const;
const NOT_FOUND = ["NOT_FOUND"] as const;
const VALIDATION = ["VALIDATION_FAILED"] as const;
const CONFLICT = ["CONFLICT"] as const;
const QUOTA = ["STORAGE_QUOTA_EXCEEDED"] as const;
const PAYLOAD_TOO_LARGE = ["PAYLOAD_TOO_LARGE"] as const;
const INTERNAL = ["INTERNAL_ERROR"] as const;

export const ROUTES = {
  getHealth: {
    method: "GET",
    path: `${API_PREFIX}/health`,
    operationId: "getHealth",
    tag: "System",
    summary: "Stan usługi HiraHR",
    description: "Publiczna kontrola zdrowia serwera API bez sprawdzania bazy danych i MonoriseCore.",
    auth: false,
    successStatus: 200,
    envelope: true,
    dataSchemaName: "Health",
    dataSchema: Health,
    responseSchemaName: "HealthResponse",
    responseDescription: "Usługa działa.",
    errors: {
      500: ["INTERNAL_ERROR"],
    },
  },
  getMe: {
    method: "GET",
    path: `${API_PREFIX}/me`,
    operationId: "getMe",
    tag: "Session",
    summary: "Zalogowana osoba, firma i możliwości w HiraHR",
    description:
      "Zwraca profil osoby i firmy oraz pole `apps` (`products`, `portal` dla przełącznika aplikacji, ADR-0118) " +
      "pobrane z MonoriseCore (`GET /core/v1/me`), a także pole `capabilities` wyliczone z migawki uprawnień " +
      "produktu `hirahr`. Dostępne wyłącznie przez sesję BFF przeglądarki (ciasteczko); wywołania z tokenem " +
      "Bearer otrzymują `403 PERMISSION_DENIED`, bo profil osoby i firmy pobierają bezpośrednio z Core API. " +
      "W trybie wsparcia (ADR-0119) pole `support` ma termin końca dostępu, a `account.email` jest puste.",
    auth: "session",
    successStatus: 200,
    envelope: true,
    dataSchemaName: "Me",
    dataSchema: Me,
    responseSchemaName: "MeResponse",
    responseDescription: "Profil zalogowanej osoby, firma i możliwości w interfejsie.",
    errors: {
      401: ["UNAUTHENTICATED"],
      403: ["PERMISSION_DENIED"],
      500: ["INTERNAL_ERROR"],
      503: ["INTERNAL_ERROR"],
    },
  },

  listPeople: {
    method: "GET",
    path: `${API_PREFIX}/people`,
    operationId: "listPeople",
    tag: "People",
    summary: "Ludzie w zasięgu uprawnień",
    description:
      "Wymaga `hirahr.employees.read`: zakres całej firmy daje wszystkich, zakres jednostek tylko ich członków " +
      "(członkostwa z katalogu MonoriseCore). Zawiera obecną umowę i stanowisko. Przy awarii Core `503`.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      {
        name: "search",
        in: "query",
        required: false,
        description: "Szukaj po imieniu i nazwisku (bez polskich znaków też).",
        schema: z.string().max(120),
      },
      { name: "unitId", in: "query", required: false, description: "Tylko członkowie tej jednostki.", schema: UUID },
      {
        name: "removed",
        in: "query",
        required: false,
        description: "`true`: tylko osoby, których dane usunięto, a akta zostają do odczytu (ADR-0120).",
        schema: z.enum(["true", "false"]),
      },
      {
        name: "limit",
        in: "query",
        required: false,
        description: "Liczba osób na stronie (1–100, domyślnie 50).",
        schema: LIMIT,
      },
      {
        name: "cursor",
        in: "query",
        required: false,
        description: "Kursor następnej strony z `meta.nextCursor`.",
        schema: CURSOR,
      },
    ],
    dataSchemaName: "PersonList",
    dataSchema: z.array(PersonListItem),
    responseSchemaName: "PersonListResponse",
    responseDescription: "Strona listy ludzi.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  hireEmployee: {
    method: "POST",
    path: `${API_PREFIX}/people`,
    operationId: "hireEmployee",
    tag: "People",
    summary: "Zatrudnienie nowej osoby",
    description:
      "Wymaga `hirahr.employees.update` w zakresie całej firmy. Zakłada pracownika w MonoriseCore (bez konta, " +
      "ADR-0106); służbowy e-mail musi być w zweryfikowanej domenie firmy (`422`) i nie może go mieć inna osoba " +
      "w firmie (`409`). Zaproszenie wysyła Portal. Przy awarii Core `503`.",
    auth: "user",
    successStatus: 201,
    envelope: true,
    requestBodySchemaName: "HireEmployeeInput",
    requestBodySchema: HireEmployeeInput,
    dataSchemaName: "HiredEmployee",
    dataSchema: HiredEmployee,
    responseSchemaName: "HiredEmployeeResponse",
    responseDescription: "Osoba założona w MonoriseCore.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 409: CONFLICT, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getPerson: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}`,
    operationId: "getPerson",
    tag: "People",
    summary: "Karta osoby",
    description:
      "Dane z Core, kartoteka, umowy (bez wynagrodzeń) i informacja, które dane wrażliwe są wpisane. Sama osoba " +
      "widzi zawsze swoją kartę; inni potrzebują `hirahr.employees.read` obejmującego osobę, w przeciwnym razie `404`. " +
      "Pole `removal` ma osoba, której dane usunięto w Core: jej akta można tylko przeglądać do `retainedUntil`. " +
      "W trybie wsparcia (ADR-0119) `privateDataHidden` to `true`, a prywatne dane i notatki umów są puste.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    dataSchemaName: "PersonCard",
    dataSchema: PersonCard,
    responseSchemaName: "PersonCardResponse",
    responseDescription: "Karta osoby.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updatePerson: {
    method: "PATCH",
    path: `${API_PREFIX}/people/{employeeId}`,
    operationId: "updatePerson",
    tag: "People",
    summary: "Zmiana kartoteki (bez danych wrażliwych)",
    description:
      "Sama osoba może zmienić swoją kartotekę (samoobsługa); inni potrzebują `hirahr.employees.update` obejmującego osobę. " +
      "Pominięte pole zostaje bez zmian, `null` czyści wartość.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    requestBodySchemaName: "UpdateProfileInput",
    requestBodySchema: UpdateProfileInput,
    dataSchemaName: "PersonCard",
    dataSchema: PersonCard,
    responseSchemaName: "PersonCardResponse",
    responseDescription: "Karta osoby po zmianie.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getSensitiveData: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/sensitive`,
    operationId: "getSensitiveData",
    tag: "People",
    summary: "Dane wrażliwe osoby (odczyt zapisany w dzienniku)",
    description:
      "PESEL, rachunek, numer dokumentu i wynagrodzenia z umów. Sama osoba albo `hirahr.sensitive.read` " +
      "w zakresie całej firmy (zakres jednostek nie wystarcza). Każdy odczyt trafia do dziennika.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    dataSchemaName: "SensitiveData",
    dataSchema: SensitiveData,
    responseSchemaName: "SensitiveDataResponse",
    responseDescription: "Odszyfrowane dane wrażliwe.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updateSensitiveData: {
    method: "PUT",
    path: `${API_PREFIX}/people/{employeeId}/sensitive`,
    operationId: "updateSensitiveData",
    tag: "People",
    summary: "Zmiana danych wrażliwych (zapisana w dzienniku)",
    description:
      "PESEL (z sumą kontrolną), rachunek IBAN i numer dokumentu. Tylko `hirahr.sensitive.update` w zakresie " +
      "całej firmy. Wartości są szyfrowane AES-256-GCM; zmiana trafia do dziennika bez samych wartości.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    requestBodySchemaName: "UpdateSensitiveInput",
    requestBodySchema: UpdateSensitiveInput,
    dataSchemaName: "PersonCard",
    dataSchema: PersonCard,
    responseSchemaName: "PersonCardResponse",
    responseDescription: "Karta osoby po zmianie.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  listSensitiveAccessLog: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/sensitive-access-log`,
    operationId: "listSensitiveAccessLog",
    tag: "People",
    summary: "Dziennik dostępu do danych wrażliwych osoby",
    description:
      "Kto i kiedy odczytał albo zmienił dane wrażliwe. Sama osoba albo `hirahr.sensitive.read` w zakresie firmy.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      EMPLOYEE_ID,
      {
        name: "limit",
        in: "query",
        required: false,
        description: "Liczba wpisów na stronie (1–100, domyślnie 50).",
        schema: LIMIT,
      },
      {
        name: "cursor",
        in: "query",
        required: false,
        description: "Kursor następnej strony z `meta.nextCursor`.",
        schema: CURSOR,
      },
    ],
    dataSchemaName: "SensitiveAccessLogList",
    dataSchema: z.array(SensitiveAccessLogEntry),
    responseSchemaName: "SensitiveAccessLogListResponse",
    responseDescription: "Strona dziennika, od najnowszych.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  createContract: {
    method: "POST",
    path: `${API_PREFIX}/people/{employeeId}/contracts`,
    operationId: "createContract",
    tag: "Contracts",
    summary: "Nowa umowa osoby",
    description:
      "Wymaga `hirahr.employees.update` obejmującego osobę; wynagrodzenie dodatkowo `hirahr.sensitive.update` w zakresie firmy.",
    auth: "user",
    successStatus: 201,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    requestBodySchemaName: "CreateContractInput",
    requestBodySchema: CreateContractInput,
    dataSchemaName: "EmploymentContract",
    dataSchema: EmploymentContract,
    responseSchemaName: "EmploymentContractResponse",
    responseDescription: "Utworzona umowa (bez wynagrodzenia).",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updateContract: {
    method: "PATCH",
    path: `${API_PREFIX}/contracts/{contractId}`,
    operationId: "updateContract",
    tag: "Contracts",
    summary: "Zmiana umowy",
    description: "Reguły (data końca, wymiar etatu) sprawdzane na umowie po zmianie. Wynagrodzenie jak przy tworzeniu.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [CONTRACT_ID],
    requestBodySchemaName: "UpdateContractInput",
    requestBodySchema: UpdateContractInput,
    dataSchemaName: "EmploymentContract",
    dataSchema: EmploymentContract,
    responseSchemaName: "EmploymentContractResponse",
    responseDescription: "Umowa po zmianie.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  deleteContract: {
    method: "DELETE",
    path: `${API_PREFIX}/contracts/{contractId}`,
    operationId: "deleteContract",
    tag: "Contracts",
    summary: "Usunięcie umowy wpisanej przez pomyłkę",
    auth: "user",
    successStatus: 204,
    envelope: false,
    parameters: [CONTRACT_ID],
    responseDescription: "Umowa usunięta.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  listPositions: {
    method: "GET",
    path: `${API_PREFIX}/positions`,
    operationId: "listPositions",
    tag: "Positions",
    summary: "Katalog stanowisk firmy",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      {
        name: "includeArchived",
        in: "query",
        required: false,
        description: "Także zarchiwizowane (`true`).",
        schema: z.enum(["true", "false"]),
      },
      {
        name: "limit",
        in: "query",
        required: false,
        description: "Liczba na stronie (1–100, domyślnie 50).",
        schema: LIMIT,
      },
      {
        name: "cursor",
        in: "query",
        required: false,
        description: "Kursor następnej strony z `meta.nextCursor`.",
        schema: CURSOR,
      },
    ],
    dataSchemaName: "PositionList",
    dataSchema: z.array(Position),
    responseSchemaName: "PositionListResponse",
    responseDescription: "Stanowiska według nazwy.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  createPosition: {
    method: "POST",
    path: `${API_PREFIX}/positions`,
    operationId: "createPosition",
    tag: "Positions",
    summary: "Nowe stanowisko",
    description: "Wymaga `hirahr.settings.manage`. Nazwa aktywnego stanowiska jest unikalna w firmie (`409`).",
    auth: "user",
    successStatus: 201,
    envelope: true,
    requestBodySchemaName: "CreatePositionInput",
    requestBodySchema: CreatePositionInput,
    dataSchemaName: "Position",
    dataSchema: Position,
    responseSchemaName: "PositionResponse",
    responseDescription: "Utworzone stanowisko.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 409: CONFLICT, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updatePosition: {
    method: "PATCH",
    path: `${API_PREFIX}/positions/{positionId}`,
    operationId: "updatePosition",
    tag: "Positions",
    summary: "Zmiana albo archiwizacja stanowiska",
    description:
      "Wymaga `hirahr.settings.manage`. Nowa nazwa trafia do MonoriseCore jako stanowisko osób z bieżącą umową " +
      "na tym stanowisku (ADR-0106); gdy Core nie odpowiada, zmiana i tak się zapisuje, a wysyłka czeka na ponowienie.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [
      { name: "positionId", in: "path", required: true, description: "Identyfikator stanowiska.", schema: UUID },
    ],
    requestBodySchemaName: "UpdatePositionInput",
    requestBodySchema: UpdatePositionInput,
    dataSchemaName: "Position",
    dataSchema: Position,
    responseSchemaName: "PositionResponse",
    responseDescription: "Stanowisko po zmianie.",
    errors: {
      401: AUTH_401,
      403: ACCESS_403,
      404: NOT_FOUND,
      409: CONFLICT,
      422: VALIDATION,
      500: INTERNAL,
      503: INTERNAL,
    },
  },
  listUnits: {
    method: "GET",
    path: `${API_PREFIX}/units`,
    operationId: "listUnits",
    tag: "Units",
    summary: "Aktywne jednostki firmy",
    description: "Nazwy jednostek z MonoriseCore w imieniu zalogowanej osoby; tylko sesja przeglądarki.",
    auth: "session",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      {
        name: "limit",
        in: "query",
        required: false,
        description: "Liczba na stronie (1–100, domyślnie 50).",
        schema: LIMIT,
      },
      {
        name: "cursor",
        in: "query",
        required: false,
        description: "Kursor następnej strony z `meta.nextCursor`.",
        schema: CURSOR,
      },
    ],
    dataSchemaName: "UnitList",
    dataSchema: z.array(Unit),
    responseSchemaName: "UnitListResponse",
    responseDescription: "Jednostki według nazwy.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 500: INTERNAL, 503: INTERNAL },
  },
  listLeaveRequests: {
    method: "GET",
    path: `${API_PREFIX}/leave/requests`,
    operationId: "listLeaveRequests",
    tag: "Leave",
    summary: "Wnioski urlopowe",
    description:
      "Bez parametrów własne wnioski (samoobsługa, bez ról). `employeeId`: wnioski osoby dla rozpatrujących " +
      "(`hirahr.leave.approve`) i kadr (`hirahr.leave.manage`) obejmujących osobę. `approvals=true`: oczekujące " +
      "wnioski, które zalogowana osoba może rozpatrzyć (bez własnych). Zwolnienie lekarskie widzą tylko sama osoba " +
      "i kadry w zakresie firmy.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      { name: "employeeId", in: "query", required: false, description: "Wnioski tej osoby.", schema: UUID },
      {
        name: "approvals",
        in: "query",
        required: false,
        description: "`true`: oczekujące wnioski do rozpatrzenia.",
        schema: z.enum(["true", "false"]),
      },
      { name: "status", in: "query", required: false, description: "Tylko wnioski w tym stanie.", schema: LeaveStatus },
      ...PAGE_PARAMETERS,
    ],
    dataSchemaName: "LeaveRequestList",
    dataSchema: z.array(LeaveRequest),
    responseSchemaName: "LeaveRequestListResponse",
    responseDescription: "Strona wniosków: osoby od najnowszych, do rozpatrzenia od najbliższych.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  createLeaveRequest: {
    method: "POST",
    path: `${API_PREFIX}/leave/requests`,
    operationId: "createLeaveRequest",
    tag: "Leave",
    summary: "Nowy wniosek albo wpis nieobecności",
    description:
      "Za siebie: `hirahr.leave.request`, wniosek czeka na akceptację. Za inną osobę: `hirahr.leave.manage` " +
      "obejmujące osobę, wpis od razu zaakceptowany. Zwolnienie lekarskie wpisują tylko kadry w zakresie firmy. " +
      "Urlop wypoczynkowy i na żądanie wymagają salda na dany rok; na żądanie najwyżej 4 dni w roku. " +
      "Nakładanie się z inną aktywną nieobecnością albo brak dni w saldzie daje `409`.",
    auth: "user",
    successStatus: 201,
    envelope: true,
    requestBodySchemaName: "CreateLeaveRequestInput",
    requestBodySchema: CreateLeaveRequestInput,
    dataSchemaName: "LeaveRequest",
    dataSchema: LeaveRequest,
    responseSchemaName: "LeaveRequestResponse",
    responseDescription: "Utworzony wniosek z liczbą dni pracy.",
    errors: {
      401: AUTH_401,
      403: ACCESS_403,
      404: NOT_FOUND,
      409: CONFLICT,
      422: VALIDATION,
      500: INTERNAL,
      503: INTERNAL,
    },
  },
  decideLeaveRequest: {
    method: "POST",
    path: `${API_PREFIX}/leave/requests/{requestId}/decision`,
    operationId: "decideLeaveRequest",
    tag: "Leave",
    summary: "Akceptacja albo odrzucenie wniosku",
    description:
      "`hirahr.leave.approve` albo `hirahr.leave.manage` obejmujące osobę; nigdy własnego wniosku. " +
      "Tylko oczekujący wniosek (inaczej `409`).",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [REQUEST_ID],
    requestBodySchemaName: "DecideLeaveRequestInput",
    requestBodySchema: DecideLeaveRequestInput,
    dataSchemaName: "LeaveRequest",
    dataSchema: LeaveRequest,
    responseSchemaName: "LeaveRequestResponse",
    responseDescription: "Wniosek po decyzji.",
    errors: {
      401: AUTH_401,
      403: ACCESS_403,
      404: NOT_FOUND,
      409: CONFLICT,
      422: VALIDATION,
      500: INTERNAL,
      503: INTERNAL,
    },
  },
  cancelLeaveRequest: {
    method: "POST",
    path: `${API_PREFIX}/leave/requests/{requestId}/cancel`,
    operationId: "cancelLeaveRequest",
    tag: "Leave",
    summary: "Wycofanie wniosku albo wpisu",
    description:
      "Oczekujący wniosek wycofuje sama osoba albo kadry; zaakceptowany sama osoba przed jego początkiem, " +
      "a kadry zawsze. Wpis zostaje w historii jako wycofany.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [REQUEST_ID],
    dataSchemaName: "LeaveRequest",
    dataSchema: LeaveRequest,
    responseSchemaName: "LeaveRequestResponse",
    responseDescription: "Wniosek po wycofaniu.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 409: CONFLICT, 500: INTERNAL, 503: INTERNAL },
  },
  getLeaveCalendar: {
    method: "GET",
    path: `${API_PREFIX}/leave/calendar`,
    operationId: "getLeaveCalendar",
    tag: "Leave",
    summary: "Kalendarz nieobecności zespołu",
    description:
      "Nieobecności w okresie do 62 dni. Rodzaj i oczekujące wnioski widzą sama osoba, rozpatrujący i kadry; " +
      "osoby z tych samych jednostek i z `hirahr.employees.read` widzą tylko zaakceptowane nieobecności bez rodzaju.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      { name: "from", in: "query", required: true, description: "Pierwszy dzień (RRRR-MM-DD).", schema: ISO_DATE },
      { name: "to", in: "query", required: true, description: "Ostatni dzień (RRRR-MM-DD).", schema: ISO_DATE },
      { name: "unitId", in: "query", required: false, description: "Tylko członkowie tej jednostki.", schema: UUID },
      ...PAGE_PARAMETERS,
    ],
    dataSchemaName: "CalendarAbsenceList",
    dataSchema: z.array(CalendarAbsence),
    responseSchemaName: "CalendarAbsenceListResponse",
    responseDescription: "Strona nieobecności według daty początku.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getWorkingDays: {
    method: "GET",
    path: `${API_PREFIX}/leave/working-days`,
    operationId: "getWorkingDays",
    tag: "Leave",
    summary: "Liczba dni pracy w okresie",
    description:
      "Podgląd przed złożeniem wniosku: dni z wymiarem pracy w MonoriseCore (domyślnie poniedziałek–piątek) " +
      "bez polskich dni ustawowo wolnych. Za inną osobę tylko kadry.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [
      { name: "from", in: "query", required: true, description: "Pierwszy dzień (RRRR-MM-DD).", schema: ISO_DATE },
      { name: "to", in: "query", required: true, description: "Ostatni dzień (RRRR-MM-DD).", schema: ISO_DATE },
      { name: "employeeId", in: "query", required: false, description: "Domyślnie zalogowana osoba.", schema: UUID },
    ],
    dataSchemaName: "WorkingDays",
    dataSchema: WorkingDays,
    responseSchemaName: "WorkingDaysResponse",
    responseDescription: "Liczba dni pracy i święta w okresie.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getCompanyDaysOff: {
    method: "GET",
    path: `${API_PREFIX}/leave/days-off`,
    operationId: "getCompanyDaysOff",
    tag: "Leave",
    summary: "Dni wolne firmy w roku",
    description:
      "Kalendarz dni wolnych firmy z MonoriseCore (ADR-0107): polskie święta ustawowe (`STATUTORY`) i dni wolne " +
      "wyznaczone przez firmę (`COMPANY_DAY_OFF`) z nazwami, np. do kalendarza zespołu. Gdy Core nie odpowiada, `503`.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [
      {
        name: "year",
        in: "query",
        required: true,
        description: "Rok kalendarzowy.",
        schema: z.number().int().min(2000).max(2100),
      },
    ],
    dataSchemaName: "CompanyDaysOff",
    dataSchema: CompanyDaysOff,
    responseSchemaName: "CompanyDaysOffResponse",
    responseDescription: "Dni wolne firmy posortowane według daty.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getLeaveBalance: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/leave-balance`,
    operationId: "getLeaveBalance",
    tag: "Leave",
    summary: "Saldo urlopu osoby w roku",
    description:
      "Wymiar, urlop zaległy, wykorzystane i zaplanowane dni oraz urlop na żądanie. Sama osoba, rozpatrujący " +
      "i kadry obejmujący osobę.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [
      EMPLOYEE_ID,
      {
        name: "year",
        in: "query",
        required: false,
        description: "Rok (domyślnie bieżący w Polsce).",
        schema: z.number().int().min(2000).max(2100),
      },
    ],
    dataSchemaName: "LeaveBalance",
    dataSchema: LeaveBalance,
    responseSchemaName: "LeaveBalanceResponse",
    responseDescription: "Saldo urlopu.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updateLeaveEntitlement: {
    method: "PUT",
    path: `${API_PREFIX}/people/{employeeId}/leave-entitlements/{year}`,
    operationId: "updateLeaveEntitlement",
    tag: "Leave",
    summary: "Ustalenie salda urlopu na rok",
    description:
      "Kadry (`hirahr.leave.manage` obejmujące osobę): podstawa 20 albo 26 dni, wymiar po uwzględnieniu etatu " +
      "i urlop zaległy z poprzedniego roku.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [
      EMPLOYEE_ID,
      {
        name: "year",
        in: "path",
        required: true,
        description: "Rok salda (2000–2100).",
        schema: z.number().int().min(2000).max(2100),
      },
    ],
    requestBodySchemaName: "UpdateLeaveEntitlementInput",
    requestBodySchema: UpdateLeaveEntitlementInput,
    dataSchemaName: "LeaveBalance",
    dataSchema: LeaveBalance,
    responseSchemaName: "LeaveBalanceResponse",
    responseDescription: "Saldo po zmianie.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },

  // ── Ewidencja czasu pracy (K-11) ──────────────────────────────────────────

  listEmployeeTimesheets: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/timesheets`,
    operationId: "listEmployeeTimesheets",
    tag: "Timesheets",
    summary: "Miesiące czasu pracy osoby",
    description:
      "Miesiące zatwierdzone w TimoTime, od najnowszego, z sumami. Miesiąc otwarty ponownie ma stan `REOPENED`, " +
      "a jego liczby są z poprzedniego zatwierdzenia i już nie obowiązują. Sama osoba i `hirahr.employees.read` " +
      "obejmujące osobę.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [EMPLOYEE_ID, ...PAGE_PARAMETERS],
    dataSchemaName: "EmployeeTimesheetList",
    dataSchema: z.array(EmployeeTimesheet),
    responseSchemaName: "EmployeeTimesheetListResponse",
    responseDescription: "Strona miesięcy czasu pracy osoby.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getEmployeeTimesheet: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/timesheets/{month}`,
    operationId: "getEmployeeTimesheet",
    tag: "Timesheets",
    summary: "Miesiąc czasu pracy osoby dzień po dniu",
    description:
      "Rodzaj nieobecności (`absenceType`) pochodzi z zaakceptowanych wniosków HiraHR i widzą go tylko osoby, które " +
      "widzą te wnioski, a zwolnienie lekarskie sama osoba i kadry w zakresie firmy. Dostęp jak do kartoteki osoby.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID, MONTH],
    dataSchemaName: "EmployeeTimesheetDetails",
    dataSchema: EmployeeTimesheetDetails,
    responseSchemaName: "EmployeeTimesheetDetailsResponse",
    responseDescription: "Miesiąc z sumami i dniami.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getCompanyTimesheetMonth: {
    method: "GET",
    path: `${API_PREFIX}/timesheets/{month}`,
    operationId: "getCompanyTimesheetMonth",
    tag: "Timesheets",
    summary: "Zestawienie miesiąca firmy",
    description:
      "Osoby z zatwierdzonym miesiącem i sumami oraz osoby, które czekają na zatwierdzenie w TimoTime: z umową " +
      "o pracę obejmującą miesiąc, aktywne bez żadnej umowy w HiraHR albo z miesiącem otwartym ponownie. Tylko " +
      "miesiące, które się skończyły. Wymaga `hirahr.timesheets.export` w zakresie całej firmy.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [MONTH],
    dataSchemaName: "CompanyTimesheetMonth",
    dataSchema: CompanyTimesheetMonth,
    responseSchemaName: "CompanyTimesheetMonthResponse",
    responseDescription: "Zestawienie miesiąca firmy.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  exportCompanyTimesheets: {
    method: "GET",
    path: `${API_PREFIX}/timesheets/{month}/csv`,
    operationId: "exportCompanyTimesheets",
    tag: "Timesheets",
    summary: "Plik CSV z zestawieniem miesiąca firmy",
    description:
      "Plik dla polskiego Excela (UTF-8 z BOM, średnik, minuty) dla programu płacowego albo biura rachunkowego. " +
      "Osoby czekające na zatwierdzenie są w `SUMMARY` bez liczb. Pobranie zapisuje w dzienniku firmy akcję " +
      "`hirahr.timesheets.exported` z miesiącem i liczbą osób; bez tego wpisu plik nie jest wydawany (`503`). " +
      "Wymaga `hirahr.timesheets.export` w zakresie całej firmy.",
    auth: "user",
    successStatus: 200,
    envelope: false,
    parameters: [
      MONTH,
      {
        name: "rows",
        in: "query",
        required: false,
        description: "Jeden wiersz na osobę (`SUMMARY`, domyślnie) albo na osobę i dzień (`DAYS`).",
        schema: z.enum(["SUMMARY", "DAYS"]),
      },
    ],
    binaryResponse: { contentTypes: ["text/csv"] },
    responseDescription: "Plik CSV do pobrania (`Content-Disposition: attachment`).",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },

  // ── Koszty pracy (K-19) ───────────────────────────────────────────────────

  getLaborCostMonth: {
    method: "GET",
    path: `${API_PREFIX}/labor-costs/{month}`,
    operationId: "getLaborCostMonth",
    tag: "LaborCosts",
    summary: "Koszty pracy miesiąca w sumach",
    description:
      "Sumy dokładnie takie, jakie dostanie FynraFinance: żadna nie obejmuje mniej niż trzech osób, a `sums` to `null`, " +
      "gdy tyle nie ma w całej firmie. Obok lista osób z brakami, wybór jednostki kosztów osób z kilku jednostek " +
      "i ostatnie przekazanie. Tylko miesiące, które się skończyły.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [MONTH],
    dataSchemaName: "LaborCostMonth",
    dataSchema: LaborCostMonth,
    responseSchemaName: "LaborCostMonthResponse",
    responseDescription: "Koszty pracy miesiąca.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  listLaborCostPeople: {
    method: "GET",
    path: `${API_PREFIX}/labor-costs/{month}/people`,
    operationId: "listLaborCostPeople",
    tag: "LaborCosts",
    summary: "Koszt pojedynczych osób w miesiącu",
    description:
      "Dane wrażliwe: wymaga też `hirahr.sensitive.read` w zakresie całej firmy, a każda pokazana osoba dostaje wpis " +
      "w dzienniku dostępu do danych wrażliwych. Ten koszt nie opuszcza HiraHR i nie jest zapisywany.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [MONTH],
    dataSchemaName: "LaborCostPeople",
    dataSchema: LaborCostPeople,
    responseSchemaName: "LaborCostPeopleResponse",
    responseDescription: "Osoby z kosztem miesiąca i podziałem na projekty.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  publishLaborCosts: {
    method: "POST",
    path: `${API_PREFIX}/labor-costs/{month}/publications`,
    operationId: "publishLaborCosts",
    tag: "LaborCosts",
    summary: "Przekazanie sum miesiąca do FynraFinance",
    description:
      "Wysyła sumy zdarzeniem `hirahr.labor_cost.month_published` skierowanym tylko do FynraFinance. `fingerprint` to " +
      "skrót sum z ekranu; gdy dane zmieniły się w międzyczasie, odpowiedź to `409`. Zapisuje w dzienniku firmy akcję " +
      "`hirahr.labor_costs.published` z miesiącem i liczbą osób, bez kwot; bez tego wpisu nic nie wychodzi (`503`). " +
      "Ponowne przekazanie zastępuje poprzednią wersję.",
    auth: "user",
    successStatus: 201,
    envelope: true,
    parameters: [MONTH],
    requestBodySchemaName: "PublishLaborCostsInput",
    requestBodySchema: PublishLaborCostsInput,
    dataSchemaName: "LaborCostPublication",
    dataSchema: LaborCostPublication,
    responseSchemaName: "LaborCostPublicationResponse",
    responseDescription: "Przekazana wersja miesiąca.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 409: CONFLICT, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getLaborCostSettings: {
    method: "GET",
    path: `${API_PREFIX}/labor-costs/settings`,
    operationId: "getLaborCostSettings",
    tag: "LaborCosts",
    summary: "Narzuty pracodawcy",
    description: "Procent osobno dla umowy o pracę, zlecenia i dzieła; `null`, gdy firma go nie wpisała.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [],
    dataSchemaName: "LaborCostSettings",
    dataSchema: LaborCostSettings,
    responseSchemaName: "LaborCostSettingsResponse",
    responseDescription: "Narzuty pracodawcy.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 500: INTERNAL, 503: INTERNAL },
  },
  updateLaborCostSettings: {
    method: "PUT",
    path: `${API_PREFIX}/labor-costs/settings`,
    operationId: "updateLaborCostSettings",
    tag: "LaborCosts",
    summary: "Zmiana narzutów pracodawcy",
    description:
      "Wymaga też `hirahr.sensitive.read` w zakresie całej firmy, bo z różnicy sum przed zmianą i po niej dałoby się " +
      "wyliczyć czyjąś pensję.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [],
    requestBodySchemaName: "UpdateLaborCostSettingsInput",
    requestBodySchema: UpdateLaborCostSettingsInput,
    dataSchemaName: "LaborCostSettings",
    dataSchema: LaborCostSettings,
    responseSchemaName: "LaborCostSettingsResponse",
    responseDescription: "Narzuty po zmianie.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updateCostUnit: {
    method: "PUT",
    path: `${API_PREFIX}/labor-costs/cost-units/{employeeId}`,
    operationId: "updateCostUnit",
    tag: "LaborCosts",
    summary: "Jednostka kosztów osoby",
    description:
      "Jedna z jednostek osoby, do której trafia cały jej koszt; `null` wycofuje wybór i koszt wraca do całej firmy. " +
      "Wymaga też `hirahr.sensitive.read` w zakresie całej firmy, z tego samego powodu co zmiana narzutów.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    requestBodySchemaName: "UpdateCostUnitInput",
    requestBodySchema: UpdateCostUnitInput,
    dataSchemaName: "EmployeeCostUnit",
    dataSchema: EmployeeCostUnit,
    responseSchemaName: "EmployeeCostUnitResponse",
    responseDescription: "Wybrana jednostka kosztów.",
    errors: {
      401: AUTH_401,
      403: ACCESS_403,
      404: NOT_FOUND,
      409: CONFLICT,
      422: VALIDATION,
      500: INTERNAL,
      503: INTERNAL,
    },
  },

  // ── Akta osobowe i dokumenty (etap 3) ─────────────────────────────────────

  listEmployeeDocuments: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/documents`,
    operationId: "listEmployeeDocuments",
    tag: "Documents",
    summary: "Dokumenty w aktach osobowych osoby",
    description:
      "Lista dokumentów osoby od najnowszych ze stronicowaniem kursorowym (`limit`, `cursor`) i opcjonalnym filtrem " +
      "części (`category`). Sama osoba bez `hirahr.documents.read` widzi tylko dokumenty oznaczone jako widoczne dla pracownika.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    paginated: true,
    parameters: [
      EMPLOYEE_ID,
      {
        name: "category",
        in: "query",
        required: false,
        description: "Część akt osobowych (`A`, `B`, `C`, `D`, `E`) albo `OTHER`.",
        schema: DocumentCategory,
      },
      ...PAGE_PARAMETERS,
    ],
    dataSchemaName: "EmployeeDocumentList",
    dataSchema: z.array(EmployeeDocument),
    responseSchemaName: "EmployeeDocumentListResponse",
    responseDescription: "Strona dokumentów osoby.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  uploadEmployeeDocument: {
    method: "POST",
    path: `${API_PREFIX}/people/{employeeId}/documents`,
    operationId: "uploadEmployeeDocument",
    tag: "Documents",
    summary: "Dodanie dokumentu do akt osobowych osoby",
    description:
      "Wymaga `hirahr.documents.manage` obejmującego osobę. Przyjmuje formularz `multipart/form-data` z plikiem `file` " +
      "oraz polami metadanych (`category`, opcjonalnie `title`, `documentDate`, `visibleToEmployee`, `notes`). " +
      "Typ pliku jest weryfikowany z bajtów magicznych; plik jest szyfrowany AES-256-GCM przed zapisem do magazynu S3, " +
      "a operacja trafia do dziennika akt osobowych.",
    auth: "user",
    successStatus: 201,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    requestBodyContentType: "multipart/form-data",
    requestBodyRawSchema: {
      type: "object",
      required: ["file", "category"],
      properties: {
        file: {
          type: "string",
          contentMediaType: "application/octet-stream",
          description: "Plik dokumentu (PDF, PNG, JPEG, GIF, WebP, DOCX, XLSX, ODT, ODS).",
        },
        category: {
          $ref: "#/components/schemas/DocumentCategory",
        },
        title: {
          type: "string",
          maxLength: 200,
          description: "Tytuł dokumentu (domyślnie nazwa pliku bez rozszerzenia).",
        },
        documentDate: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Opcjonalna data dokumentu (RRRR-MM-DD).",
        },
        visibleToEmployee: {
          type: "string",
          enum: ["true", "false"],
          description: "Czy pracownik widzi dokument (domyślnie `true` dla A–C, `false` dla D, E, OTHER).",
        },
        notes: {
          type: "string",
          maxLength: 1000,
          description: "Opcjonalne uwagi do dokumentu.",
        },
      },
    },
    requestBodyRequired: true,
    requestBodyDescription: "Formularz `multipart/form-data` z plikiem i metadanymi dokumentu.",
    dataSchemaName: "EmployeeDocument",
    dataSchema: EmployeeDocument,
    responseSchemaName: "EmployeeDocumentResponse",
    responseDescription: "Dodany dokument w aktach osobowych.",
    errors: {
      401: AUTH_401,
      403: ACCESS_403,
      404: NOT_FOUND,
      409: QUOTA,
      413: PAYLOAD_TOO_LARGE,
      422: VALIDATION,
      500: INTERNAL,
      503: INTERNAL,
    },
  },
  getDocumentsSummary: {
    method: "GET",
    path: `${API_PREFIX}/people/{employeeId}/documents-summary`,
    operationId: "getDocumentsSummary",
    tag: "Documents",
    summary: "Podsumowanie akt osobowych i termin przechowywania",
    description:
      "Zwraca liczby dokumentów widocznych dla oglądającego w każdej części (A–E, OTHER), termin przechowywania " +
      "akt osobowych według umów o pracę (10 lat od końca roku ustania zatrudnienia, art. 94 pkt 9b KP) oraz `access`.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [EMPLOYEE_ID],
    dataSchemaName: "DocumentsSummary",
    dataSchema: DocumentsSummary,
    responseSchemaName: "DocumentsSummaryResponse",
    responseDescription: "Podsumowanie akt osobowych osoby.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  getDocumentStorageUsage: {
    method: "GET",
    path: `${API_PREFIX}/documents/storage-usage`,
    operationId: "getDocumentStorageUsage",
    tag: "Documents",
    summary: "Zużycie miejsca na dokumenty firmy",
    description:
      "Zwraca bieżące zużycie miejsca na dokumenty firmy, limit firmy, limit pojedynczego pliku oraz stan " +
      "(`OK`, `WARNING` od 80%, `FULL` od 100%). Wymaga `hirahr.documents.manage` w dowolnym zakresie.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    dataSchemaName: "DocumentStorageUsage",
    dataSchema: DocumentStorageUsage,
    responseSchemaName: "DocumentStorageUsageResponse",
    responseDescription: "Bieżące zużycie miejsca na dokumenty firmy.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 500: INTERNAL, 503: INTERNAL },
  },
  getDocumentContent: {
    method: "GET",
    path: `${API_PREFIX}/documents/{documentId}/content`,
    operationId: "getDocumentContent",
    tag: "Documents",
    summary: "Pobranie zawartości dokumentu",
    description:
      "Odszyfrowuje dokument, weryfikuje jego SHA-256 i zwraca treść z nagłówkami bezpieczeństwa " +
      "(`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, " +
      "`Cache-Control: private, no-cache`, `ETag` z SHA-256, `Content-Disposition` `inline` tylko dla PDF i obrazów). " +
      "Odpowiedź `200` trafia do dziennika akt osobowych (`DOWNLOAD`); `304 Not Modified` nie dodaje wpisu.",
    auth: "user",
    successStatus: 200,
    envelope: false,
    parameters: [DOCUMENT_ID],
    binaryResponse: {
      contentTypes: DOCUMENT_CONTENT_TYPES,
      notModifiedDescription: "Zawartość dokumentu nie zmieniła się (zgodny nagłówek If-None-Match).",
    },
    responseDescription: "Odszyfrowana zawartość dokumentu.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  updateEmployeeDocument: {
    method: "PATCH",
    path: `${API_PREFIX}/documents/{documentId}`,
    operationId: "updateEmployeeDocument",
    tag: "Documents",
    summary: "Zmiana metadanych dokumentu",
    description:
      "Wymaga `hirahr.documents.manage` obejmującego osobę. Zmienia tytuł, część akt, datę dokumentu, widoczność dla " +
      "pracownika lub uwagi i dopisuje wpis `UPDATE` do dziennika akt osobowych.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [DOCUMENT_ID],
    requestBodySchemaName: "UpdateDocumentInput",
    requestBodySchema: UpdateDocumentInput,
    dataSchemaName: "EmployeeDocument",
    dataSchema: EmployeeDocument,
    responseSchemaName: "EmployeeDocumentResponse",
    responseDescription: "Dokument po zmianie metadanych.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
  deleteEmployeeDocument: {
    method: "DELETE",
    path: `${API_PREFIX}/documents/{documentId}`,
    operationId: "deleteEmployeeDocument",
    tag: "Documents",
    summary: "Usunięcie dokumentu z akt osobowych",
    description:
      "Wymaga `hirahr.documents.manage` obejmującego osobę. Usuwa rekord z bazy i dopisuje wpis `DELETE` w jednej " +
      "transakcji, a następnie usuwa zaszyfrowany obiekt z magazynu S3.",
    auth: "user",
    successStatus: 204,
    envelope: false,
    parameters: [DOCUMENT_ID],
    responseDescription: "Dokument usunięty.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 404: NOT_FOUND, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },

  // ── Raporty kadrowe ───────────────────────────────────────────────────────

  getWorkforceReport: {
    method: "GET",
    path: `${API_PREFIX}/reports/workforce`,
    operationId: "getWorkforceReport",
    tag: "Reports",
    summary: "Roczny raport kadrowy",
    description:
      "Stan zatrudnienia, przyjęcia, odejścia, rotacja, rodzaje umów, jednostki oraz nieobecności za wybrany rok " +
      "(do końca roku albo dzisiejszego dnia w Polsce dla roku bieżącego). Wymaga `hirahr.employees.read`. " +
      "Liczby nieobecności zwraca tylko przy `hirahr.leave.approve` albo `hirahr.leave.manage`, a rozbicie według " +
      "rodzaju wyłącznie przy `hirahr.leave.manage` w zakresie całej firmy. Bez imion i identyfikatorów pracowników.",
    auth: "user",
    successStatus: 200,
    envelope: true,
    parameters: [
      {
        name: "year",
        in: "query",
        required: true,
        description: "Rok raportu (od 2000 do bieżącego roku w Polsce).",
        schema: z.number().int().min(2000),
      },
      {
        name: "unitId",
        in: "query",
        required: false,
        description: "Opcjonalny filtr jednostki z katalogu Core.",
        schema: UUID,
      },
    ],
    dataSchemaName: "WorkforceReport",
    dataSchema: WorkforceReport,
    responseSchemaName: "WorkforceReportResponse",
    responseDescription: "Roczny raport kadrowy.",
    errors: { 401: AUTH_401, 403: ACCESS_403, 422: VALIDATION, 500: INTERNAL, 503: INTERNAL },
  },
} as const satisfies Record<string, RouteDefinition>;

export const ROUTE_LIST: readonly RouteDefinition[] = Object.values(ROUTES);

/**
 * Trasy dla operatora w trybie wsparcia (ADR-0119). To lista dozwolonych, a nie całe `ROUTE_LIST`: HiraHR ma dane
 * o zdrowiu, wynagrodzenia i akta osobowe, więc nowa trasa nie może się dla niego otworzyć przez przeoczenie.
 */
export const SUPPORT_ROUTES: readonly RouteDefinition[] = [
  ROUTES.getMe,
  ROUTES.listPeople,
  ROUTES.getPerson,
  ROUTES.listEmployeeTimesheets,
  ROUTES.getEmployeeTimesheet,
  ROUTES.listPositions,
  ROUTES.listUnits,
];
