export function copyName(name, maxLength = Infinity) {
  const suffix = ' Copy';
  const base = String(name ?? '').trim().slice(0, maxLength - suffix.length)
    .replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
  return base ? base + suffix : suffix.trim();
}
