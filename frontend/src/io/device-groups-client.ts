import type { TrackFx } from "../engine/document";

/** v2.42.0: a saved device group: a named set of audio effects (racks among them), dropped onto a track as one step. */
export interface DeviceGroup {
  name: string;
  fx: TrackFx[];
}

export async function loadDeviceGroups(): Promise<DeviceGroup[]> {
  const res = await fetch("/api/device-groups");
  if (!res.ok) throw new Error(`the engine answered ${res.status}`);
  return (await res.json()) as DeviceGroup[];
}

export async function saveDeviceGroups(groups: DeviceGroup[]): Promise<DeviceGroup[]> {
  const res = await fetch("/api/device-groups", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(groups) });
  const body = (await res.json().catch(() => ({}))) as { detail?: unknown };
  if (!res.ok) throw new Error(typeof body.detail === "string" ? body.detail : `the engine answered ${res.status}`);
  return body as unknown as DeviceGroup[];
}
