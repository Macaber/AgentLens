import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  isThemeMode,
  nextTheme,
  readStoredTheme,
  writeStoredTheme,
} from '../public/theme.ts';
import type { ThemeStorage } from '../public/theme.ts';

test('default theme is light and persisted selection round-trips', () => {
  assert.equal(DEFAULT_THEME, 'light');
  const makeStorage = (initial?: string): ThemeStorage & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    if (initial !== undefined) data.set(THEME_STORAGE_KEY, initial);
    return {
      data,
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
    };
  };

  assert.equal(readStoredTheme(null), 'light');
  assert.equal(readStoredTheme(makeStorage()), 'light');
  assert.equal(readStoredTheme(makeStorage('dark')), 'dark');
  assert.equal(readStoredTheme(makeStorage('light')), 'light');

  const storage = makeStorage();
  writeStoredTheme(storage, 'dark');
  assert.equal(storage.data.get(THEME_STORAGE_KEY), 'dark');
  assert.equal(readStoredTheme(storage), 'dark');
  writeStoredTheme(storage, 'light');
  assert.equal(readStoredTheme(storage), 'light');
});

test('theme validation, toggle, and safe fallbacks', () => {
  assert.equal(isThemeMode('light'), true);
  assert.equal(isThemeMode('dark'), true);
  for (const bad of ['', 'system', 'blue', null, undefined, 1]) assert.equal(isThemeMode(bad), false);
  assert.equal(nextTheme('light'), 'dark');
  assert.equal(nextTheme('dark'), 'light');

  for (const bad of ['', 'system', 'auto', 'DARK']) {
    const storage: ThemeStorage = {
      getItem: () => bad,
      setItem: () => {},
    };
    assert.equal(readStoredTheme(storage), 'light');
  }

  const throwing: ThemeStorage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(readStoredTheme(throwing), 'light');
  assert.doesNotThrow(() => writeStoredTheme(throwing, 'dark'));
});

test('viewer HTML defaults to light, applies stored theme before paint, and exposes the toggle', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<html lang="zh-CN" data-theme="light">/);
  assert.match(html, /localStorage\.getItem\('agentlens\.theme'\) === 'dark' \? 'dark' : 'light'/);
  assert.match(html, /id="theme-toggle"/);
  assert.match(html, /class="theme-toggle-label">暗色</);
});

test('stylesheet defines light tokens by default and preserves the dark palette', () => {
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const lightAt = css.indexOf('\n:root {');
  const darkAt = css.indexOf('\n:root[data-theme="dark"] {');
  const lightPart = css.slice(lightAt, darkAt);
  const darkPart = css.slice(darkAt, css.indexOf('/* 2 base */'));
  assert.ok(lightAt > 0 && darkAt > lightAt, 'light and dark theme blocks should exist');
  assert.match(lightPart, /color-scheme: light;/);
  assert.match(lightPart, /--bg-0: #f5f7fb;/);
  assert.match(lightPart, /--text-hi: #111827;/);
  assert.match(darkPart, /color-scheme: dark;/);
  assert.match(darkPart, /--bg-0: #0a0c11;/);
  assert.match(darkPart, /--text-hi: #eef1f8;/);
  assert.match(darkPart, /--shadow-pop: 0 12px 32px rgba\(0, 0, 0, \.55\), 0 0 0 1px var\(--border-strong\);/);
});
