import type { PrismaClient } from "@hirahr/db";
import { getDb } from "@/server/db";

/**
 * Baza dla pętli usuwania danych osób, w której widać tylko zlecenia i pliki podanych firm. Pętla działa ponad
 * firmami, a pliki testów korzystają z jednej bazy naraz, więc bez tego test z datą po terminie przechowywania
 * usuwałby akta testów działających obok.
 */
export function onlyCompanies(organizationIds: () => readonly string[]): PrismaClient {
  const own = <T extends object>(where: T | undefined) => ({
    AND: [where ?? {}, { organizationId: { in: [...organizationIds()] } }],
  });
  return getDb().$extends({
    query: {
      personRemoval: { findMany: ({ args, query }) => query({ ...args, where: own(args.where) }) },
      personRemovalFile: { findMany: ({ args, query }) => query({ ...args, where: own(args.where) }) },
    },
  }) as unknown as PrismaClient;
}
