"use client";

import type { Capabilities, HiraHRClient } from "@hirahr/client";
import { SettingsLayout, type SettingsNavItem } from "@monorise-team/ui";
import { Briefcase, Coins, Palette } from "lucide-react";
import { AppearanceView } from "../AppearanceView";
import { SETTINGS_HASHES, visibleSettingsSections, type SettingsSection } from "../app-views";
import { LaborCostSettingsSection } from "./LaborCostSettingsSection";
import { PositionsView } from "./PositionsView";

const SECTION_ITEMS: Record<SettingsSection, Omit<SettingsNavItem, "id" | "href">> = {
  appearance: {
    label: "Wygląd",
    icon: <Palette aria-hidden />,
    description: "Tylko dla Ciebie, w tej przeglądarce. Zmiany działają od razu.",
  },
  positions: {
    label: "Stanowiska",
    icon: <Briefcase aria-hidden />,
    description:
      "Dla całej firmy. Stanowiska wybiera się przy umowach. Nieużywane zarchiwizuj: znikną z wyboru, a stare umowy je zachowają.",
  },
  "labor-costs": {
    label: "Koszty pracy",
    icon: <Coins aria-hidden />,
    description: "Dla całej firmy. Narzuty pracodawcy, którymi HiraHR liczy szacunkowy koszt pracy.",
  },
};

/** Zakładka „Ustawienia”: ten sam układ i kolejność sekcji co w pozostałych aplikacjach Monorise. */
export function SettingsView({
  client,
  capabilities,
  section,
  onSectionChange,
}: {
  client: HiraHRClient;
  capabilities: Pick<Capabilities, "manageSettings" | "manageLaborCosts" | "readSensitive">;
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
}) {
  return (
    <SettingsLayout
      surface="none"
      items={visibleSettingsSections(capabilities).map((id) => ({
        id,
        href: SETTINGS_HASHES[id],
        ...SECTION_ITEMS[id],
      }))}
      activeId={section}
      onActiveChange={(id) => onSectionChange(id as SettingsSection)}
    >
      {section === "positions" ? (
        <PositionsView client={client} />
      ) : section === "labor-costs" ? (
        <LaborCostSettingsSection client={client} canEdit={capabilities.readSensitive} />
      ) : (
        <AppearanceView />
      )}
    </SettingsLayout>
  );
}
