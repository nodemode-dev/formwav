import type { Engine } from "../engine";
import { PALETTE } from "../engine/document";
import { setText } from "../vendor/nodemode/dom-stable";

/**
 * Issue #48: a right-click never shows the web view's own Back, Forward, Stop and Reload menu, which reloading the
 * page through would drop unsaved work; text fields keep their Cut, Copy and Paste. A track's head (or its empty lane)
 * opens the track menu: rename, colour, mute, solo, arm, duplicate, insert a track above, delete, move up or down and
 * the lane height. The menu is one element made once in the overlay root; each opening patches its states in place.
 */

const HEIGHTS = [
  ["small", "Small"],
  ["medium", "Medium"],
  ["large", "Large"],
  ["jumbo", "Jumbo"],
] as const;

const textField = (el: Element | null): boolean =>
  !!el && (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(range|checkbox|radio|button|submit|reset|file|color)$/.test(el.type)) || (el as HTMLElement).isContentEditable);

export function mountContextMenu(host: HTMLElement, engine: Engine): void {
  const menu = document.createElement("div");
  menu.className = "cv-menu fw-ctx-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Track");
  menu.hidden = true;
  const item = (act: string, label: string, checkable = false) => `<button class="fw-ibtn" type="button" role="${checkable ? "menuitemcheckbox" : "menuitem"}" data-act="${act}"${checkable ? ' aria-checked="false"' : ""}><span>${label}</span></button>`;
  menu.innerHTML =
    `<div class="fw-ctx-title" translate="no"></div>` +
    item("rename", "Rename...") +
    `<div class="fw-ctx-row" role="group" aria-label="Colour">${PALETTE.map((c) => `<button type="button" class="fw-ctx-swatch" role="menuitemradio" aria-checked="false" data-color="${c}" style="--swatch: var(--fw-color-${c})" aria-label="${c[0].toUpperCase()}${c.slice(1)}" title="${c[0].toUpperCase()}${c.slice(1)}"></button>`).join("")}</div>` +
    `<div class="fw-ctx-sep" role="separator"></div>` +
    item("mute", "Mute", true) +
    item("solo", "Solo", true) +
    item("arm", "Arm for recording", true) +
    `<div class="fw-ctx-sep" role="separator"></div>` +
    item("duplicate", "Duplicate track") +
    item("insert", "Insert track above") +
    item("delete", "Delete track") +
    item("up", "Move up") +
    item("down", "Move down") +
    `<div class="fw-ctx-sep" role="separator"></div>` +
    `<div class="fw-ctx-row" role="group" aria-label="Height"><span class="fw-ctx-label">Height</span>${HEIGHTS.map(([h, l]) => `<button type="button" class="fw-ctx-chip" role="menuitemradio" aria-checked="false" data-height="${h}">${l}</button>`).join("")}</div>`;
  (document.getElementById("overlay-root") ?? document.body).append(menu);

  let trackId = "";
  const close = () => {
    if (menu.hidden) return;
    menu.hidden = true;
    trackId = "";
  };
  const laneOf = (id: string) => host.querySelector<HTMLElement>(`.fw-lane[data-key="${id}"]`);
  const check = (el: Element | null, on: boolean) => {
    const v = String(on);
    if (el && el.getAttribute("aria-checked") !== v) el.setAttribute("aria-checked", v);
  };
  const open = (id: string, x: number, y: number) => {
    const doc = engine.get("document");
    const index = doc.tracks.findIndex((t) => t.id === id);
    const track = doc.tracks[index];
    if (!track) return;
    trackId = id;
    setText(menu.querySelector(".fw-ctx-title"), track.name);
    check(menu.querySelector('[data-act="mute"]'), track.mute);
    check(menu.querySelector('[data-act="solo"]'), track.solo);
    check(menu.querySelector('[data-act="arm"]'), laneOf(id)?.querySelector(".fw-arm")?.getAttribute("aria-pressed") === "true");
    for (const s of menu.querySelectorAll<HTMLElement>("[data-color]")) check(s, s.dataset.color === track.color);
    for (const c of menu.querySelectorAll<HTMLElement>("[data-height]")) check(c, c.dataset.height === (track.height ?? "medium"));
    const up = menu.querySelector<HTMLButtonElement>('[data-act="up"]');
    const down = menu.querySelector<HTMLButtonElement>('[data-act="down"]');
    if (up && up.disabled !== index <= 0) up.disabled = index <= 0;
    if (down && down.disabled !== index >= doc.tracks.length - 1) down.disabled = index >= doc.tracks.length - 1;
    menu.hidden = false;
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    menu.style.transform = `translate(${Math.round(Math.max(4, Math.min(x, window.innerWidth - w - 4)))}px, ${Math.round(Math.max(4, Math.min(y, window.innerHeight - h - 4)))}px)`;
    menu.querySelector<HTMLElement>('[data-act="rename"]')?.focus();
  };

  window.addEventListener(
    "contextmenu",
    (e) => {
      const target = e.target as HTMLElement;
      if (textField(target)) return;
      e.preventDefault();
      if (menu.contains(target)) return;
      const lane = target.closest<HTMLElement>(".fw-lane");
      const onHead = !!target.closest(".fw-lane-head") || (!!target.closest(".fw-lane-body") && !target.closest(".fw-clip"));
      if (lane?.dataset.key && onHead && host.contains(lane)) open(lane.dataset.key, e.clientX, e.clientY);
      else close();
    },
    true,
  );
  window.addEventListener("pointerdown", (e) => {
    if (!menu.hidden && !menu.contains(e.target as Node)) close();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      e.preventDefault();
      close();
    }
  });
  window.addEventListener("blur", close);
  window.addEventListener("resize", close, { passive: true });

  menu.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act], [data-color], [data-height]");
    if (!el || !trackId) return;
    const id = trackId;
    const doc = engine.get("document");
    const index = doc.tracks.findIndex((t) => t.id === id);
    const track = doc.tracks[index];
    if (!track) return close();
    if (el.dataset.color) {
      engine.dispatch({ type: "set-track-color", trackId: id, color: el.dataset.color });
      return close();
    }
    if (el.dataset.height) {
      engine.dispatch({ type: "set-track-height", trackId: id, height: el.dataset.height as (typeof HEIGHTS)[number][0] });
      return close();
    }
    close();
    switch (el.dataset.act) {
      case "rename":
        host.dispatchEvent(
          new CustomEvent("fw-ask", {
            detail: {
              title: "Rename track",
              note: "The track's name, as the lanes, the mixer and exports show it.",
              fields: [{ key: "name", label: "Name", value: track.name, text: true }],
              ok: "Rename",
              done: (v: Record<string, unknown> | null) => {
                const name = String(v?.name ?? "").trim();
                if (v && name && name !== track.name) engine.dispatch({ type: "rename-track", trackId: id, name });
              },
            },
          }),
        );
        break;
      case "mute":
        engine.dispatch({ type: "set-track-mute", trackId: id, mute: !track.mute });
        break;
      case "solo":
        engine.dispatch({ type: "set-track-solo", trackId: id, solo: !track.solo });
        break;
      case "arm":
        laneOf(id)?.querySelector<HTMLButtonElement>(".fw-arm")?.click();
        break;
      case "duplicate":
        engine.dispatch({ type: "duplicate-track", trackId: id });
        break;
      case "insert": {
        engine.dispatch({ type: "add-track", channels: track.channels });
        const added = engine.get("document").tracks.at(-1);
        if (added && added.id !== id) engine.dispatch({ type: "move-track", trackId: added.id, to: index });
        break;
      }
      case "delete":
        engine.dispatch({ type: "remove-track", trackId: id });
        break;
      case "up":
        if (index > 0) engine.dispatch({ type: "move-track", trackId: id, to: index - 1 });
        break;
      case "down":
        if (index < doc.tracks.length - 1) engine.dispatch({ type: "move-track", trackId: id, to: index + 1 });
        break;
    }
  });
}
