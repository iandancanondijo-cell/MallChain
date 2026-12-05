/* eslint-env node */
/* global require, module */
const { getEffectiveBurnRate, getStaticBurnRate, calculateBurnSplit } = require('./burnCalculator');
const { getCirculatingSupply } = require('./supplyService');
const { burnCoinsOnChain } = require('./burnTxBuilder');
const { resolveSigningMnemonic } = require('../utils/signingKeys');
const TreasuryLedger = require('../models/TreasuryLedger');
const { Console } = require('console');
const { stdout, stderr } = require('process');
const console = new Console(stdout, stderr);

// Execute complete burn workflow for a sale
//
// The burn share of a cash-out is destroyed ON-CHAIN with MsgBurnMallcoin,
// signed by the operator/treasury key — the wallet that received the holder's
// MLCNS by MsgTransferMallcoin in the same settlement. That matters for two
// reasons this function used to get wrong:
//
//  1. It used to sign a message type the chain does not define, swallow the
//     failure, and then write a treasury ledger row reading
//     "Treasury inflow from sale: N MLCNS (30% burned)" for coins that were
//     never burned. The ledger is the reconciliation source, so an
//     unexecutable step described as done is worse than a missing step: it
//     silently halves the apparent treasury backing over time.
//  2. The rate came from a circulating supply that was always the fabricated
//     1e9 estimate (see supplyService). Supply is now read from the chain, and
//     when it cannot be read the static BurnPolicy decides — never a guess.
//
// A failed burn does not fail the settlement: the holder has already been paid
// out of the pool, and reversing that is not possible here. What it does is
// record the failure where an operator can see it (sale.burnStatus/burnError
// plus an explicit ledger row) instead of pretending it happened.
async function executeSellBurnWorkflow({ saleId, amount, txHash, operatorMnemonic, sale }) {
  let burnAmount = 0;
  let treasuryAmount = amount;
  let burnTxHash = null;
  let appliedBurnPercentage = 30; // static-policy fallback, see below
  let burnedTotalAfter = null;
  let burnExecuted = false;
  let burnError = null;
  let signingKeySource = null;

  // Callers used to hand in `process.env.OPERATOR_MNEMONIC` directly, which no
  // Vault-backed deployment ever sets — so the burn died with "not configured"
  // while the operator key sat in Vault unqueried. Resolve through signingKeys
  // when a caller gave us nothing, and keep explicit values (tests, the queue
  // release path) working exactly as before.
  //
  // `burnCoinsOnChain` derives its signer address from the mnemonic itself, so
  // the coins can only ever be destroyed from the wallet that this sale's
  // transfer credited — there is no address to get wrong, which is why a
  // resolved key is safe to use without further plumbing.
  let signingMnemonic = operatorMnemonic;
  let signingKeyReason = null;
  if (!signingMnemonic) {
    const resolved = await resolveSigningMnemonic('operator');
    signingMnemonic = resolved.mnemonic;
    signingKeySource = resolved.source;
    signingKeyReason = resolved.reason || null;
    if (!signingMnemonic) {
      burnError = `no operator key could be resolved: ${signingKeyReason}`;
      console.error(`[Sell] ${burnError}`);
    }
  } else {
    signingKeySource = 'caller';
  }

  try {
    // Fetch current supply and calculate burn
    const currentSupply = await getCirculatingSupply();
    if (currentSupply === null) {
      // No chain supply => no defensible dynamic threshold. Ask the static
      // policy directly rather than letting getEffectiveBurnRate compare
      // thresholds against a made-up number.
      appliedBurnPercentage = await getStaticBurnRate('cash_out');
      console.warn(
        `[Sell] Circulating supply unavailable; applying static cash_out burn policy: ${appliedBurnPercentage}%`
      );
    } else {
      appliedBurnPercentage = await getEffectiveBurnRate('cash_out', currentSupply);
    }

    const split = calculateBurnSplit(Math.floor(amount), appliedBurnPercentage);

    burnAmount = split.burnAmount;
    treasuryAmount = split.treasuryAmount;
    appliedBurnPercentage = split.burnPercentage;

    console.log(`[Sell] Burn calc: total=${amount}, burn=${burnAmount} (${appliedBurnPercentage}%), treasury=${treasuryAmount}`);

    // Execute on-chain burn if amount > 0
    if (burnAmount > 0) {
      if (!signingMnemonic) {
        // Already explained by the resolution attempt above when no key was
        // passed in; only a caller-supplied empty value lands here bare.
        burnError = burnError || 'no operator key is available — nothing can sign the burn';
        console.error(`[Sell] ${burnError}`);
      } else {
        try {
          const burnResult = await burnCoinsOnChain({
            mnemonic: signingMnemonic,
            // Display units: burnTxBuilder converts to the chain's base units.
            burnAmountMlcns: burnAmount,
            memo: `Mallcoin sale burn ${saleId}`,
          });

          burnTxHash = burnResult.txHash;
          burnedTotalAfter =
            Number.isFinite(burnResult.burnedTotal) && burnResult.burnedTotal !== null
              ? burnResult.burnedTotal
              : null;
          burnExecuted = true;
          if (sale) {
            sale.burnTxHash = burnTxHash;
          }
          console.log(`[Sell] Burn executed: ${burnTxHash}`);
        } catch (burnErr) {
          burnError = burnErr.message || String(burnErr);
          console.error('[Sell] Burn transaction failed:', burnError);
        }
      }
    }
  } catch (burnCalcErr) {
    // The supply read or the policy lookup itself failed. Fall back to the
    // documented default split, but say so — this branch used to be the only
    // place that logged, while still writing "burned" language downstream.
    burnError = `burn calculation failed: ${burnCalcErr.message || burnCalcErr}`;
    console.warn('[Sell] Burn calculation failed, using default:', burnError);
    const split = calculateBurnSplit(Math.floor(amount), appliedBurnPercentage);
    burnAmount = split.burnAmount;
    treasuryAmount = split.treasuryAmount;
  }

  // Update sale record with burn info
  if (sale) {
    sale.burnAmount = burnAmount;
    sale.treasuryAmount = treasuryAmount;
    sale.burnPercentage = appliedBurnPercentage;
    sale.burnStatus = burnAmount === 0 ? 'not_required' : burnExecuted ? 'executed' : 'failed';
    sale.burnError = burnError || undefined;
    if (burnedTotalAfter !== null) sale.burnedTotalAfter = burnedTotalAfter;
  }

  // Record burn event in treasury ledger if the on-chain burn executed
  if (burnAmount > 0 && burnTxHash) {
    try {
      await TreasuryLedger.create({
        txHash: burnTxHash,
        activity: 'burn',
        amount: burnAmount,
        direction: 'burn',
        relatedSaleId: saleId,
        description: `Burned ${burnAmount} MLCNS from sale ${saleId} at ${appliedBurnPercentage}% burn rate ` +
          `(signed with the ${signingKeySource} operator key)` +
          (burnedTotalAfter !== null ? `, module burned_total now ${burnedTotalAfter}` : ''),
      });
    } catch (burnLedgerErr) {
      console.warn('[Sell] Failed to record burn ledger:', burnLedgerErr.message);
    }
  } else if (burnAmount > 0) {
    // No 'burn' row can be created without a tx hash — the enum's `burn`
    // direction means "destroyed on-chain". Record it as a reconciliation row
    // so the gap is visible in the same place an operator reads the treasury.
    try {
      await TreasuryLedger.create({
        txHash: txHash || null,
        activity: 'reconciliation',
        amount: burnAmount,
        direction: 'inflow',
        relatedSaleId: saleId,
        description:
          `BURN DID NOT EXECUTE for sale ${saleId}: ${burnAmount} MLCNS (${appliedBurnPercentage}%) ` +
          `was scheduled to burn and remains in the treasury wallet. Reason: ${burnError || 'unknown'}. ` +
          `Re-burn it with GET/POST /api/admin/treasury/burn-backlog[/replay] once the cause is fixed ` +
          `(see burnBacklogService.js) — do not count it as destroyed.`,
      });
    } catch (burnLedgerErr) {
      console.warn('[Sell] Failed to record burn-failure ledger:', burnLedgerErr.message);
    }
  }

  // Record treasury inflow in ledger
  try {
    await TreasuryLedger.create({
      txHash: sale?.txHash || txHash || null,
      activity: 'inflow_cash_out',
      amount: treasuryAmount,
      direction: 'inflow',
      relatedSaleId: saleId,
      description: burnExecuted
        ? `Treasury inflow from sale: ${treasuryAmount} MLCNS (${appliedBurnPercentage}% burned on-chain, tx ${burnTxHash})`
        : `Treasury inflow from sale: ${treasuryAmount} MLCNS — burn share NOT executed (${burnAmount} MLCNS still held)`,
    });
  } catch (ledgerErr) {
    console.warn('[Sell] Failed to record treasury ledger:', ledgerErr.message);
  }

  return {
    burnAmount,
    treasuryAmount,
    burnPercentage: appliedBurnPercentage,
    burnTxHash,
    burnExecuted,
    burnError,
    burnedTotalAfter,
    signingKeySource,
  };
}

module.exports = {
  executeSellBurnWorkflow,
};
