// Cek keamanan token (anti-rugpull) SEBELUM kandidat dikirim ke AI. Best-effort & gratis tanpa key:
//   - Solana : RugCheck  (https://api.rugcheck.xyz) + on-chain Helius (HELIUS_API_KEYS, rotasi) kalau key ada
//   - EVM    : GoPlus    (https://api.gopluslabs.io) untuk Ethereum / BSC / Base
// Hasil "danger"/honeypot = token DIBUANG dari kandidat (bukan cuma diserahkan ke AI).
// Kalau API-nya gagal / chain tidak didukung -> checked=false (kandidat tetap lanjut, AI diberi tahu "belum diverifikasi").

export type SecurityReport = {
  checked: boolean;
  source: string | null;
  critical: string[]; // alasan fatal -> token dibuang
  warnings: string[]; // catatan risiko -> dikirim ke AI & ditampilkan
};

import { getHeliusUsage } from "@/lib/wallet-watch/sources/helius-keys";
import { heliusRpc } from "@/lib/wallet-watch/sources/helius";

const GOPLUS_CHAIN: Record<string, string> = { ethereum: "1", bsc: "56", base: "8453" };

const unchecked = (): SecurityReport => ({ checked: false, source: null, critical: [], warnings: [] });

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(7_000), cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function checkSolana(mint: string): Promise<SecurityReport> {
  const j = await getJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report/summary`);
  const risks: any[] = Array.isArray(j?.risks) ? j.risks : [];
  const critical: string[] = [];
  const warnings: string[] = [];
  for (const r of risks) {
    const label = String(r?.name ?? "risk").slice(0, 60) + (r?.value ? ` (${String(r.value).slice(0, 30)})` : "");
    const level = String(r?.level ?? "").toLowerCase();
    if (level === "danger") critical.push(label);
    else if (level === "warn") warnings.push(label);
  }
  const lp = Number(j?.lpLockedPct);
  if (Number.isFinite(lp) && lp < 50) warnings.push(`LP terkunci hanya ${lp.toFixed(0)}%`);
  return { checked: true, source: "RugCheck", critical, warnings };
}

/**
 * Cek on-chain langsung via Helius (2 credit RPC per token, key dirotasi oleh pool Helius yang sama):
 *  - mint authority aktif  -> dev masih bisa cetak token tak terbatas  (FATAL)
 *  - freeze authority aktif -> dev bisa membekukan wallet pembeli      (FATAL)
 *  - konsentrasi holder terbesar (account LP/bonding curve juga terhitung, jadi hanya WARNING)
 */
async function checkSolanaOnchain(mint: string): Promise<SecurityReport> {
  const [acc, largest] = await Promise.all([
    heliusRpc("rpc", "getAccountInfo", "getAccountInfo", [mint, { encoding: "jsonParsed" }]),
    heliusRpc("rpc", "getTokenLargestAccounts", "getTokenLargestAccounts", [mint]).catch(() => null),
  ]);
  const info = acc?.value?.data?.parsed?.info;
  if (!info || acc?.value?.data?.parsed?.type !== "mint") throw new Error("bukan akun mint");

  const critical: string[] = [];
  const warnings: string[] = [];
  if (info.mintAuthority) critical.push("mint authority masih aktif");
  if (info.freezeAuthority) critical.push("freeze authority masih aktif");

  const supply = Number(info.supply);
  const rows: any[] = Array.isArray(largest?.value) ? largest.value : [];
  if (supply > 0 && rows.length) {
    const share = (r: any) => (Number(r?.amount) / supply) * 100;
    const top1 = share(rows[0]);
    const top10 = rows.slice(0, 10).reduce((a, r) => a + share(r), 0);
    if (top1 > 40) warnings.push(`1 account pegang ${top1.toFixed(0)}% supply (bisa LP/curve)`);
    if (top10 > 80) warnings.push(`10 account terbesar pegang ${top10.toFixed(0)}% supply`);
  }
  return { checked: true, source: "Helius", critical, warnings };
}

async function checkEvm(chainId: string, address: string): Promise<SecurityReport> {
  const cid = GOPLUS_CHAIN[chainId];
  const j = await getJson(
    `https://api.gopluslabs.io/api/v1/token_security/${cid}?contract_addresses=${encodeURIComponent(address)}`
  );
  const r = j?.result?.[address.toLowerCase()];
  if (!r) return unchecked();
  const flag = (k: string) => r[k] === "1" || r[k] === 1;
  const critical: string[] = [];
  const warnings: string[] = [];
  if (flag("is_honeypot")) critical.push("honeypot");
  if (flag("cannot_sell_all")) critical.push("tidak bisa jual semua");
  if (flag("owner_change_balance")) critical.push("owner bisa ubah saldo");
  const sellTax = parseFloat(r.sell_tax);
  const buyTax = parseFloat(r.buy_tax);
  if (Number.isFinite(sellTax) && sellTax > 0.3) critical.push(`sell tax ${(sellTax * 100).toFixed(0)}%`);
  else if (Number.isFinite(sellTax) && sellTax > 0.1) warnings.push(`sell tax ${(sellTax * 100).toFixed(0)}%`);
  if (Number.isFinite(buyTax) && buyTax > 0.1) warnings.push(`buy tax ${(buyTax * 100).toFixed(0)}%`);
  if (r.is_open_source === "0" || r.is_open_source === 0) warnings.push("kontrak tidak open source");
  if (flag("is_mintable")) warnings.push("bisa di-mint");
  if (flag("hidden_owner")) warnings.push("hidden owner");
  if (flag("can_take_back_ownership")) warnings.push("owner bisa diambil kembali");
  if (flag("transfer_pausable")) warnings.push("transfer bisa di-pause");
  if (flag("is_blacklisted")) warnings.push("ada blacklist");
  return { checked: true, source: "GoPlus", critical, warnings };
}

export async function checkTokenSecurity(chainId: string, address: string): Promise<SecurityReport> {
  try {
    if (chainId === "solana") {
      const useHelius = getHeliusUsage().keys > 0;
      const [rc, hl] = await Promise.allSettled([
        checkSolana(address),
        useHelius ? checkSolanaOnchain(address) : Promise.reject(new Error("no helius key")),
      ]);
      const parts = [rc, hl].flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      if (!parts.length) return unchecked();
      return {
        checked: true,
        source: parts.map((p) => p.source).join(" + "),
        critical: [...new Set(parts.flatMap((p) => p.critical))],
        warnings: [...new Set(parts.flatMap((p) => p.warnings))],
      };
    }
    if (GOPLUS_CHAIN[chainId]) return await checkEvm(chainId, address);
    return unchecked();
  } catch {
    return unchecked();
  }
}
