import { barMenus, type BarMenu } from "./file-menu";
import { nextByLetter, typedWord } from "./menu-fit";

const TAKEN = new Set(["r", "h", "t"]);
const isMac = /Mac/.test(navigator.platform);

export function mountMenuBar(host: HTMLElement): void {
  const root = document.documentElement;
  const typed = typedWord();
  let altLone = false;
  let returnTo: HTMLElement | null = null;
  let barBack: HTMLElement | null = null;

  const shown = (): BarMenu[] => [...host.querySelectorAll<HTMLElement>(".fw-topbar .fw-menu")].map((el) => barMenus.get(el)).filter((m): m is BarMenu => !!m && m.button.offsetParent !== null);
  const letter = (m: BarMenu): string => (m.button.textContent ?? "").trim().charAt(0).toLowerCase();
  const openOne = (): BarMenu | undefined => shown().find((m) => m.isOpen());
  const blocked = (): boolean => !!document.querySelector("dialog[open]");
  const inMenu = (el: Element | null): boolean => !!el?.closest(".fw-topbar .fw-menu-pop");
  const lines = (on: boolean) => {
    if (on) for (const m of shown()) m.button.toggleAttribute("data-letter-taken", TAKEN.has(letter(m)));
    root.classList.toggle("is-menu-mnemonics", on);
  };

  const open = (m: BarMenu, keyboard = false) => {
    const from = document.activeElement;
    const keep = returnTo;
    for (const other of shown()) if (other !== m && other.isOpen()) other.close();
    returnTo = keep ?? (keyboard && from instanceof HTMLElement && !inMenu(from) && from !== document.body ? from : null);
    m.open(keyboard);
  };
  const close = () => openOne()?.close();
  const leaveBar = () => {
    const back = barBack;
    barBack = null;
    if (back?.isConnected) back.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
  };

  host.addEventListener("fw-menu-closed", (e) => {
    const inside = (e as CustomEvent<boolean>).detail;
    window.setTimeout(() => {
      if (openOne()) return;
      const back = returnTo;
      returnTo = null;
      if (inside && back?.isConnected && (document.activeElement === document.body || inMenu(document.activeElement))) back.focus();
    }, 0);
  });
  host.querySelector(".fw-topbar")?.addEventListener("pointerover", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".fw-menu-btn")?.closest<HTMLElement>(".fw-menu");
    const m = el ? barMenus.get(el) : undefined;
    const now = openOne();
    if (m && now && now !== m) open(m);
  });
  window.addEventListener("blur", () => {
    altLone = false;
    lines(false);
    if (!(document.activeElement instanceof HTMLSelectElement && inMenu(document.activeElement))) close();
  });
  window.addEventListener("resize", close);
  document.addEventListener("pointerdown", () => (altLone = false), true);
  document.addEventListener(
    "keyup",
    (e) => {
      if (e.key !== "Alt") return;
      lines(false);
      if (!altLone) return;
      altLone = false;
      const bar = shown();
      if (!bar.length || openOne() || blocked()) return;
      e.preventDefault();
      const from = document.activeElement;
      if (from instanceof HTMLElement && from !== document.body && !bar.some((m) => m.button === from)) barBack = from;
      bar[0].button.focus();
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.(".xterm")) return;
      const stop = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      const now = openOne();
      if (e.key === "Alt") {
        if (!e.repeat && !isMac && !now && !blocked() && !e.ctrlKey && !e.metaKey && !e.shiftKey && shown().length) {
          altLone = true;
          lines(true);
        }
        return;
      }
      altLone = false;
      if (!now) {
        if (blocked() || e.ctrlKey || e.metaKey) return;
        const bar = shown();
        if (!bar.length) return;
        const at = bar.findIndex((m) => m.button === document.activeElement);
        if (at >= 0 && !e.altKey && !e.shiftKey) {
          const focus = (i: number) => bar[(i + bar.length) % bar.length].button.focus();
          if (e.key === "ArrowRight") return stop(), focus(at + 1);
          if (e.key === "ArrowLeft") return stop(), focus(at - 1);
          if (e.key === "Home") return stop(), focus(0);
          if (e.key === "End") return stop(), focus(-1);
          if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) return stop(), open(bar[at], true);
          if (e.key === "Escape") return stop(), leaveBar();
          if (e.key.length === 1 && /\S/.test(e.key)) {
            const hit = bar.find((m) => letter(m) === e.key.toLowerCase());
            if (hit) {
              stop();
              open(hit, true);
            }
            return;
          }
        }
        if (e.key === "F10" && !e.altKey && !e.shiftKey) return stop(), open(bar[0], true);
        if (!e.altKey || e.shiftKey || isMac || !/^Key[A-Z]$/.test(e.code)) return;
        const want = e.code.slice(3).toLowerCase();
        const hit = TAKEN.has(want) ? undefined : bar.find((m) => letter(m) === want);
        if (hit) {
          stop();
          open(hit, true);
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const row = document.activeElement as HTMLElement | null;
      if (e.key !== "Escape" && row && now.pop.contains(row) && row.matches("select, input, textarea")) return;
      const items = now.items();
      const at = items.findIndex((n) => n === row);
      const go = (i: number) => items[(i + items.length) % items.length]?.focus();
      const across = (by: number) => {
        const bar = shown();
        open(bar[(bar.indexOf(now) + by + bar.length) % bar.length], true);
      };
      if (e.key === "ArrowDown") return stop(), go(at + 1);
      if (e.key === "ArrowUp") return stop(), go(at < 0 ? -1 : at - 1);
      if (e.key === "Home") return stop(), go(0);
      if (e.key === "End") return stop(), go(-1);
      if (e.key === "ArrowRight") return stop(), across(1);
      if (e.key === "ArrowLeft") return stop(), across(-1);
      if ((e.key === "Enter" || e.key === " ") && at >= 0) return stop(), items[at].click();
      if (e.key === "Escape" || e.key === "Tab") {
        const back = returnTo;
        stop();
        now.close();
        if (!back) now.button.focus();
        return;
      }
      if (e.key.length === 1 && /\S/.test(e.key) && !e.shiftKey) {
        stop();
        nextByLetter(items, at, typed(e.key))?.focus();
      }
    },
    true,
  );
}
