/** Helpers shared by the live adapters. */

/** Run `fn` over `items` with at most `limit` calls in flight; keeps order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Run every inventory part; fail the whole run if any part fails. Partial
 * inventory would make the missing resources look deleted.
 */
export async function allInventory<T>(provider: string, parts: Promise<T[]>[]): Promise<T[]> {
  const settled = await Promise.allSettled(parts);
  const failed = settled.filter((p): p is PromiseRejectedResult => p.status === "rejected");
  if (failed.length > 0) {
    throw new AggregateError(
      failed.map((f) => f.reason),
      `${provider} inventory failed`,
    );
  }
  return settled.flatMap((p) => (p.status === "fulfilled" ? p.value : []));
}

/** Snapshot names: provider-safe, traceable to the source disk. */
export function snapshotName(diskName: string, now: number = Date.now()): string {
  return `${diskName}-tesseract-${now}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 63);
}
