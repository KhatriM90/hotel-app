/**
 * Screen themes. "YeaStay" is the original look; the two Yeasoft themes follow
 * the Yeasoft Hotel PMS & POS UI spec (Dec 2026). Themes change colours, type
 * and corners only, never what a screen does. The choice is kept on this
 * computer (per terminal), so the bar can run dark and reception light.
 */
export const THEMES = [
  { id: 'yeastay', label: 'YeaStay', themeColor: '#0E4D52' },
  { id: 'yeasoft-light', label: 'Yeasoft light', themeColor: '#102A43' },
  { id: 'yeasoft-dark', label: 'Yeasoft dark', themeColor: '#102A43' },
] as const;
export type ThemeId = (typeof THEMES)[number]['id'];

const KEY = 'yeastay.theme.backoffice';

export function savedTheme(): ThemeId {
  try {
    const v = localStorage.getItem(KEY);
    if (THEMES.some((t) => t.id === v)) return v as ThemeId;
  } catch {
    /* storage blocked: fall back to the default */
  }
  return 'yeastay';
}

export function applyTheme(id: ThemeId, save = true): void {
  const theme = THEMES.find((t) => t.id === id) ?? THEMES[0];
  const root = document.documentElement;
  if (theme.id === 'yeastay') delete root.dataset.theme;
  else root.dataset.theme = theme.id;
  root.style.colorScheme = theme.id === 'yeasoft-dark' ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.themeColor);
  if (save) {
    try {
      localStorage.setItem(KEY, theme.id);
    } catch {
      /* not saved; the theme still applies until reload */
    }
  }
}
