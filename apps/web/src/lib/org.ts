/**
 * The organization the user is working in. Remembered per browser; the
 * session hook validates it against the user's memberships.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";

interface OrgState {
  orgId: string | null;
  setOrgId: (orgId: string | null) => void;
}

export const useOrg = create<OrgState>()(
  persist((set) => ({ orgId: null, setOrgId: (orgId) => set({ orgId }) }), {
    name: "tesseract.org",
  }),
);

/** UI preferences that survive reloads. */
interface PrefsState {
  sidebarCollapsed: boolean;
  density: "comfortable" | "compact";
  toggleSidebar: () => void;
  setDensity: (density: PrefsState["density"]) => void;
}

export const usePrefs = create<PrefsState>()(
  persist(
    (set) => ({
      sidebarCollapsed: false,
      density: "comfortable",
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      setDensity: (density) => set({ density }),
    }),
    { name: "tesseract.prefs" },
  ),
);
