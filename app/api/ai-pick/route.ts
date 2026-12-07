import { NextRequest, NextResponse } from "next/server";
import { AI_PICK_PROMPT, NormItem, SYSTEM_PROMPT, sanitizeItems } from "@/lib/ai-pick";
import { getGroqUsage, groqJson, groqKeyCount } from "@/lib/groq";
import { checkTokenSecurity, SecurityReport } from "@/lib/token-security";
import { getHeliusUsage } from "@/lib/wallet-watch/sources/helius-keys";
import { mapWithConcurrency } from "@/lib/concurrency";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Batas minimum likuiditas (USD) supaya token yang likuiditasnya tipis (gampang di-rug / tidak bisa dijual)
// tidak pernah sampai ke AI. Hanya berlaku kalau data likuiditasnya ada.
const MIN_LIQUIDITY_USD = 10_000;
const MAX_CANDIDATES = 30;

export async function POST(req: NextRequest) {
  if (groqKeyCount() === 0) {
    return NextResponse.json(
      { error: "GROQ_API_KEYS belum di-set di environment (isi 1-10 key dipisah koma). Ambil gratis di https://console.groq.com/keys" },
      { status: 500 }
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body bukan JSON" }, { status: 400 });
  }
  const items = sanitizeItems(body?.items);
  if (!items.length) {
    return NextResponse.json({ error: "Tidak ada token untuk dianalisa. Klik Refresh dulu." }, { status: 400 });
  }

  // 1) Buang yang likuiditasnya tipis, ambil yang paling likuid dulu kalau kebanyakan.
  const excluded: { symbol: string; reasons: string[] }[] = [];
  const liquid = items.filter((it) => {
    const liq = it.metrics.liquidityUsd;
    if (typeof liq === "number" && liq < MIN_LIQUIDITY_USD) {
      excluded.push({ symbol: it.symbol, reasons: [`likuiditas $${Math.round(liq)} < $${MIN_LIQUIDITY_USD}`] });
      return false;
    }
    return true;
  });
  liquid.sort((a, b) => Number(b.metrics.liquidityUsd ?? 0) - Number(a.metrics.liquidityUsd ?? 0));
  const pool = liquid.slice(0, MAX_CANDIDATES);

  // 2) Cek keamanan (RugCheck / GoPlus). Yang fatal dibuang di kode, bukan diserahkan ke AI.
  const sec = new Map<NormItem, SecurityReport>();
  await mapWithConcurrency(pool, 6, async (it) => {
    sec.set(it, await checkTokenSecurity(it.chainId, it.address));
  });
  const safe = pool.filter((it) => {
    const s = sec.get(it)!;
    if (s.critical.length) {
      excluded.push({ symbol: it.symbol, reasons: s.critical });
      return false;
    }
    return true;
  });

  if (!safe.length) {
    return NextResponse.json({
      updatedAt: new Date().toISOString(),
      model: null,
      considered: 0,
      excluded,
      picks: [],
      summary: "Semua kandidat gugur di cek likuiditas/keamanan, jadi tidak ada yang dikirim ke AI.",
    });
  }

  // 3) Kirim ke Groq (key dirotasi otomatis).
  const candidates = safe.map((it, i) => ({
    id: `t${i + 1}`,
    chain: it.chainId,
    symbol: it.symbol,
    name: it.name,
    ...it.metrics,
    security: sec.get(it)!.checked
      ? { verified_by: sec.get(it)!.source, warnings: sec.get(it)!.warnings }
      : "belum terverifikasi (API cek keamanan tidak menjawab / chain tidak didukung)",
  }));

  try {
    const { json, model } = await groqJson([
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: `Instruksi user: ${AI_PICK_PROMPT}\n\nKandidat (JSON):\n${JSON.stringify(candidates)}`,
      },
    ]);

    const picks = (Array.isArray(json?.picks) ? json.picks : [])
      .slice(0, 5)
      .map((p: any) => {
        const idx = /^t(\d+)$/.exec(String(p?.id ?? ""));
        const it = idx ? safe[Number(idx[1]) - 1] : undefined;
        if (!it) return null; // id karangan AI -> buang
        const s = sec.get(it)!;
        const conf = Number(p?.confidence);
        return {
          symbol: it.symbol,
          name: it.name,
          chainId: it.chainId,
          address: it.address,
          url: it.url,
          verdict: p?.verdict === "beli" ? "beli" : "pantau",
          confidence: Number.isFinite(conf) ? Math.max(0, Math.min(100, Math.round(conf))) : null,
          reason: String(p?.reason ?? "").slice(0, 400),
          risk: String(p?.risk ?? "").slice(0, 400),
          security: { checked: s.checked, source: s.source, warnings: s.warnings },
        };
      })
      .filter(Boolean);

    return NextResponse.json({
      updatedAt: new Date().toISOString(),
      model,
      considered: safe.length,
      excluded,
      picks,
      summary: String(json?.summary ?? "").slice(0, 600),
      usage: getGroqUsage(),
      heliusUsage: getHeliusUsage(),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err), usage: getGroqUsage() }, { status: 502 });
  }
}
