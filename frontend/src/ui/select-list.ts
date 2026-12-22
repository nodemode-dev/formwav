import { nextByLetter, typedWord } from "./menu-fit";

const SEARCH_FROM = 16;
const PAD = 4;
const TICK = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>`;

let pop: HTMLElement | null = null;
let list: HTMLElement;
let search: HTMLInputElement;
let owner: HTMLSelectElement | null = null;
let rows: HTMLButtonElement[] = [];
let picked = -1;
const typed = typedWord();

const ours = (el: EventTarget | null): el is HTMLSelectElement => el instanceof HTMLSelectElement && !el.multiple && el.size <= 1 && !el.disabled && !el.hasAttribute("data-native");
const visible = () => rows.filter((r) => !r.hidden && !r.disabled);

function mark(row: HTMLButtonElement | undefined): void {
  const at = row ? rows.indexOf(row) : -1;
  if (at === picked) return;
  rows[picked]?.classList.remove("is-picked");
  picked = at;
  row?.classList.add("is-picked");
  row?.scrollIntoView({ block: "nearest" });
}

export function closeSelect(refocus = false): void {
  if (!pop || !owner) return;
  const from = owner;
  owner = null;
  if (pop.isConnected && pop.matches(":popover-open")) pop.hidePopover();
  from.removeAttribute("data-list-open");
  if (refocus) from.focus({ preventScroll: true });
}

function choose(row: HTMLButtonElement | undefined): void {
  const select = owner;
  if (!select || !row) return;
  const index = Number(row.dataset.index);
  closeSelect(true);
  if (select.selectedIndex === index) return;
  select.selectedIndex = index;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function build(): HTMLElement {
  const el = document.createElement("div");
  el.className = "fw-select-list";
  el.setAttribute("popover", "manual");
  el.setAttribute("role", "listbox");
  el.innerHTML = `<input class="fw-select-search" type="search" placeholder="Search" aria-label="Search" autocomplete="off" spellcheck="false"><div class="fw-select-rows"></div>`;
  search = el.querySelector("input") as HTMLInputElement;
  list = el.querySelector(".fw-select-rows") as HTMLElement;
  el.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (e.target !== search) e.preventDefault();
  });
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    choose((e.target as HTMLElement).closest<HTMLButtonElement>(".fw-select-row") ?? undefined);
  });
  el.addEventListener("pointermove", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLButtonElement>(".fw-select-row");
    if (row && !row.disabled) mark(row);
  });
  search.addEventListener("input", (e) => {
    e.stopPropagation();
    const word = search.value.trim().toLowerCase();
    for (const r of rows) r.hidden = !!word && !(r.textContent ?? "").toLowerCase().includes(word);
    for (const h of list.querySelectorAll<HTMLElement>(".fw-select-head")) h.hidden = !!word;
    mark(visible()[0]);
  });
  return el;
}

function fill(select: HTMLSelectElement): void {
  rows = [];
  picked = -1;
  const out: HTMLElement[] = [];
  let group: Element | null = null;
  [...select.options].forEach((o, index) => {
    if (o.hidden) return;
    const parent = o.parentElement instanceof HTMLOptGroupElement ? o.parentElement : null;
    if (parent !== group && parent) out.push(Object.assign(document.createElement("div"), { className: "fw-select-head", textContent: parent.label }));
    group = parent;
    const row = document.createElement("button");
    row.type = "button";
    row.tabIndex = -1;
    row.className = "fw-select-row";
    row.dataset.index = String(index);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(index === select.selectedIndex));
    row.disabled = o.disabled || !!parent?.disabled;
    if (o.title) row.title = o.title;
    const label = document.createElement("span");
    label.textContent = o.label || o.textContent;
    row.append(label);
    row.insertAdjacentHTML("beforeend", TICK);
    rows.push(row);
    out.push(row);
  });
  list.replaceChildren(...out);
}

export function openSelect(select: HTMLSelectElement): void {
  if (!ours(select)) return;
  closeSelect();
  pop ??= build();
  owner = select;
  const within = select.closest<HTMLElement>("dialog, [popover]") ?? document.getElementById("overlay-root") ?? document.body;
  if (pop.parentElement !== within) within.append(pop);
  pop.translate = select.translate;
  pop.setAttribute("aria-label", select.getAttribute("aria-label") ?? "");
  fill(select);
  search.value = "";
  search.hidden = rows.length < SEARCH_FROM;
  pop.style.visibility = "hidden";
  pop.showPopover();
  const zoom = (pop as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
  const r = select.getBoundingClientRect();
  pop.style.minInlineSize = `${Math.round(r.width / zoom)}px`;
  const box = pop.getBoundingClientRect();
  const left = Math.max(PAD, Math.min(r.left, window.innerWidth - box.width - PAD));
  const below = r.bottom + PAD + box.height <= window.innerHeight - PAD;
  const top = below ? r.bottom + PAD : Math.max(PAD, r.top - PAD - box.height);
  pop.style.left = `${Math.round(left / zoom)}px`;
  pop.style.top = `${Math.round(top / zoom)}px`;
  select.setAttribute("data-list-open", "");
  pop.style.visibility = "";
  mark(rows.find((row) => Number(row.dataset.index) === select.selectedIndex));
  if (!search.hidden) search.focus({ preventScroll: true });
  else select.focus({ preventScroll: true });
}

export function mountSelectLists(): void {
  if (typeof HTMLElement.prototype.showPopover !== "function" || window.matchMedia("(pointer: coarse)").matches) return;
  document.addEventListener(
    "mousedown",
    (e) => {
      const select = e.target instanceof Element ? e.target.closest("select") : null;
      if (e.button !== 0 || !ours(select)) return;
      e.preventDefault();
      if (owner === select) closeSelect(true);
      else openSelect(select);
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    (e) => {
      const at = e.target as Node;
      if (owner && !pop?.contains(at) && !owner.contains(at)) closeSelect();
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (e) => {
      const stop = () => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      if (!owner) {
        if (ours(e.target) && !e.ctrlKey && !e.metaKey && (e.key === " " || e.key === "F4" || (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")))) {
          stop();
          openSelect(e.target);
        }
        return;
      }
      const now = visible();
      const at = now.indexOf(rows[picked]);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        stop();
        mark(now[(at + (e.key === "ArrowDown" ? 1 : at < 0 ? now.length : now.length - 1)) % now.length]);
      } else if (e.key === "Enter" || (e.key === " " && e.target !== search)) {
        stop();
        choose(rows[picked]);
      } else if (e.key === "Escape") {
        stop();
        closeSelect(true);
      } else if (e.key === "Tab") closeSelect(true);
      else if (e.target !== search) {
        if (e.key === "Home" || e.key === "End") {
          stop();
          mark(now[e.key === "Home" ? 0 : now.length - 1]);
        } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          stop();
          mark((nextByLetter(now, at, typed(e.key)) as HTMLButtonElement | null) ?? undefined);
        }
      } else e.stopPropagation();
    },
    true,
  );
  document.addEventListener("keydown", (e) => {
    if (owner || e.defaultPrevented || e.key !== "Enter" || e.ctrlKey || e.metaKey || !ours(e.target)) return;
    e.preventDefault();
    openSelect(e.target);
  });
  window.addEventListener("blur", () => closeSelect());
  window.addEventListener("resize", () => closeSelect());
  document.addEventListener(
    "scroll",
    (e) => {
      if (owner && !(e.target instanceof Node && pop?.contains(e.target))) closeSelect();
    },
    true,
  );
}
