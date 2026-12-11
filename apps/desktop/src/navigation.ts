export function navigation(url: string, origin: string) {
  try {
    const dest = new URL(url);
    if (dest.username || dest.password || !["http:", "https:"].includes(dest.protocol)) return "deny";
    return dest.origin === origin ? "local" : "external";
  } catch { return "deny"; }
}
