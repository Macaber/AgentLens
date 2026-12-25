// Theme preference helpers shared by the browser viewer and tests.
//
// Default is light. The user's choice is stored under "agentlens.theme" and
// mirrored to <html data-theme="light|dark">; CSS tokens for both themes live
// in public/styles.css.

import type { ThemeMode } from './types.ts';

export type { ThemeMode } from './types.ts';

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const THEME_STORAGE_KEY = 'agentlens.theme';
export const DEFAULT_THEME: ThemeMode = 'light';

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark';
}

export function nextTheme(theme: ThemeMode): ThemeMode {
  return theme === 'dark' ? 'light' : 'dark';
}

export function readStoredTheme(storage: ThemeStorage | null | undefined): ThemeMode {
  try {
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return isThemeMode(value) ? value : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function writeStoredTheme(storage: ThemeStorage | null | undefined, theme: ThemeMode): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    /* localStorage can be unavailable (privacy mode / quota); toggle still works for this page. */
  }
}
