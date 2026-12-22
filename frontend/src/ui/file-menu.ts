import { writeKeys } from "./key-words";
import { barFloor, longMenu, MENU_PAD, menuCap } from "./menu-fit";

/**
 * The title bar's File menu (Save, Open, Import). The items are the same buttons the projects and import modules bind
 * by data-action, moved into the menu, so their handlers are untouched; this module only opens and closes it: a click
 * on File toggles it, arrow keys move between items, Escape or a click outside closes it, and choosing an item closes
 * it after the item's own handler has run (so a dialog positioned from the item still sees it in place).
 */
export function mountFileMenu(host: HTMLElement): void {
  for (const root of host.querySelectorAll<HTMLElement>(".fw-menu")) mountMenu(root);
}

export interface BarMenu {
  button: HTMLButtonElement;
  pop: HTMLElement;
  items: () => HTMLButtonElement[];
  isOpen: () => boolean;
  open: (focusFirst?: boolean) => void;
  close: () => void;
}

export const barMenus = new WeakMap<Element, BarMenu>();

/** One menu of the menu bar (File, Edit, View, Transport, Settings) or of a panel (the editor's More). */
export function mountMenu(root: HTMLElement): void {
  const button = root?.querySelector<HTMLButtonElement>(".fw-menu-btn");
  const pop = root?.querySelector<HTMLElement>(".fw-menu-pop");
  if (!root || !button || !pop) return;
  const items = () => [...pop.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')].filter((el) => el.offsetParent !== null);
  const { rows, pill, showMore } = longMenu(pop);
  const adopt = () => {
    const kids = [...pop.childNodes].filter((n) => n !== rows && n !== pill);
    const placed = rows.parentNode === pop && pill.parentNode === pop;
    if (placed && !kids.length) return;
    if (rows.parentNode !== pop) rows.replaceChildren(...kids);
    else {
      const after = kids.findIndex((n) => rows.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING);
      rows.prepend(...(after < 0 ? kids : kids.slice(0, after)));
      if (after >= 0) rows.append(...kids.slice(after));
    }
    if (!placed) pop.append(rows, pill);
    if (!pop.hidden) showMore();
  };
  new MutationObserver(adopt).observe(pop, { childList: true });
  new MutationObserver(() => {
    if (!pop.hidden) showMore();
  }).observe(rows, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  const fit = () => {
    const r = pop.getBoundingClientRect();
    const room = r.top >= button.getBoundingClientRect().bottom ? window.innerHeight - r.top - MENU_PAD : r.bottom - barFloor();
    pop.style.maxHeight = `${menuCap(room)}px`;
  };
  const setOpen = (open: boolean, focusFirst = false) => {
    if (pop.hidden === !open) {
      if (open && focusFirst) items()[0]?.focus();
      return;
    }
    const inside = pop.contains(document.activeElement);
    if (open) {
      writeKeys(pop);
      pop.style.visibility = "hidden";
      pop.hidden = false;
      rows.scrollTop = 0;
      fit();
      showMore(true);
      pop.style.visibility = "";
    } else pop.hidden = true;
    button.setAttribute("aria-expanded", String(open));
    if (open && focusFirst) items()[0]?.focus();
    if (!open) root.dispatchEvent(new CustomEvent("fw-menu-closed", { bubbles: true, detail: inside }));
  };
  barMenus.set(root, { button, pop, items, isOpen: () => !pop.hidden, open: (focusFirst = false) => setOpen(true, focusFirst), close: () => setOpen(false) });
  button.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setOpen(!!pop.hidden);
  });
  button.addEventListener("click", (e) => {
    if (e.detail === 0) setOpen(!!pop.hidden);
  });
  button.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true, true);
    }
  });
  pop.addEventListener("click", (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[role^="menuitem"]');
    if (!item) return;
    if (item.dataset.proxy) document.querySelector<HTMLElement>(item.dataset.proxy)?.click();
    window.setTimeout(() => setOpen(false), 0);
  });
  pop.addEventListener("keydown", (e) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(at + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    } else if (e.key === "Escape") {
      setOpen(false);
      button.focus();
    }
  });
  document.addEventListener("pointerdown", (e) => {
    if (!pop.hidden && !root.contains(e.target as Node)) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.hidden) setOpen(false);
  });
  window.addEventListener("resize", () => {
    if (!pop.hidden) {
      fit();
      showMore();
    }
  });
}
