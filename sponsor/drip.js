// Gas limit for the sponsor's drip. A value transfer to a brand-new account is NOT a flat 21000 gas on Sepolia any more: since the
// state-creation repricing, eth_estimateGas for a transfer that creates an account is ~207k (measured 2026-12-14 on publicnode,
// tenderly and 1rpc: 207391). A fresh game key is always a new account, so a hard-coded 21000 runs out of gas and reverts
// (tx 0x72bc6ab9...bf491). Ask the node instead, add 20% headroom, never go below 21000. A failed estimate throws: no drip is sent.
export const DRIP_GAS_HEADROOM_PCT = 120n;
export const DRIP_GAS_CAP = 1_000_000n; // a plain transfer never needs this much; above it, refuse rather than burn the tank

export async function dripGasLimit(provider, from, to, value) {
  const est = await provider.estimateGas({ from, to, value });
  let limit = (est * DRIP_GAS_HEADROOM_PCT) / 100n;
  if (limit < 21000n) limit = 21000n;
  if (limit > DRIP_GAS_CAP) throw new Error(`drip gas estimate ${est} is above the cap`);
  return limit;
}
