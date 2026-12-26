"use client";

import { ApiError, createClient, type Me, type Unit } from "@hirahr/client";
import { productThemes, ThemeProvider, ToastProvider } from "@monorise-team/ui";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { HiraHRShell } from "./HiraHRShell";
import { LaborCostsView } from "./components/LaborCostsView";
import { LeaveView } from "./components/LeaveView";
import { PeopleView } from "./components/PeopleView";
import { PersonView } from "./components/PersonView";
import { ReportsView } from "./components/ReportsView";
import { SettingsView } from "./components/SettingsView";
import { TimesheetsView } from "./components/TimesheetsView";
import { LoadErrorView, LoadingView, NoAccessView, SignedOutView, SupportEndedView } from "./SignedOutView";
import {
  AUTH_ERROR_MESSAGES,
  SETTINGS_HASHES,
  VIEW_HASHES,
  parseRouteFromHash,
  parseSettingsSection,
  resolveAccessDenialMessage,
  supportView,
  type AppView,
  type SettingsSection,
} from "./app-views";

function subscribeHash(onStoreChange: () => void): () => void {
  window.addEventListener("hashchange", onStoreChange);
  window.addEventListener("popstate", onStoreChange);
  return () => {
    window.removeEventListener("hashchange", onStoreChange);
    window.removeEventListener("popstate", onStoreChange);
  };
}

function getHashSnapshot(): string {
  return window.location.hash;
}

function getServerHashSnapshot(): string {
  return "";
}

/** Aplikacja HiraHR w przeglądarce: sesja BFF w ciasteczku HttpOnly i wspólne API `/api/v1`. */
export function HiraHRApp() {
  return (
    <ThemeProvider defaultTheme={productThemes.hirahr}>
      <ToastProvider>
        <HiraHRContent />
      </ToastProvider>
    </ThemeProvider>
  );
}

