import example from "./recorded-preflight.json";

/**
 * Real records shown, always labelled, where a page would otherwise be empty: the buyer-agent run of 22 December 2026 on the
 * first VeilTab contract, and one Preflight answer read from BNB Chain mainnet.
 */
export const RUN = {
  contract: "0x8fae508e2211df38b969afb9809082fd8bb2488e",
  client: "0xA873DcF812f1C6375089746e74f6fD9721037cae",
  calls: [
    { at: Date.UTC(2026, 11, 22, 5, 40, 4), block: 149905818, ok: "0x84bc14470731daf5d11459b566d3ac7a6930ac6371ff00000000000000610000", tx: "0x37572a9c420a10063e69e3fb38ee0d93f31b868a273a8bce64eaf57671e9a68c", total: 7951, charge: 684, decrypt: 7140 },
    { at: Date.UTC(2026, 11, 22, 5, 40, 15), block: 149905842, ok: "0x651068edd4145a4333c23155df8b1cba3ba19569e4ff00000000000000610000", tx: "0x266db4c08dae1e335441bba21fe7a3a5b0fdf324b0a1946e61f52f436544c143", total: 8115, charge: 958, decrypt: 7026 },
    { at: Date.UTC(2026, 11, 22, 5, 40, 26), block: 149905867, ok: "0x48546ef1855d682cda871376741f723f228fad638aff00000000000000610000", tx: "0xce98c940c9600b29d32310cd2a96d93c6b0c9def053385ca74a6b631f726148c", total: 8222, charge: 974, decrypt: 7124 },
    { at: Date.UTC(2026, 11, 22, 5, 40, 37), block: 149905892, ok: "0xce23410bbf8e1e5d2bfbce378d378bc4efd0e50314ff00000000000000610000", tx: "0x85539be75534d7904d710f1daff11157ae5b2747c4093b2abaf3bac4ff8563be", total: 8255, charge: 1008, decrypt: 7099 },
  ],
  deposit: { tx: "0xadc87de1d1dfa204b3755a46ad4401fbb4697946d93d2062f080b7f154c622fd", block: 149905816, credited: "0x7e88d00c998a174a649634a146a2e469536b23b3caff00000000000000610500" },
  /** The last of those calls: its stages as the buyer saw them, and the values each party could decrypt after it. */
  last: {
    stages: { signing: 42, encrypting: 74, charging: 1008, decrypting: 7099, serving: 74 },
    price: { handle: "0x2775de496966deb7b35ba7f003db3fc89f553209420000000000000000610500", clear: "0.05 cUSDC" },
    outcome: { handle: "0xce23410bbf8e1e5d2bfbce378d378bc4efd0e50314ff00000000000000610000", clear: "yes" },
    credit: { handle: "0x0077a6961c2185b87ea2317534e7bdf3e1dddef7f6ff00000000000000610500", clear: "0.00 cUSDC" },
    spent: { handle: "0x4bcdf03c3b4897ec95e4ee9a9a7d4954891f4d0244ff00000000000000610500", clear: "0.40 cUSDC" },
  },
} as const;

export const PREFLIGHT_EXAMPLE = example as Record<string, any>;
