/**
 * Kontrakt kosztów pracy (K-19, ADR-0128): szacunkowy koszt miesiąca w sumach na jednostki i projekty, który kadry
 * przekazują do FynraFinance. Żadna suma nie obejmuje mniej niż trzech osób (`HIRAHR_LABOR_COST_MIN_PEOPLE`), a koszt
 * pojedynczej osoby jest tylko w `LaborCostPeople`, dla osób z podglądem danych wrażliwych.
 * Kwoty są w groszach (`amountMinor`), zawsze w złotych.
 */
import { z } from "zod";
import { ContractType } from "./people.js";
import { TimesheetMonthKey, TimesheetPerson } from "./timesheets.js";

const Uuid = z.string().uuid();
const Count = z.number().int().min(0);
const AmountMinor = z.number().int().min(0);
const Minutes = z.number().int().min(0);

// ── Narzuty pracodawcy ─────────────────────────────────────────────────────

/** Rodzaje umów z osobnym narzutem. B2B nie wchodzi do kosztów pracy: faktura jest już wydatkiem firmy. */
export const LABOR_COST_CONTRACT_GROUPS = ["EMPLOYMENT", "MANDATE", "SPECIFIC_TASK"] as const;
export const LaborCostContractGroup = z.enum(LABOR_COST_CONTRACT_GROUPS);
export type LaborCostContractGroup = (typeof LABOR_COST_CONTRACT_GROUPS)[number];

/** Procent od 0 do 100 z najwyżej dwoma miejscami po kropce, np. `20.48`. */
export const SurchargePercent = z
  .string()
  .trim()
  .regex(/^\d{1,3}(\.\d{1,2})?$/, "Podaj procent, np. 20.48")
  .refine((value) => Number(value) <= 100, "Procent może mieć najwyżej 100");

/** `null`: firma nie wpisała narzutu, więc koszt jest „bez narzutów pracodawcy”. HiraHR nie podpowiada liczby. */
export const LaborCostSettings = z.object({
  employmentPercent: SurchargePercent.nullable(),
  mandatePercent: SurchargePercent.nullable(),
  specificTaskPercent: SurchargePercent.nullable(),
});
export type LaborCostSettings = z.infer<typeof LaborCostSettings>;

export const UpdateLaborCostSettingsInput = LaborCostSettings.strict();
export type UpdateLaborCostSettingsInput = z.infer<typeof UpdateLaborCostSettingsInput>;

// ── Jednostka kosztów osoby ────────────────────────────────────────────────

/** `null` wycofuje wybór: koszt osoby z kilku jednostek wraca do całej firmy. */
export const UpdateCostUnitInput = z.strictObject({ unitId: Uuid.nullable() });
export type UpdateCostUnitInput = z.infer<typeof UpdateCostUnitInput>;

export const EmployeeCostUnit = z.object({ employeeId: Uuid, unitId: Uuid.nullable() });
export type EmployeeCostUnit = z.infer<typeof EmployeeCostUnit>;

// ── Koszt miesiąca ─────────────────────────────────────────────────────────

/**
 * Dlaczego kosztu osoby nie da się policzyć:
 * - `NO_CONTRACT`: osoba aktywna bez umowy w HiraHR albo tylko z umowami zakończonymi przed tym miesiącem,
 * - `NO_SALARY`: umowa bez wynagrodzenia,
 * - `FOREIGN_CURRENCY`: wynagrodzenie w innej walucie niż złoty,
 * - `NO_APPROVED_MONTH`: stawka godzinowa bez miesiąca zatwierdzonego w TimoTime,
 * - `OVERLAPPING_CONTRACTS`: stawka godzinowa i druga umowa w tych samych dniach, więc nie wiadomo, których godzin dotyczy.
 */
export const LABOR_COST_MISSING_REASONS = [
  "NO_CONTRACT",
  "NO_SALARY",
  "FOREIGN_CURRENCY",
  "NO_APPROVED_MONTH",
  "OVERLAPPING_CONTRACTS",
] as const;
export const LaborCostMissingReason = z.enum(LABOR_COST_MISSING_REASONS);
export type LaborCostMissingReason = (typeof LABOR_COST_MISSING_REASONS)[number];

const NamedUnit = z.object({ id: Uuid, name: z.string() });

