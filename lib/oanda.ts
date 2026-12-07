import { Candle } from "./indicator";

/**
 * Sumber UTAMA forex & gold: OANDA v20 REST (akun practice / demo gratis).
 *
 * Env:
 *   OANDA_API_KEYS=token1,token2   (dipisah koma/spasi; 1 token juga boleh)
 *   OANDA_API_KEY=token            (opsional, digabung ke pool)
 *   OANDA_ENV=practice             (default "practice" -> api-fxpractice.oanda.com;
 *                                   isi "live" kalau tokennya dari akun live)
 *   OANDA_ACCOUNT_ID=101-xxx-...   (opsional; kalau diisi, daftar pair diambil otomatis
 *                                   dari OANDA = semua CURRENCY + METAL yang bisa kamu trade)
 *   OANDA_MAX_INSTRUMENTS=80       (opsional, batas jumlah pair hasil discovery)
 *
 * OANDA punya candle native untuk M5/M15/M30/H1/H4/D, jadi 4h tidak perlu
 * resample. Limit OANDA 120 request/detik, jauh di atas kebutuhan scan.
 */
export type OandaTf = "5m" | "15m" | "30m" | "1h" | "4h" | "1d";

const GRANULARITY: Record<OandaTf, string> = {
  "5m": "M5",
  "15m": "M15",
  "30m": "M30",
  "1h": "H1",
  "4h": "H4",
  "1d": "D",
};

export class OandaError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let keys: string[] | null = null;
let rr = 0;
// Key yang ditolak (401/403) di-cooldown supaya tidak buang request percuma.
const badUntil = new Map<string, number>();

function loadKeys(): string[] {
  if (keys) return keys;
  const raw = `${process.env.OANDA_API_KEYS ?? ""},${process.env.OANDA_API_KEY ?? ""}`;
  keys = [...new Set(raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))];
  return keys;
}

export function oandaKeyCount(): number {
  return loadKeys().length;
}

/** Ada minimal 1 key yang belum di-cooldown. */
export function oandaAvailable(): boolean {
  const now = Date.now();
  return loadKeys().some((k) => (badUntil.get(k) ?? 0) <= now);
}

export function oandaEnv(): "practice" | "live" {
  return String(process.env.OANDA_ENV ?? "practice").toLowerCase() === "live" ? "live" : "practice";
}

function baseUrl(): string {
  return oandaEnv() === "live" ? "https://api-fxtrade.oanda.com" : "https://api-fxpractice.oanda.com";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET ke OANDA dengan rotasi key. Lempar OandaError kalau semua key gagal. */
async function oandaGet(path: string): Promise<any> {
  const pool = loadKeys();
  if (!pool.length) throw new OandaError(500, "OANDA_API_KEYS belum di-set");

  let last: OandaError | null = null;
  for (let attempt = 0; attempt < pool.length + 1; attempt++) {
    const now = Date.now();
    const usable = pool.filter((k) => (badUntil.get(k) ?? 0) <= now);
    if (!usable.length) break;
    const key = usable[rr++ % usable.length];

    let res: Response;
    try {
      res = await fetch(`${baseUrl()}${path}`, {
        headers: {
          Authorization: `Bearer ${key}`,
          "Accept-Datetime-Format": "UNIX",
        },
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
      });
    } catch (e: any) {
      last = new OandaError(0, `OANDA jaringan: ${String(e?.message ?? e)}`);
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      badUntil.set(key, Date.now() + 10 * 60_000);
      last = new OandaError(
        res.status,
        `OANDA ${res.status}: token ditolak (cek OANDA_API_KEYS & OANDA_ENV=${oandaEnv()})`
      );
      continue;
    }
    if (res.status === 429) {
      last = new OandaError(429, "OANDA 429: kena rate limit");
      await sleep(400);
      continue;
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* bukan JSON */
    }
    if (!res.ok) {
      // 400 biasanya instrumen tidak ada di akun ini -> jangan coba key lain.
      throw new OandaError(res.status, String(json?.errorMessage ?? `OANDA HTTP ${res.status}`));
    }
    return json;
  }
  throw last ?? new OandaError(500, "OANDA: semua key gagal");
}

/** "XAU/USD" -> "XAU_USD" */
const oandaInstrument = (symbol: string) => symbol.replace("/", "_");

/** Candle OANDA (urut lama -> baru), harga mid. */
export async function fetchOandaCandles(symbol: string, tf: OandaTf, count = 500): Promise<Candle[]> {
  const path =
    `/v3/instruments/${oandaInstrument(symbol)}/candles` +
    `?granularity=${GRANULARITY[tf]}&count=${count}&price=M`;
  const json = await oandaGet(path);
  const rows: any[] = json?.candles ?? [];
  const candles: Candle[] = rows
    .filter((r) => r?.mid)
    .map((r) => ({
      openTime: Math.round(Number(r.time) * 1000),
      open: parseFloat(r.mid.o),
      high: parseFloat(r.mid.h),
      low: parseFloat(r.mid.l),
      close: parseFloat(r.mid.c),
    }))
    .filter((c) => [c.openTime, c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.openTime - b.openTime);
  if (!candles.length) throw new OandaError(404, `OANDA ${symbol} ${tf}: kosong`);
  return candles;
}

export type OandaInstrumentInfo = { name: string; displayName: string; type: string };

let listCache: { at: number; items: OandaInstrumentInfo[] } | null = null;

/** Semua instrumen CURRENCY + METAL di akun (butuh OANDA_ACCOUNT_ID). Cache 6 jam. */
export async function listOandaInstruments(): Promise<OandaInstrumentInfo[]> {
  const acc = (process.env.OANDA_ACCOUNT_ID ?? "").trim();
  if (!acc) return [];
  if (listCache && Date.now() - listCache.at < 6 * 3600_000) return listCache.items;
  const json = await oandaGet(`/v3/accounts/${encodeURIComponent(acc)}/instruments`);
  const items: OandaInstrumentInfo[] = (json?.instruments ?? [])
    .filter((i: any) => i?.type === "CURRENCY" || i?.type === "METAL")
    .map((i: any) => ({
      name: String(i.name),
      displayName: String(i.displayName ?? String(i.name).replace("_", "/")),
      type: String(i.type),
    }));
  if (items.length) listCache = { at: Date.now(), items };
  return items;
}
