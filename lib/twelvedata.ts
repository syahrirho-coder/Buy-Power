import { Candle } from "./indicator";
import { withTwelveDataKey, TwelveDataError, twelveDataKeyCount } from "./twelvedata-keys";
import { fetchOandaCandles, oandaAvailable } from "./oanda";
import { aggregateTo4h } from "./fx4h";
import { fetchTiingo4h, tiingoKeyCount } from "./tiingo";

export type FxSource = "oanda" | "twelvedata" | "tiingo";

export type FxTimeframe = "5m" | "15m" | "30m" | "1h" | "4h" | "1d";

const INTERVAL: Record<FxTimeframe, string> = {
  "5m": "5min",
  "15m": "15min",
  "30m": "30min",
  "1h": "1h",
  "4h": "4h",
  "1d": "1day",
};

// Cache candle per (simbol, TF) supaya refresh berulang tidak menghabiskan credit.
// TTL ~ setengah durasi candle (min 60 dtk, maks 1 jam). Best-effort per instance.
const TTL_MS: Record<FxTimeframe, number> = {
  "5m": 2.5 * 60_000,
  "15m": 7 * 60_000,
  "30m": 12 * 60_000,
  "1h": 20 * 60_000,
  "4h": 45 * 60_000,
  "1d": 60 * 60_000,
};
const cache = new Map<string, { at: number; candles: Candle[]; source: FxSource }>();

function parseTime(dt: string): number {
  // timezone=UTC -> "2026-09-28 10:15:00" atau "2026-09-28" (1day)
  const iso = dt.length <= 10 ? `${dt}T00:00:00Z` : `${dt.replace(" ", "T")}Z`;
  return Date.parse(iso);
}

/** Candle dari Twelve Data (cadangan). Urut lama -> baru. */
async function fetchTwelveData(
  symbol: string,
  tf: FxTimeframe,
  deadline: number,
  outputsize: number
): Promise<Candle[]> {
  return withTwelveDataKey(deadline, async (key) => {
    const url =
      `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}` +
      `&interval=${INTERVAL[tf]}&outputsize=${outputsize}&timezone=UTC&order=DESC&apikey=${key}`;
    const res = await fetch(url, { cache: "no-store" });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* body bukan JSON */
    }
    // Twelve Data sering balas HTTP 200 dengan {"code":429,"status":"error"}.
    const code = Number(json?.code) || (!res.ok ? res.status : 0);
    if (json?.status === "error" || code) {
      throw new TwelveDataError(code || 500, String(json?.message ?? `HTTP ${res.status}`));
    }
    const rows: any[] = json?.values ?? [];
    if (!rows.length) throw new TwelveDataError(404, `Twelve Data ${symbol} ${tf}: kosong`);
    return rows
      .map((r) => ({
        openTime: parseTime(String(r.datetime)),
        open: parseFloat(r.open),
        high: parseFloat(r.high),
        low: parseFloat(r.low),
        close: parseFloat(r.close),
      }))
      .filter((c) => Number.isFinite(c.close) && Number.isFinite(c.high) && Number.isFinite(c.low))
      .reverse();
  });
}

/**
 * Ambil candle forex/gold (urut lama -> baru, sama seperti fetchKlines crypto).
 *
 * Urutan sumber:
 *   1. OANDA (utama, semua TF termasuk 4h native)
 *   2. Cadangan kalau OANDA gagal / tidak ada key / pair tidak ada di OANDA:
 *        - TF non-4h : Twelve Data (1 credit)
 *        - TF 4h     : Tiingo (kalau ada key), lalu gabungan 1h Twelve Data
 */
export async function fetchFxKlines(
  symbol: string,
  tf: FxTimeframe,
  deadline: number,
  outputsize = 400
): Promise<{ candles: Candle[]; source: FxSource }> {
  const ck = `${symbol}|${tf}|${outputsize}`;
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < TTL_MS[tf]) {
    return { candles: hit.candles, source: hit.source };
  }
  const done = (candles: Candle[], source: FxSource) => {
    cache.set(ck, { at: Date.now(), candles, source });
    return { candles, source };
  };

  // 1) OANDA
  let oandaErr: unknown = null;
  if (oandaAvailable()) {
    try {
      return done(await fetchOandaCandles(symbol, tf, Math.max(outputsize, 500)), "oanda");
    } catch (e) {
      oandaErr = e;
    }
  } else {
    oandaErr = new Error("OANDA tidak tersedia (key kosong / ditolak)");
  }

  // 2) Cadangan
  if (tf === "4h") {
    if (tiingoKeyCount()) {
      try {
        return done(await fetchTiingo4h(symbol), "tiingo");
      } catch {
        /* lanjut ke gabungan 1h */
      }
    }
    if (twelveDataKeyCount()) {
      const h1 = await fetchTwelveData(symbol, "1h", deadline, 900);
      return done(aggregateTo4h(h1), "twelvedata");
    }
    throw oandaErr;
  }

  if (!twelveDataKeyCount()) throw oandaErr;
  try {
    return done(await fetchTwelveData(symbol, tf, deadline, outputsize), "twelvedata");
  } catch (e: any) {
    // Dua-duanya gagal: tampilkan kedua penyebab biar gampang di-debug.
    throw new Error(
      `OANDA: ${String((oandaErr as any)?.message ?? oandaErr)} | Twelve Data: ${String(e?.message ?? e)}`
    );
  }
}
