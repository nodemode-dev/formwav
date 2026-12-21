export const MENU_PAD = 4;
const MENU_SHARE = 0.75;
const PILL = `<svg viewBox="0 0 12 8"><path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export const menuCap = (room: number): number => Math.max(0, Math.min(Math.floor(window.innerHeight * MENU_SHARE), Math.floor(room)));

export const barFloor = (): number => {
  const r = document.querySelector(".fw-topbar")?.getBoundingClientRect();
  return r && r.height > 0 ? r.bottom + MENU_PAD : MENU_PAD;
};

export interface LongMenu {
  rows: HTMLElement;
  pill: HTMLElement;
  showMore: (instant?: boolean) => void;
}

export function longMenu(pop: HTMLElement): LongMenu {
  const rows = document.createElement("div");
  rows.className = "fw-menu-list";
  rows.setAttribute("role", "none");
  const pill = document.createElement("div");
  pill.className = "fw-menu-more";
  pill.setAttribute("aria-hidden", "true");
  pill.innerHTML = PILL;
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
  rows.addEventListener("scroll", () => showMore(), { passive: true });
  return { rows, pill, showMore };
}

export function nextByLetter(list: HTMLElement[], at: number, word: string): HTMLElement | null {
  const from = word.length === 1 ? at + 1 : Math.max(0, at);
  for (let k = 0; k < list.length; k++) {
    const el = list[(from + k) % list.length];
    if ((el.textContent ?? "").trim().toLowerCase().startsWith(word)) return el;
  }
  return null;
}

export function typedWord(): (key: string) => string {
  let word = "";
  let at = 0;
  return (key) => {
    const now = performance.now();
    word = now - at < 700 ? word + key.toLowerCase() : key.toLowerCase();
    at = now;
    return word;
  };
}
