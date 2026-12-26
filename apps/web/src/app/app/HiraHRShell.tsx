"use client";

import {
  AppShell,
  AppSwitcher,
  Banner,
  Card,
  CommandPalette,
  ThemedProductIcon,
  ShortcutsHelp,
  SidebarCollapseButton,
  SidebarItem,
  SidebarLink,
  SidebarNav,
  SidebarShell,
  SupportBanner,
  cn,
  useCommandPalette,
  useHotkeys,
  useSidebar,
  type AppSwitcherApps,
  type CommandPaletteGroup,
  type CommandPaletteItem,
  type ShortcutHelpCategory,
} from "@monorise-team/ui";
import type { Capabilities, Me } from "@hirahr/client";
import {
  ArrowLeftRight,
  BarChart3,
  Briefcase,
  CalendarDays,
  Clock,
  Coins,
  Keyboard,
  LogOut,
  Palette,
  RefreshCw,
  Settings,
  UserRound,
  Users,
} from "lucide-react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { appSwitchHref } from "./app-links";
import { VIEW_HASHES, switchAccountHref, type AppView, type SettingsSection } from "./app-views";

/** Polecenia dla osoby z firmy, ukryte w trybie wsparcia (ADR-0119). */
const PERSONAL_PALETTE_ITEMS: ReadonlySet<string> = new Set(["go-profile", "go-leave", "action-switch-account"]);

export interface HiraHRShellProps {
  organizationName: string;
  personName: string;
  /** `null` w trybie wsparcia: operator nie przechodzi do innych aplikacji firmy. */
  email: string | null;
  apps: AppSwitcherApps;
  /** Tryb wsparcia (ADR-0119): pasek z terminem, bez widoków osobistych, innych kont i aplikacji. */
  support: Me["support"];
  capabilities: Capabilities;
  view: AppView;
  busy: boolean;
  actionError: string | null;
  onDismissActionError: () => void;
  onNavigate: (view: AppView) => void;
  onOpenSettings: (section: SettingsSection) => void;
  onRefresh: () => void;
  onSignOut: () => void;
  children: ReactNode;
}

/**
 * Szkielet zalogowanej aplikacji HiraHR: tapeta pod szklanymi kartami, zwijany pasek boczny,
 * aktywny widok na karcie do czytania, paleta poleceń (⌘K / Ctrl+K) oraz skróty `g …` i `?`.
 */