function HiraHRContent() {
  const client = useMemo(() => createClient(), []);
  const hash = useSyncExternalStore(subscribeHash, getHashSnapshot, getServerHashSnapshot);

  const [me, setMe] = useState<Me | null>(null);
  const [authState, setAuthState] = useState<"loading" | "signed-out" | "signed-in" | "error">("loading");
  // Po końcu sesji operator widzi ekran bez logowania: wraca przez MonoriseAdmin, a nie przez zwykłe logowanie (ADR-0119)
  const [supportSession, setSupportSession] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [units, setUnits] = useState<Unit[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);

  const applyProfile = useCallback((profile: Me) => {
    setSupportSession(profile.support !== null);
    setMe(profile);
  }, []);

  const endSession = useCallback(() => {
    setMe(null);
    setAuthState("signed-out");
  }, []);

  const reload = useCallback(async () => {
    setAuthState("loading");
    setAuthError(null);
    try {
      applyProfile(await client.session.me());
      setAuthState("signed-in");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        endSession();
        return;
      }
      setAuthError(error instanceof Error ? error.message : "Nie udało się połączyć z serwerem HiraHR.");
      setAuthState("error");
    }
  }, [client, applyProfile, endSession]);

  const handleRefresh = useCallback(async () => {
    setActionError(null);
    try {
      applyProfile(await client.session.me());
      setRefreshKey((key) => key + 1);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        endSession();
        return;
      }
      setActionError(error instanceof Error ? error.message : "Nie udało się odświeżyć danych.");
    }
  }, [client, applyProfile, endSession]);

  useEffect(() => {
    let cancelled = false;
    const reason = new URLSearchParams(window.location.search).get("auth_error");
    client.session.me().then(
      (profile) => {
        if (cancelled) return;
        applyProfile(profile);
        setAuthState("signed-in");
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) {
          setMe(null);
          if (reason) {
            setAuthError(AUTH_ERROR_MESSAGES[reason] ?? AUTH_ERROR_MESSAGES.failed ?? "Nie udało się zalogować.");
          }
          setAuthState("signed-out");
          return;
        }
        setAuthError(error instanceof Error ? error.message : "Nie udało się połączyć z serwerem HiraHR.");
        setAuthState("error");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, applyProfile]);

  // Zgoda na dostęp serwisowy może się skończyć w trakcie oglądania. Sprawdzamy to co minutę i po powrocie do okna,
  // żeby dane firmy zniknęły z ekranu także bez kliknięcia.
  const isSupport = Boolean(me?.support);
  useEffect(() => {
    if (!isSupport) return;
    const checkSession = () => {
      client.session.me().catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) endSession();
      });
    };
    const checkWhenVisible = () => {
      if (document.visibilityState === "visible") checkSession();
    };
    const timer = window.setInterval(checkSession, 60_000);
    document.addEventListener("visibilitychange", checkWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", checkWhenVisible);
    };
  }, [client, endSession, isSupport]);

  // Nazwy jednostek do filtrów i kart (best-effort: bez nich widać same identyfikatory)
  useEffect(() => {
    if (authState !== "signed-in") return;
    let cancelled = false;
    client.units.list({ limit: 100 }).then(
      (page) => {
        if (!cancelled) setUnits(page.items);
      },
      () => {
        if (!cancelled) setUnits([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [authState, client]);

  const handleSignOut = useCallback(async () => {
    setBusy(true);
    try {
      await client.session.signOut();
      setActionError(null);
      endSession();
    } finally {
      setBusy(false);
    }
  }, [client, endSession]);

  const navigateTo = useCallback((view: AppView) => {
    const nextHash = VIEW_HASHES[view];
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }, []);

  const openSettings = useCallback((section: SettingsSection) => {
    window.location.hash = SETTINGS_HASHES[section];
  }, []);

  const dismissActionError = useCallback(() => {
    setActionError(null);
  }, []);

  const handleRefreshClick = useCallback(() => {
    void handleRefresh();
  }, [handleRefresh]);

  const handleSignOutClick = useCallback(() => {
    void handleSignOut();
  }, [handleSignOut]);

  if (authState === "loading") {
    return <LoadingView />;
  }

  if (authState === "signed-out") {
    return supportSession ? <SupportEndedView /> : <SignedOutView authError={authError} />;
  }

  if (authState === "error" || !me) {
    return <LoadErrorView error={authError} onRetry={() => void reload()} />;
  }

  const accessDenialMessage = resolveAccessDenialMessage(me.capabilities);
  if (accessDenialMessage) {
    return (
      <NoAccessView
        me={me}
        message={accessDenialMessage}
        busy={busy}
        onRetry={() => void reload()}
        onSignOut={() => void handleSignOut()}
      />
    );
  }

  const route = parseRouteFromHash(hash);
  const capabilities = me.capabilities;
  const activeView = me.support ? supportView(route.view) : route.view;

  let content: ReactNode;
  if (activeView === "settings") {
    content = (
      <SettingsView
        key={refreshKey}
        client={client}
        capabilities={capabilities}
        section={parseSettingsSection(hash, capabilities)}
        onSectionChange={openSettings}
      />
    );
  } else if (activeView === "person" && route.employeeId) {
    content = (
      <PersonView
        key={`${route.employeeId}-${refreshKey}`}
        client={client}
        employeeId={route.employeeId}
        units={units}
        isOwnProfile={route.employeeId === me.employee.id}
      />
    );
  } else if (activeView === "people" && capabilities.readEmployees) {
    content = <PeopleView key={refreshKey} client={client} units={units} canHire={capabilities.hireEmployees} />;
  } else if (activeView === "leave") {
    content = (
      <LeaveView
        key={refreshKey}
        client={client}
        employeeId={me.employee.id}
        employeeName={me.employee.fullName}
        capabilities={capabilities}
        units={units}
      />
    );
  } else if (activeView === "reports" && capabilities.readEmployees && !me.support) {
    content = <ReportsView key={refreshKey} client={client} year={route.year} units={units} />;
  } else if (activeView === "timesheets" && capabilities.exportTimesheets) {
    content = (
      <TimesheetsView key={refreshKey} client={client} month={route.month} canOpenPeople={capabilities.readEmployees} />
    );
  } else if (activeView === "labor-costs" && capabilities.manageLaborCosts) {
    content = (
      <LaborCostsView
        key={refreshKey}
        client={client}
        month={route.month}
        canOpenPeople={capabilities.readEmployees}
        canReadSensitive={capabilities.readSensitive}
      />
    );
  } else {
    content = (
      <PersonView key={`me-${refreshKey}`} client={client} employeeId={me.employee.id} units={units} isOwnProfile />
    );
  }

  return (
    <HiraHRShell
      organizationName={me.organization.name}
      personName={me.employee.fullName}
      email={me.account.email}
      apps={me.apps}
      support={me.support}
      capabilities={capabilities}
      view={activeView}
      busy={busy}
      actionError={actionError}
      onDismissActionError={dismissActionError}
      onNavigate={navigateTo}
      onOpenSettings={openSettings}
      onRefresh={handleRefreshClick}
      onSignOut={handleSignOutClick}
    >
      {content}
    </HiraHRShell>
  );
}