/** Jednostka w drzewie firmy, w kolejności do pokazania. */
export const LaborCostUnit = z.object({
  /** `null`: koszt przy całej firmie, bez jednostki. */
  unitId: Uuid.nullable(),
  name: z.string().nullable(),
  depth: Count,
  /** Koszt jednostki razem z podległymi. */
  totalMinor: AmountMinor,
  employeeCount: Count,
  /** W kwocie samej jednostki jest też koszt zespołów, które mają mniej niż trzy osoby. */
  includesSmaller: z.boolean(),
});
export type LaborCostUnit = z.infer<typeof LaborCostUnit>;

export const LABOR_COST_PROJECT_KINDS = ["PROJECT", "OTHER_PROJECTS", "OUTSIDE_PROJECTS"] as const;

export const LaborCostProject = z.object({
  /** Jeden projekt, małe projekty razem albo praca poza projektami. */
  kind: z.enum(LABOR_COST_PROJECT_KINDS),
  projectId: Uuid.nullable(),
  /** `null` przy pozycjach zbiorczych i przy projekcie, którego nazwa jeszcze nie przyszła z KivoTasks. */
  name: z.string().nullable(),
  amountMinor: AmountMinor,
  minutes: Minutes,
  employeeCount: Count,
  includesSmaller: z.boolean(),
});
export type LaborCostProject = z.infer<typeof LaborCostProject>;

export const LaborCostSums = z.object({
  amountMinor: AmountMinor,
  employeeCount: Count,
  units: z.array(LaborCostUnit),
  projects: z.array(LaborCostProject),
  /** Skrót tych sum: przekazanie wymaga dokładnie tego, co widać na ekranie. */
  fingerprint: z.string(),
});
export type LaborCostSums = z.infer<typeof LaborCostSums>;

export const LaborCostPublication = z.object({
  /** Rośnie z każdym przekazaniem miesiąca; najnowsza wersja zastępuje poprzednie. */
  revision: z.number().int().min(1),
  publishedAt: z.string(),
  publishedBy: z.string(),
  employeeCount: Count,
  missingCount: Count,
  /** Dzisiejsze sumy są inne niż przekazane, np. po zmianie umowy albo ponownym zatwierdzeniu miesiąca. */
  changed: z.boolean(),
});
export type LaborCostPublication = z.infer<typeof LaborCostPublication>;

export const LaborCostMonth = z.object({
  month: TimesheetMonthKey,
  previousMonth: TimesheetMonthKey,
  /** `null`, gdy następny miesiąc jeszcze się nie skończył. */
  nextMonth: TimesheetMonthKey.nullable(),
  /** Dokładnie to, co dostanie FynraFinance. `null`, gdy koszt mają mniej niż trzy osoby. */
  sums: LaborCostSums.nullable(),
  /** Rodzaje umów z tego miesiąca, dla których firma nie wpisała narzutu. */
  withoutSurcharge: z.array(LaborCostContractGroup),
  /** Osoby, których kosztu nie ma w sumach. */
  missing: z.array(z.object({ person: TimesheetPerson, reason: LaborCostMissingReason })),
  /** Osoby z kosztem, które należą do kilku jednostek. Bez wyboru (`null`) ich koszt jest przy całej firmie. */
  severalUnits: z.array(z.object({ person: TimesheetPerson, units: z.array(NamedUnit), costUnitId: Uuid.nullable() })),
  publication: LaborCostPublication.nullable(),
});
export type LaborCostMonth = z.infer<typeof LaborCostMonth>;

export const PublishLaborCostsInput = z.strictObject({
  /** `sums.fingerprint` z ekranu. Gdy dane zmieniły się w międzyczasie, przekazanie się nie udaje (`409`). */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/, "Odśwież ekran i spróbuj ponownie"),
});
export type PublishLaborCostsInput = z.infer<typeof PublishLaborCostsInput>;

// ── Koszt pojedynczych osób (dane wrażliwe) ────────────────────────────────

export const LaborCostPerson = z.object({
  person: TimesheetPerson,
  contractTypes: z.array(ContractType),
  unit: NamedUnit.nullable(),
  amountMinor: AmountMinor,
  /** Część kosztu, która jest narzutem pracodawcy. */
  surchargeMinor: AmountMinor,
  /** Czas, przez który dzielimy koszt: praca z TimoTime albo norma miesiąca, a co najmniej czas na zadaniach. */
  minutes: Minutes,
  projects: z.array(
    z.object({ projectId: Uuid, name: z.string().nullable(), minutes: Minutes, amountMinor: AmountMinor }),
  ),
});
export type LaborCostPerson = z.infer<typeof LaborCostPerson>;

export const LaborCostPeople = z.object({ month: TimesheetMonthKey, people: z.array(LaborCostPerson) });
export type LaborCostPeople = z.infer<typeof LaborCostPeople>;
