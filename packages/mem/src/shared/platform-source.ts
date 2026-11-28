export const DEFAULT_PLATFORM_SOURCE = "claude";

function sanitizeRawSource(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "-");
}

/** Claude Code reports itself as `claude-code`; every claude-ish name is stored as `claude`. */
export function normalizePlatformSource(value?: string | null): string {
  if (!value) return DEFAULT_PLATFORM_SOURCE;

  const source = sanitizeRawSource(value);
  if (!source) return DEFAULT_PLATFORM_SOURCE;
  if (source.includes("claude")) return "claude";
  return source;
}

export function normalizePlatformSourceOrNull(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  return normalizePlatformSource(value);
}

/** `claude` first, then the rest alphabetically. */
export function sortPlatformSources(sources: string[]): string[] {
  return [...sources].sort((a, b) => {
    if (a === b) return 0;
    if (a === DEFAULT_PLATFORM_SOURCE) return -1;
    if (b === DEFAULT_PLATFORM_SOURCE) return 1;
    return a.localeCompare(b);
  });
}
