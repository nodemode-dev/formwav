const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const WORDS: [string, string][] = [["⌃", "Ctrl"], ["⌘", "Ctrl"], ["⌥", "Alt"], ["⇧", "Shift"]];

export function keyWords(text: string): string {
  const glyphs = /^[⌃⌘⌥⇧]+/.exec(text)?.[0];
  if (mac || !glyphs) return text;
  const words = WORDS.filter(([glyph]) => glyphs.includes(glyph)).map(([, word]) => word);
  return [...new Set(words), text.slice(glyphs.length)].join("+");
}

export function writeKeys(root: ParentNode): void {
  if (mac) return;
  for (const kbd of root.querySelectorAll("kbd")) {
    const text = kbd.textContent ?? "";
    const words = keyWords(text);
    if (words === text) continue;
    kbd.translate = false;
    kbd.textContent = words;
  }
}
