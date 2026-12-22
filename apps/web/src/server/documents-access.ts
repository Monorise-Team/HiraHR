import "server-only";
import { scopeOf, type PermissionSnapshot } from "@monorise-team/permissions";
import { HIRAHR_PERMISSIONS, type PersonRemovalInfo } from "@hirahr/contracts";
import { ApiFailure } from "./api";
import type { Caller } from "./auth";
import { getOrganizationDirectory, type DirectoryPerson, type OrganizationDirectory } from "./core-directory";
import { PERSON_NOT_FOUND_MESSAGE, requireVisiblePerson, scopeCoversPerson } from "./people-access";
import { assertProductAccess, getPermissionSnapshot } from "./permissions";

/**
 * Dostęp do akt osobowych i dokumentów (etap 3, ADR-0104); akta osoby z usuniętymi danymi są tylko do odczytu (K-26):
 * - sama osoba widzi tylko własne dokumenty z `visibleToEmployee = true` i nie może dodawać plików,
 * - `hirahr.documents.read` albo `hirahr.documents.manage` obejmujące osobę (firma, jednostki z poddrzewem
 *   z migawki albo `RESOURCE = employeeId`) dają wgląd we wszystkie dokumenty osoby,
 * - `hirahr.documents.manage` obejmujące osobę pozwala dodawać, zmieniać metadane i usuwać dokumenty,
 * - osoba nieistniejąca, usunięta w całości albo spoza zasięgu daje `404`; osoba, której kartotekę widać
 *   (`employees.read`), ale bez praw do dokumentów i nie będąca samą sobą, daje `403`.
 */

export const DOCUMENT_NOT_FOUND_MESSAGE = "Nie znaleziono dokumentu";

export interface DocumentsAccess {
  readonly self: boolean;
  /** Widzi wszystkie dokumenty osoby (`documents.read` albo `documents.manage` w zasięgu). */
  readonly canRead: boolean;
  /** Może otworzyć sekcję dokumentów tej osoby (wszystkie przy `canRead`, albo udostępnione przy `self`). */
  readonly canView: boolean;
  /** Kadry: dodawanie, edycja metadanych i usuwanie dokumentów (`documents.manage` w zasięgu). */
  readonly canManage: boolean;
}

export interface DocumentsContext {
  readonly snapshot: PermissionSnapshot;
  readonly directory: OrganizationDirectory;
  readonly person: DirectoryPerson;
  readonly unitIds: readonly string[];
  readonly access: DocumentsAccess;
  readonly removal: PersonRemovalInfo | null;
}

export function documentsAccessFor(
  caller: Pick<Caller, "employeeId">,
  snapshot: PermissionSnapshot,
  employeeId: string,
  unitIds: readonly string[],
): DocumentsAccess {
  const keys = HIRAHR_PERMISSIONS.keys;
  const self = caller.employeeId === employeeId;
  const canManage = scopeCoversPerson(scopeOf(snapshot, keys["documents.manage"]), employeeId, unitIds);
  const canRead = canManage || scopeCoversPerson(scopeOf(snapshot, keys["documents.read"]), employeeId, unitIds);
  return {
    self,
    canRead,
    canView: self || canRead,
    canManage,
  };
}

/** Czy osoba z danym dostępem może zobaczyć konkretny dokument (404 dla dokumentu ukrytego przed pracownikiem). */
export function canSeeDocument(access: DocumentsAccess, document: { readonly visibleToEmployee: boolean }): boolean {
  return access.canRead || (access.self && document.visibleToEmployee);
}

/**
 * Ładuje kontekst akt osobowych wskazanej osoby.
 * Osoba nieistniejąca, usunięta w całości albo całkiem spoza zasięgu daje `404`; osoba, której kartotekę
 * widać przez `employees.read`, ale bez praw do dokumentów, daje `403` (chyba że `hideForbidden = true`).
 */
export async function loadDocumentsContext(
  caller: Caller,
  employeeId: string,
  { hideForbidden = false, notFoundMessage = PERSON_NOT_FOUND_MESSAGE } = {},
): Promise<DocumentsContext> {
  const snapshot = await getPermissionSnapshot(caller);
  assertProductAccess(snapshot);
  const directory = await getOrganizationDirectory(caller.organizationId);
  const { person, removal } = await requireVisiblePerson(directory, caller.organizationId, employeeId, notFoundMessage);
  const unitIds = directory.unitsByEmployee.get(employeeId) ?? [];
  const access = documentsAccessFor(caller, snapshot, employeeId, unitIds);
  if (!access.canView) {
    const canReadCard = scopeCoversPerson(
      scopeOf(snapshot, HIRAHR_PERMISSIONS.keys["employees.read"]),
      employeeId,
      unitIds,
    );
    if (canReadCard && !hideForbidden) {
      throw new ApiFailure(403, "PERMISSION_DENIED", "Brak uprawnienia do dokumentów tej osoby");
    }
    throw new ApiFailure(404, "NOT_FOUND", notFoundMessage);
  }
  return { snapshot, directory, person, unitIds, access, removal };
}
