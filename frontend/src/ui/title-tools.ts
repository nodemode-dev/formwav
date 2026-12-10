import { icon } from "../vendor/formvis/icons";
import { DEFAULT_THEME, isLight, readChoice, setTheme } from "./themes";

const DARK_KEY = "formwav.darkTheme";

/**
 * The title bar's tools, as the form family has them (formvis titlebar-tools): a theme toggle between the light theme
 * and the dark theme last used (kept under formwav.darkTheme, FORM-DARK at first), its icon the theme it switches
 * to, and a button that opens the command palette (fw-palette, the same as Cmd or Ctrl K). Both buttons are in the
 * page from the first frame; only the toggle's icon and words change, in place.
 */
export function mountTitleTools(host: HTMLElement): void {
  const toggle = host.querySelector<HTMLButtonElement>('[data-action="theme-toggle"]');
  const search = host.querySelector<HTMLButtonElement>('[data-action="search-commands"]');
  if (search && !search.firstElementChild) search.innerHTML = icon("search", 15);
  const gear = host.querySelector<HTMLButtonElement>('.fw-title-tools [data-action="settings"]');
  if (gear && !gear.firstElementChild) gear.innerHTML = icon("settings", 15);
  gear?.addEventListener("click", () => host.dispatchEvent(new CustomEvent("fw-preferences")));
  let shown = "";
  const paint = () => {
    if (!toggle) return;
    const light = isLight(readChoice().theme);
    const want = light ? "dark" : "light";
    if (shown === want) return;
    shown = want;
    toggle.innerHTML = icon(light ? "moon" : "sun", 15);
    const words = light ? "Switch to a dark theme" : "Switch to a light theme";
    toggle.title = words;
    toggle.setAttribute("aria-label", words);
  };
  toggle?.addEventListener("click", () => {
    const now = readChoice().theme;
    if (isLight(now)) {
      let dark = DEFAULT_THEME;
      try {
        dark = localStorage.getItem(DARK_KEY) || dark;
      } catch {
        /* storage blocked: the default dark theme */
      }
      setTheme(dark);
    } else {
      try {
        localStorage.setItem(DARK_KEY, now);
      } catch {
        /* storage blocked: the toggle still works this visit */
      }
      setTheme("light");
    }
  });
  search?.addEventListener("click", () => host.dispatchEvent(new CustomEvent("fw-palette")));
  document.addEventListener("nm:ui-settings-changed", paint);
  paint();
}
