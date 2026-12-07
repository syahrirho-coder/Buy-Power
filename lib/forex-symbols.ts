/**
 * Universe forex + logam untuk tab CEX.
 *
 * Sumber utama: OANDA (practice). Twelve Data hanya cadangan kalau OANDA gagal,
 * jadi credit Twelve Data tidak terpakai selama OANDA sehat.
 *
 * Daftar default di bawah = 28 pair forex (7 mayor USD + 21 cross dari EUR, GBP,
 * AUD, NZD, CAD, CHF, JPY) + XAU/USD + XAG/USD.
 *
 * Mau lebih luas lagi? Isi OANDA_ACCOUNT_ID di environment: daftar pair lalu
 * diambil otomatis dari OANDA (semua CURRENCY + METAL, batas OANDA_MAX_INSTRUMENTS).
 */
import { listOandaInstruments, oandaKeyCount } from "./oanda";

export type FxInstrument = { symbol: string; base: string; name: string; kind: "forex" | "gold" };

const CCY_NAME: Record<string, string> = {
  USD: "US Dollar",
  EUR: "Euro",
  GBP: "British Pound",
  JPY: "Japanese Yen",
  CHF: "Swiss Franc",
  AUD: "Australian Dollar",
  CAD: "Canadian Dollar",
  NZD: "New Zealand Dollar",
  XAU: "Gold",
  XAG: "Silver",
  XPT: "Platinum",
  XPD: "Palladium",
};

const METALS = new Set(["XAU", "XAG", "XPT", "XPD"]);

export function makeInstrument(symbol: string, displayName?: string): FxInstrument {
  const [b, q] = symbol.split("/");
  return {
    symbol,
    base: `${b}${q}`,
    name: displayName && displayName !== symbol ? displayName : `${CCY_NAME[b] ?? b} / ${CCY_NAME[q] ?? q}`,
    kind: METALS.has(b) ? "gold" : "forex",
  };
}

const DEFAULT_SYMBOLS = [
  "XAU/USD",
  "XAG/USD",
  // mayor USD
  "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "AUD/USD", "USD/CAD", "NZD/USD",
  // cross EUR
  "EUR/GBP", "EUR/JPY", "EUR/CHF", "EUR/AUD", "EUR/CAD", "EUR/NZD",
  // cross GBP
  "GBP/JPY", "GBP/CHF", "GBP/AUD", "GBP/CAD", "GBP/NZD",
  // cross AUD / NZD / CAD / CHF
  "AUD/JPY", "AUD/CHF", "AUD/CAD", "AUD/NZD",
  "NZD/JPY", "NZD/CHF", "NZD/CAD",
  "CAD/JPY", "CAD/CHF",
  "CHF/JPY",
];

export const FX_INSTRUMENTS: FxInstrument[] = DEFAULT_SYMBOLS.map((s) => makeInstrument(s));

/** Universe aktif: dari OANDA kalau OANDA_ACCOUNT_ID di-set & berhasil, kalau tidak daftar default. */
export async function getFxInstruments(): Promise<{ list: FxInstrument[]; discovered: boolean }> {
  if (oandaKeyCount() && process.env.OANDA_ACCOUNT_ID) {
    try {
      const items = await listOandaInstruments();
      if (items.length) {
        const max = Number(process.env.OANDA_MAX_INSTRUMENTS) || 80;
        const list = items
          .map((i) => makeInstrument(i.name.replace("_", "/"), i.displayName))
          // logam & mayor dulu supaya kalau kena batas, yang penting tetap masuk
          .sort((a, b) => Number(b.kind === "gold") - Number(a.kind === "gold"))
          .slice(0, max);
        return { list, discovered: true };
      }
    } catch {
      /* jatuh ke daftar default */
    }
  }
  return { list: FX_INSTRUMENTS, discovered: false };
}
