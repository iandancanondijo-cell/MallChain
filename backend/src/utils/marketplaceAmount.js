/**
 * Exact MALL amount conversion for marketplace receipts.
 *
 * MALL is the chain's native `stake` denom with six decimals. JavaScript numbers
 * are fine for carrying a validated display amount, but arithmetic must happen
 * in integer base units so 0.000001 * 293 can never drift below the amount that
 * checkout actually escrowed.
 */
const DECIMALS = 6;
const SCALE = 10n ** BigInt(DECIMALS);
const MAX_MALL = 1_000_000_000n;
const MAX_BASE_UNITS = MAX_MALL * SCALE;

/** Convert a positive MALL amount to integer micro-units, or null if invalid. */
function marketplaceTokenBaseUnits(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > Number(MAX_MALL)) {
    return null;
  }

  // String(number) may use exponent notation for very small/large values.
  // Expand it before counting decimal places; never multiply a float by 1e6.
  const [mantissa, exponentText = '0'] = String(amount).toLowerCase().split('e');
  const exponent = Number(exponentText);
  if (!Number.isInteger(exponent)) return null;
  const negative = mantissa.startsWith('-');
  const [whole, fraction = ''] = (negative ? mantissa.slice(1) : mantissa).split('.');
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(fraction)) return null;

  let units = BigInt(`${whole || '0'}${fraction}`);
  let decimals = fraction.length - exponent;
  if (decimals < 0) {
    units *= 10n ** BigInt(-decimals);
    decimals = 0;
  }
  if (decimals > DECIMALS) return null;
  units *= 10n ** BigInt(DECIMALS - decimals);
  if (negative) units = -units;
  return units > 0n && units <= MAX_BASE_UNITS ? units : null;
}

/** Exact integer chain amount -> display number. Caller validates the range. */
function marketplaceTokenAmount(baseUnits) {
  return Number(baseUnits) / Number(SCALE);
}

/** Human-readable exact amount for validation errors. */
function formatMarketplaceToken(baseUnits) {
  const negative = baseUnits < 0n;
  const absolute = negative ? -baseUnits : baseUnits;
  const whole = absolute / SCALE;
  const fraction = (absolute % SCALE).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

module.exports = {
  MARKETPLACE_TOKEN_DECIMALS: DECIMALS,
  marketplaceTokenBaseUnits,
  marketplaceTokenAmount,
  formatMarketplaceToken,
};
