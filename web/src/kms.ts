// Independent checks of the Zama decryption network's signatures, in the browser, with nothing but ethers and Sepolia reads.
// A public decryption comes with a proof: 1 byte n, then n 65-byte KMS signatures, then extra data. Each signature is an EIP-712
// signature over PublicDecryptVerification(bytes32[] ctHandles, bytes decryptedResult, bytes extraData) in the "Decryption"
// domain of the gateway chain. The contract's FHE.checkSignatures hands exactly these bytes to the KMSVerifier contract on Sepolia,
// which accepts them when at least `threshold` distinct signers of its current set signed. We redo that here, step by step:
// recover every signer ourselves, compare with the signer set read from the KMSVerifier, and also ask the KMSVerifier itself.
import { Contract, getBytes, hexlify, verifyTypedData, type Provider } from "ethers";

// Sepolia addresses from the Zama relayer SDK's SepoliaConfig (the same ones the game contract was built against).
export const KMS_VERIFIER = "0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A";
export const DECRYPTION_DOMAIN = { name: "Decryption", version: "1", chainId: 10901, verifyingContract: "0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478" };
const TYPES = { PublicDecryptVerification: [
  { name: "ctHandles", type: "bytes32[]" }, { name: "decryptedResult", type: "bytes" }, { name: "extraData", type: "bytes" }] };
const KMS_ABI = [
  "function getKmsSigners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function verifyDecryptionEIP712KMSSignatures(bytes32[] handlesList, bytes decryptedResult, bytes decryptionProof) returns (bool)",
];

export function splitProof(proof: string): { sigs: string[]; extraData: string } {
  const b = getBytes(proof);
  if (!b.length) throw new Error("empty decryption proof");
  const n = b[0];
  if (b.length < 1 + 65 * n) throw new Error(`proof too short for ${n} signatures`);
  const sigs = Array.from({ length: n }, (_, i) => hexlify(b.slice(1 + 65 * i, 1 + 65 * (i + 1))));
  return { sigs, extraData: hexlify(b.slice(1 + 65 * n)) };
}

export type SigCheck = {
  signers: string[]; threshold: number; recovered: string[]; valid: string[]; // valid = distinct recovered signers in the set
  thresholdMet: boolean; onchain: boolean | null; onchainError?: string;
};

let signerSet: Promise<{ signers: string[]; threshold: number }> | null = null;
export const kmsSignerSet = (p: Provider) => (signerSet ??= (async () => {
  const k = new Contract(KMS_VERIFIER, KMS_ABI, p);
  const [s, t] = await Promise.all([k.getKmsSigners(), k.getThreshold()]);
  return { signers: (s as string[]).map(String), threshold: Number(t) };
})().catch((e) => { signerSet = null; throw e; }));

/** Check a public decryption proof for `handles` -> `decryptedResult` (ABI-encoded clear values), in the browser and on chain. */
export async function checkProof(p: Provider, handles: string[], decryptedResult: string, proof: string): Promise<SigCheck> {
  const { signers, threshold } = await kmsSignerSet(p);
  const { sigs, extraData } = splitProof(proof);
  const recovered = sigs.map((sig) => { try { return verifyTypedData(DECRYPTION_DOMAIN, TYPES, { ctHandles: handles, decryptedResult, extraData }, sig); } catch { return ""; } });
  const set = new Set(signers.map((a) => a.toLowerCase()));
  const valid = [...new Set(recovered.map((a) => a.toLowerCase()).filter((a) => set.has(a)))];
  let onchain: boolean | null = null;
  let onchainError: string | undefined;
  try {
    const k = new Contract(KMS_VERIFIER, KMS_ABI, p);
    onchain = Boolean(await k.verifyDecryptionEIP712KMSSignatures.staticCall(handles, decryptedResult, proof));
  } catch (e: any) { onchain = false; onchainError = e?.shortMessage || e?.message || String(e); }
  return { signers, threshold, recovered, valid, thresholdMet: valid.length >= threshold, onchain, onchainError };
}
