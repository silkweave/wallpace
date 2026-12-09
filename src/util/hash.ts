/** Short, stable, non-reversible-in-practice identifier for paths, branches and other raw strings. */
export function shortHash(value: string): string {
  return new Bun.CryptoHasher("sha256").update(`wallpace:v1:${value}`).digest("hex").slice(0, 16);
}
