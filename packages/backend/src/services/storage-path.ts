/**
 * Normalize path (remove leading/trailing slashes, strip the agent workspace mount prefix, guard against double-encoding)
 * AI-generated text may or may not be URL-encoded, so double-encoding protection is included
 */
export function normalizePath(path: string): string {
  let normalized = path;

  // 1. Guard against double-encoding (decode up to 2 times)
  for (let i = 0; i < 2; i++) {
    try {
      const decoded = decodeURIComponent(normalized);
      if (decoded === normalized) {
        // Cannot decode further
        break;
      }
      normalized = decoded;
    } catch {
      // Use current value if decoding fails
      break;
    }
  }

  // 2. Remove the agent workspace mount prefix (to guard against hallucinated
  // local paths). Only `/tmp/ws` is stripped: a bare `tmp/` prefix is a
  // legitimate user folder name, and stripping it made `/tmp/a.txt` address
  // `/a.txt` (download / delete hit the wrong object).
  normalized = normalized.replace(/^\/+/, '').replace(/^tmp\/ws(?:\/|$)/, '');

  // 3. Remove leading and trailing slashes
  normalized = normalized.replace(/^\/+|\/+$/g, '');

  return normalized;
}
