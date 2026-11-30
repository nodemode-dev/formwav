/**
 * Preferences > About: the third-party notices. THIRD-PARTY-NOTICES.txt (about 1.7 MB, written by scripts/notices.py)
 * is fetched from the engine (`GET /api/notices`) the first time the disclosure opens, not with Preferences. The text
 * box has a fixed height from the start and scrolls inside itself, and the status line above it keeps its place when
 * the text arrives, so nothing moves; the licence texts are not translated (`translate="no"`). A failed fetch says so
 * and is tried again at the next opening.
 */

const LOADING = "Loading the notices…";
const FAILED = "The notices could not be loaded; THIRD-PARTY-NOTICES.txt beside the app holds the same text";

/** The section's rows, in the markup Preferences builds once; `mountAbout` wires them. */
export function aboutMarkup(row: (label: string, hint: string, control: string) => string, group: (label: string) => string): string {
  return (
    group("Licences") +
    row("Third-party notices", "The full licence texts of the third-party software inside formwav", "") +
    `<details class="fw-prefs-notices" data-prefs-notices><summary>Show the licence texts</summary>` +
    `<p class="fw-prefs-row-hint" data-prefs-notices-state>${LOADING}</p>` +
    `<pre class="fw-prefs-notices-text" data-prefs-notices-text translate="no" tabindex="0"></pre></details>`
  );
}

async function noticesText(): Promise<string> {
  const res = await fetch("/api/notices");
  if (!res.ok) throw new Error(`notices: ${res.status}`);
  return res.text();
}

export function mountAbout(dialog: HTMLElement): void {
  const box = dialog.querySelector<HTMLDetailsElement>("[data-prefs-notices]");
  const state = dialog.querySelector<HTMLElement>("[data-prefs-notices-state]");
  const text = dialog.querySelector<HTMLElement>("[data-prefs-notices-text]");
  if (!box || !state || !text) return;
  let asked = false;
  box.addEventListener("toggle", () => {
    if (!box.open || asked) return;
    asked = true;
    state.classList.remove("is-done");
    state.textContent = LOADING;
    noticesText()
      .then((body) => {
        text.textContent = body;
        state.classList.add("is-done");
      })
      .catch(() => {
        asked = false;
        state.textContent = FAILED;
      });
  });
}
