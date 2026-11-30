/**
 * The title bar's File menu (Save, Open, Import). The items are the same buttons the projects and import modules bind
 * by data-action, moved into the menu, so their handlers are untouched; this module only opens and closes it: a click
 * on File toggles it, arrow keys move between items, Escape or a click outside closes it, and choosing an item closes
 * it after the item's own handler has run (so a dialog positioned from the item still sees it in place).
 */
export function mountFileMenu(host: HTMLElement): void {
  for (const root of host.querySelectorAll<HTMLElement>(".fw-menu")) mountMenu(root);
}

const MENU_SHARE = 0.75, MENU_PAD = 4;
const barFloor = (): number => {
  const r = document.querySelector(".fw-topbar")?.getBoundingClientRect();
  return r && r.height > 0 ? r.bottom + MENU_PAD : MENU_PAD;
};

/** One menu of the menu bar (File, Edit, View, Transport, Settings) or of a panel (the editor's More). */
export function mountMenu(root: HTMLElement): void {
  const button = root?.querySelector<HTMLButtonElement>(".fw-menu-btn");
  const pop = root?.querySelector<HTMLElement>(".fw-menu-pop");
  if (!root || !button || !pop) return;
  const items = () => [...pop.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')];
  const rows = document.createElement("div");
  rows.className = "fw-menu-list";
  rows.setAttribute("role", "none");
  const pill = document.createElement("div");
  pill.className = "fw-menu-more";
  pill.setAttribute("aria-hidden", "true");
  pill.innerHTML = `<svg viewBox="0 0 12 8"><path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  rows.append(...pop.childNodes);
  pop.append(rows, pill);
  const showMore = (instant = false) => {
    const more = !pop.hidden && rows.scrollHeight - rows.clientHeight - rows.scrollTop > 1;
    if (instant) pop.classList.add("fw-no-fade");
    pop.classList.toggle("fw-has-more", more);
    if (instant) {
      void getComputedStyle(pill).opacity;
      pop.classList.remove("fw-no-fade");
    }
  };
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
  rows.addEventListener("scroll", () => showMore(), { passive: true });
  const fit = () => {
    const r = pop.getBoundingClientRect();
    const room = r.top >= button.getBoundingClientRect().bottom ? window.innerHeight - r.top - MENU_PAD : r.bottom - barFloor();
    pop.style.maxHeight = `${Math.max(0, Math.min(Math.floor(window.innerHeight * MENU_SHARE), Math.floor(room)))}px`;
  };
  const setOpen = (open: boolean, focusFirst = false) => {
    if (pop.hidden === !open) return;
    if (open) {
      pop.style.visibility = "hidden";
      pop.hidden = false;
      rows.scrollTop = 0;
      fit();
      showMore(true);
      pop.style.visibility = "";
    } else pop.hidden = true;
    button.setAttribute("aria-expanded", String(open));
    if (open && focusFirst) items()[0]?.focus();
  };
  button.addEventListener("click", () => setOpen(button.getAttribute("aria-expanded") !== "true"));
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
