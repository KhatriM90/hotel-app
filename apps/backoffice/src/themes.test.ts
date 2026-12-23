import { afterEach, describe, expect, it } from 'vitest';
import { applyTheme, savedTheme } from './themes';

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe('screen themes', () => {
  it('keeps the YeaStay look unless this computer chose another', () => {
    expect(savedTheme()).toBe('yeastay');
    applyTheme('yeastay');
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it('applies and remembers a Yeasoft theme', () => {
    applyTheme('yeasoft-dark');
    expect(document.documentElement.dataset.theme).toBe('yeasoft-dark');
    expect(savedTheme()).toBe('yeasoft-dark');
  });

  it('ignores an unknown saved value', () => {
    localStorage.setItem('yeastay.theme.backoffice', 'neon');
    expect(savedTheme()).toBe('yeastay');
  });
});