export function HiraHRShell({
  organizationName,
  personName,
  email,
  apps,
  support,
  capabilities,
  view,
  busy,
  actionError,
  onDismissActionError,
  onNavigate,
  onOpenSettings,
  onRefresh,
  onSignOut,
  children,
}: HiraHRShellProps) {
  const palette = useCommandPalette();
  const [helpOpen, setHelpOpen] = useState(false);
  const isSupport = support !== null;
  const canViewReports = capabilities.readEmployees && !isSupport;

  const handleSwitchAccount = useCallback(() => {
    window.location.assign(switchAccountHref(window.location.pathname, window.location.search, window.location.hash));
  }, []);

  const hotkeys = useMemo(
    () => [
      { shortcut: "g p", handler: () => onNavigate("profile"), enabled: !isSupport },
      { shortcut: "g l", handler: () => onNavigate("people") },
      { shortcut: "g u", handler: () => onNavigate("leave"), enabled: !isSupport },
      ...(canViewReports ? [{ shortcut: "g r", handler: () => onNavigate("reports") }] : []),
      ...(capabilities.exportTimesheets ? [{ shortcut: "g c", handler: () => onNavigate("timesheets") }] : []),
      ...(capabilities.manageLaborCosts ? [{ shortcut: "g k", handler: () => onNavigate("labor-costs") }] : []),
      { shortcut: "g o", handler: () => onNavigate("settings") },
      { shortcut: "g w", handler: () => onOpenSettings("appearance") },
    ],
    [
      canViewReports,
      capabilities.exportTimesheets,
      capabilities.manageLaborCosts,
      isSupport,
      onNavigate,
      onOpenSettings,
    ],
  );

  useHotkeys(hotkeys, { ignoreWhenModalOpen: true });

  const groups = useMemo<CommandPaletteGroup[]>(() => {
    const goItems: CommandPaletteItem[] = [
      {
        id: "go-profile",
        label: "Mój profil",
        icon: <UserRound size={16} aria-hidden />,
        shortcut: "g p",
        keywords: ["profil", "moje", "dane", "kartoteka", "profile"],
        onSelect: () => onNavigate("profile"),
      },
      {
        id: "go-people",
        label: "Ludzie",
        icon: <Users size={16} aria-hidden />,
        shortcut: "g l",
        keywords: ["ludzie", "pracownicy", "kartoteki", "kadry", "people"],
        onSelect: () => onNavigate("people"),
      },
      {
        id: "go-leave",
        label: "Urlopy",
        icon: <CalendarDays size={16} aria-hidden />,
        shortcut: "g u",
        keywords: ["urlopy", "nieobecnosci", "wnioski", "kalendarz", "leave"],
        onSelect: () => onNavigate("leave"),
      },
      ...(canViewReports
        ? [
            {
              id: "go-reports",
              label: "Raporty",
              icon: <BarChart3 size={16} aria-hidden />,
              shortcut: "g r",
              keywords: [
                "raporty",
                "zatrudnienie",
                "rotacja",
                "przyjecia",
                "odejscia",
                "nieobecnosci",
                "statystyki",
                "reports",
              ],
              onSelect: () => onNavigate("reports"),
            },
          ]
        : []),
      ...(capabilities.exportTimesheets
        ? [
            {
              id: "go-timesheets",
              label: "Czas pracy",
              icon: <Clock size={16} aria-hidden />,
              shortcut: "g c",
              keywords: ["czas pracy", "godziny", "ewidencja", "place", "timotime", "csv", "timesheets"],
              onSelect: () => onNavigate("timesheets"),
            },
          ]
        : []),
      ...(capabilities.manageLaborCosts
        ? [
            {
              id: "go-labor-costs",
              label: "Koszty pracy",
              icon: <Coins size={16} aria-hidden />,
              shortcut: "g k",
              keywords: ["koszty pracy", "place", "narzuty", "projekty", "fynrafinance", "labor costs"],
              onSelect: () => onNavigate("labor-costs"),
            },
          ]
        : []),
      {
        id: "go-settings",
        label: "Ustawienia",
        icon: <Settings size={16} aria-hidden />,
        shortcut: "g o",
        keywords: ["ustawienia", "opcje", "konfiguracja", "settings"],
        onSelect: () => onNavigate("settings"),
      },
      {
        id: "go-appearance",
        label: "Wygląd",
        icon: <Palette size={16} aria-hidden />,
        shortcut: "g w",
        keywords: ["wyglad", "motyw", "ciemny", "jasny", "tapeta", "ustawienia"],
        onSelect: () => onOpenSettings("appearance"),
      },
      ...(capabilities.manageSettings
        ? [
            {
              id: "go-positions",
              label: "Stanowiska",
              icon: <Briefcase size={16} aria-hidden />,
              keywords: ["stanowiska", "ustawienia", "katalog", "positions"],
              onSelect: () => onOpenSettings("positions"),
            },
          ]
        : []),
      {
        id: "go-shortcuts",
        label: "Skróty klawiszowe",
        icon: <Keyboard size={16} aria-hidden />,
        shortcut: "shift+?",
        keywords: ["skroty", "klawiatura", "pomoc", "klawisze"],
        onSelect: () => setHelpOpen(true),
      },
    ];

    const actionItems: CommandPaletteItem[] = [
      {
        id: "action-refresh",
        label: "Odśwież",
        icon: <RefreshCw size={16} aria-hidden />,
        keywords: ["odswiez", "pobierz", "aktualizuj", "reload"],
        disabled: busy,
        onSelect: onRefresh,
      },
      {
        id: "action-switch-account",
        label: "Przełącz konto",
        icon: <ArrowLeftRight size={16} aria-hidden />,
        keywords: ["przelacz", "zmien", "konto", "inne konto", "switch", "account"],
        disabled: busy,
        onSelect: handleSwitchAccount,
      },
      {
        id: "action-sign-out",
        label: "Wyloguj",
        icon: <LogOut size={16} aria-hidden />,
        keywords: ["wyloguj", "wyjdz", "sesja", "konto"],
        disabled: busy,
        onSelect: onSignOut,
      },
    ];

    const isAvailable = (item: CommandPaletteItem) => !isSupport || !PERSONAL_PALETTE_ITEMS.has(item.id);
    return [
      { id: "go", label: "Przejdź do", items: goItems.filter(isAvailable) },
      { id: "actions", label: "Działania", items: actionItems.filter(isAvailable) },
    ];
  }, [
    busy,
    canViewReports,
    capabilities.exportTimesheets,
    capabilities.manageLaborCosts,
    capabilities.manageSettings,
    handleSwitchAccount,
    isSupport,
    onNavigate,
    onOpenSettings,
    onRefresh,
    onSignOut,
  ]);

  const shortcutCategories = useMemo<ShortcutHelpCategory[]>(
    () => [
      {
        category: "Ogólne",
        items: [
          { label: "Paleta poleceń", shortcut: "mod+k" },
          { label: "Skróty klawiszowe", shortcut: "shift+?" },
        ],
      },
      {
        category: "Przejdź do",
        items: [
          ...(isSupport ? [] : [{ label: "Mój profil", shortcut: "g p" }]),
          { label: "Ludzie", shortcut: "g l" },
          ...(isSupport ? [] : [{ label: "Urlopy", shortcut: "g u" }]),
          ...(canViewReports ? [{ label: "Raporty", shortcut: "g r" }] : []),
          ...(capabilities.exportTimesheets ? [{ label: "Czas pracy", shortcut: "g c" }] : []),
          ...(capabilities.manageLaborCosts ? [{ label: "Koszty pracy", shortcut: "g k" }] : []),
          { label: "Ustawienia", shortcut: "g o" },
          { label: "Wygląd", shortcut: "g w" },
        ],
      },
    ],
    [canViewReports, capabilities.exportTimesheets, capabilities.manageLaborCosts, isSupport],
  );

  return (
    <AppShell titleBar={support ? <SupportBanner expiresAt={support.expiresAt} /> : undefined}>
      <SidebarShell
        aria-label="Nawigacja HiraHR"
        footer={
          <SidebarFooter
            view={view}
            busy={busy}
            onSwitchAccount={isSupport ? undefined : handleSwitchAccount}
            onSignOut={onSignOut}
          />
        }
      >
        <SidebarHeader organizationName={organizationName} personName={personName} email={email} apps={apps} />
        <SidebarNav>
          {isSupport ? null : (
            <SidebarLink
              href={VIEW_HASHES.profile}
              icon={<UserRound aria-hidden />}
              label="Mój profil"
              active={view === "profile"}
            />
          )}
          {capabilities.readEmployees ? (
            <SidebarLink
              href={VIEW_HASHES.people}
              icon={<Users aria-hidden />}
              label="Ludzie"
              active={view === "people" || view === "person"}
            />
          ) : null}
          {isSupport ? null : (
            <SidebarLink
              href={VIEW_HASHES.leave}
              icon={<CalendarDays aria-hidden />}
              label="Urlopy"
              active={view === "leave"}
            />
          )}
          {canViewReports ? (
            <SidebarLink
              href={VIEW_HASHES.reports}
              icon={<BarChart3 aria-hidden />}
              label="Raporty"
              active={view === "reports"}
            />
          ) : null}
          {capabilities.exportTimesheets ? (
            <SidebarLink
              href={VIEW_HASHES.timesheets}
              icon={<Clock aria-hidden />}
              label="Czas pracy"
              active={view === "timesheets"}
            />
          ) : null}
          {capabilities.manageLaborCosts ? (
            <SidebarLink
              href={VIEW_HASHES["labor-costs"]}
              icon={<Coins aria-hidden />}
              label="Koszty pracy"
              active={view === "labor-costs"}
            />
          ) : null}
        </SidebarNav>
      </SidebarShell>

      {/* `relative`: ukryte podpisy tabel (`sr-only`) mają zostać w przewijanej karcie, a nie wydłużać całą stronę */}
      <Card surface="reading" className="relative min-w-0 flex-1 overflow-y-auto">
        <main className="mx-auto flex max-w-4xl flex-col gap-6 p-6">
          {actionError ? <Banner tone="danger" message={actionError} onDismiss={onDismissActionError} /> : null}
          {children}
        </main>
      </Card>

      <CommandPalette
        open={palette.open}
        onOpenChange={palette.onOpenChange}
        groups={groups}
        placeholder="Szukaj w HiraHR…"
        emptyText="Nic nie pasuje."
      />
      <ShortcutsHelp open={helpOpen} onOpenChange={setHelpOpen} bindShortcut categories={shortcutCategories} />
    </AppShell>
  );
}

