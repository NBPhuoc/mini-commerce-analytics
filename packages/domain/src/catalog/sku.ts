export function normalizeSkuCode(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const code = input.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(code)) return undefined;
  return code.toUpperCase();
}

function canonicalAttribute(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const value = input.trim().toLowerCase().normalize('NFC');
  if (!value || [...value].length > 64 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value))
    return undefined;
  return value;
}

export function canonicalSkuAttributes(
  input: unknown,
): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return undefined;
  const entries = Object.entries(input);
  if (entries.length > 10) return undefined;
  const attributes = new Map<string, string>();
  for (const [key, value] of entries) {
    const name = canonicalAttribute(key);
    const text = canonicalAttribute(value);
    if (!name || !text || attributes.has(name)) return undefined;
    attributes.set(name, text);
  }
  const orderedNames = [...attributes.keys()].sort();
  return Object.fromEntries(
    orderedNames.map((name) => [name, attributes.get(name)!]),
  );
}

export function parseUnitPriceVnd(input: unknown): bigint | undefined {
  if (typeof input !== 'string' || !/^(0|[1-9]\d{0,9})$/u.test(input))
    return undefined;
  const value = BigInt(input);
  return value <= 1_000_000_000n ? value : undefined;
}
