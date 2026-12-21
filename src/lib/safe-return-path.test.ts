import { describe, it, expect } from 'vitest';
import { safeReturnPath } from './safe-return-path';

describe('safeReturnPath', () => {
  it.each([
    ['/en/', '/en/'],
    ['/es/', '/es/'],
    ['/en/chat/?attach=observation:abc-123', '/en/chat/?attach=observation:abc-123'],
    ['/es/chat/?x=1&attach=project:my-slug', '/es/chat/?x=1&attach=project:my-slug'],
    ['/en/explore/recent/', '/en/explore/recent/'],
    ['/es/perfil/u/?username=ana', '/es/perfil/u/?username=ana'],
    ['/share/obs/?id=4f1c', '/share/obs/?id=4f1c'],
    ['/en/chat/#top', '/en/chat/'],
    ['/en/chat/?next=//x', '/en/chat/?next=//x'],
  ])('keeps %s', (input, out) => {
    expect(safeReturnPath(input)).toBe(out);
  });

  it.each([
    // not a path / another site
    null, undefined, '', 'en/chat/', 'https://evil.example/en/', '//evil.example/en/',
    '/\\evil.example/en/', '\\\\evil.example', 'javascript:alert(1)', 'data:text/html,x',
    // whitespace and control characters
    ' /en/', '/en/\n', '/en/\t?x', '/en/\u0000',
    // traversal, literal or encoded
    '/en/../auth/callback/', '/en/./chat/', '/en/%2e%2e/auth/', '/en/%2E%2E/auth/',
    '/%2F%2Fevil.example/en/', '/en/%5cevil', '/en/chat/%2f',
    // outside the allowed first segments
    '/', '/fr/', '/admin/', '/share/', '/share/obsx/', '/enx/',
    // auth pages, console, sign-in (no loops)
    '/auth/callback/', '/auth/callback/?next=/en/', '/en/console/', '/en/console/users/',
    '/es/consola/', '/es/consola/errores/', '/en/sign-in/', '/en/sign-in/?next=/en/', '/es/ingresar/',
    // doubled slashes slipping past the blocked prefixes
    '/en//console/', '/es//consola/', '/es//ingresar/', '/en/chat//', '//en/',
  ])('rejects %j', (input) => {
    expect(safeReturnPath(input as string | null | undefined)).toBeNull();
  });
});
