/** Removes an email domain from an account label while preserving its routing alias. */
export function museDisplayName(name: string): string {
  return name.replace(/(?<=\S)@[^\s@]+\.[^\s@]+$/, "");
}
