/**
 * Sentences many console views show, translated once: ConsoleLayout puts
 * them on <body> as data-console-text-* attributes.
 */
export type ConsoleText = 'sessionExpired' | 'notSignedIn' | 'userIdRequired' | 'reasonMinChars' | 'actionFailed';

export function consoleText(key: ConsoleText): string {
  return document.body.dataset[`consoleText${key[0].toUpperCase()}${key.slice(1)}`] ?? '';
}
