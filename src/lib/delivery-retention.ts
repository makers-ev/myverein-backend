/** Days after which delivery addresses and mail content snapshots are wiped (default 90, clamped 1-3650). */
export function deliveryRetentionDays(): number {
  const n = Number(process.env.DELIVERY_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 1 && n <= 3650 ? Math.floor(n) : 90;
}
