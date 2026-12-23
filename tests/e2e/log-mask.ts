/**
 * Console text from production pages, made fit for a public CI log: ids,
 * coordinates, e-mail addresses and query strings are masked; the shape of
 * the message stays readable.
 */
export function maskLogText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s?#"'<>()]+)[?#][^\s"'<>()]*/gi, '$1?…')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ':email')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ':id')
    .replace(/-?\b\d{1,3}\.\d{3,}\b/g, ':n')
    .replace(/\b(observations|avatars|trash)\/[^\s"'<>()]+/g, '$1/:key');
}