function SidebarHeader({
  organizationName,
  personName,
  email,
  apps,
}: {
  organizationName: string;
  personName: string;
  email: string | null;
  apps: AppSwitcherApps;
}) {
  const { collapsed } = useSidebar();
  const switcher =
    email === null ? null : (
      <AppSwitcher
        apps={apps}
        current="hirahr"
        hrefFor={(app) => appSwitchHref(app, email, window.location.origin)}
        className={collapsed ? undefined : "-my-1.5"}
      />
    );
  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-2 pt-3 pb-2">
        <div title={`HiraHR · ${organizationName} · ${personName}`}>
          <ThemedProductIcon product="hirahr" size={32} alt="" />
        </div>
        {switcher}
      </div>
    );
  }
  return (
    <div className="flex items-start gap-2.5 px-3 pt-3 pb-2">
      <ThemedProductIcon product="hirahr" size={32} alt="" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium tracking-wide text-text-tertiary uppercase">HiraHR</p>
          {switcher}
        </div>
        <p className="truncate text-sm font-semibold text-text-primary">{organizationName}</p>
        <p className="truncate text-xs text-text-secondary">{personName}</p>
      </div>
    </div>
  );
}

function SidebarFooter({
  view,
  busy,
  onSwitchAccount,
  onSignOut,
}: {
  view: AppView;
  busy: boolean;
  onSwitchAccount?: () => void;
  onSignOut: () => void;
}) {
  const { collapsed } = useSidebar();
  return (
    <div className={cn("flex w-full flex-col gap-1", collapsed && "items-center")}>
      <SidebarLink
        href={VIEW_HASHES.settings}
        icon={<Settings aria-hidden />}
        label="Ustawienia"
        active={view === "settings"}
      />
      {onSwitchAccount ? (
        <SidebarItem
          icon={<ArrowLeftRight aria-hidden />}
          label="Przełącz konto"
          onClick={onSwitchAccount}
          disabled={busy}
        />
      ) : null}
      <SidebarItem icon={<LogOut aria-hidden />} label="Wyloguj" onClick={onSignOut} disabled={busy} />
      <SidebarCollapseButton />
    </div>
  );
}
