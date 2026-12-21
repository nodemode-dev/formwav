export const DOCK_KEY = "formwav.dock";
const ROUTE = "/api/settings/dock-tour";
let seen: boolean | null = null;

const local = (): Record<string, unknown> => {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(DOCK_KEY) ?? "null");
    return kept && typeof kept === "object" ? (kept as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export function setDockTourSeen(on: boolean): Promise<unknown> {
  seen = on;
  if (!on) {
    const { seen: _old, ...rest } = local();
    try {
      localStorage.setItem(DOCK_KEY, JSON.stringify(rest));
    } catch {
      seen = false;
    }
  }
  return fetch(ROUTE, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seen: on }) }).catch(() => undefined);
}

export async function loadDockTour(): Promise<void> {
  try {
    const res = await fetch(ROUTE);
    if (!res.ok) return;
    const kept = ((await res.json()) as { seen?: boolean }).seen === true;
    if (!kept && local().seen === true) await setDockTourSeen(true);
    else seen = kept;
  } catch {
    return;
  }
}

export function startDockTour(): boolean {
  if (seen !== false) return false;
  void setDockTourSeen(true);
  return true;
}
