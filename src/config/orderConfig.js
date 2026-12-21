/**
 * Centralized server-side order configuration.
 *
 * DELIVERY_FEE is a flat per-order delivery charge. It is always read on the
 * server and never accepted from client requests. The default is intentionally
 * documented here and in `.env.example`.
 */
export const DEFAULT_DELIVERY_FEE = 60;
export const MAX_DELIVERY_FEE = 100000;

/**
 * Return the configured delivery fee rounded to two decimal places.
 * Throws when DELIVERY_FEE is present but not a valid non-negative amount.
 */
export function getDeliveryFee() {
  const raw = process.env.DELIVERY_FEE;

  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return DEFAULT_DELIVERY_FEE;
  }

  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    parsed < 0 ||
    parsed > MAX_DELIVERY_FEE
  ) {
    throw new Error(
      `DELIVERY_FEE must be a non-negative number up to ${MAX_DELIVERY_FEE}.`
    );
  }

  return Math.round(parsed * 100) / 100;
}
