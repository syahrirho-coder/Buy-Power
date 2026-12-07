"use client";

import { useState } from "react";

export type AiItem = {
  chainId: string;
  address: string;
  symbol: string;
  name: string;
  url: string;
  metrics: Record<string, number | string | boolean | null>;
};

type Pick = {
  symbol: string;
  name: string;
  chainId: string;
  address: string;
  url: string;
  verdict: "beli" | "pantau";
  confidence: number | null;
  reason: string;
  risk: string;
  security: { checked: boolean; source: string | null; warnings: string[] };
};

type AiResult = {
  model: string | null;
  considered: number;
  excluded: { symbol: string; reasons: string[] }[];
  picks: Pick[];
  summary: string;
};

/**
 * Tombol "Cari dengan Groq AI": kirim kandidat yang sedang tampil ke /api/ai-pick.
 * Server membuang token berisiko (likuiditas tipis, honeypot, dll) lebih dulu, baru AI memilih.
 */
export function AiPickBox({ getItems }: { getItems: () => AiItem[] }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiResult | null>(null);

  async function run() {
    const items = getItems();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/ai-pick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setResult(json);
    } catch (e: any) {
      setError(e.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="readme-box" style={{ marginBottom: 12 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <button className="refresh" onClick={run} disabled={loading}>
          {loading ? "AI sedang menyaring…" : "🤖 Cari token dengan Groq AI"}
        </button>
        <span className="tag-note">
          Prompt: “cari token yg wajib di beli dan beruntung tapi tidak merugi dan jatuh ke rugpull.”
        </span>
      </div>

      {error && (
        <div className="error-box" style={{ marginTop: 10 }}>
          {error}
        </div>
      )}

      {result && (
        <div style={{ marginTop: 12 }}>
          {result.summary && <div style={{ marginBottom: 8 }}>{result.summary}</div>}

          {result.picks.length === 0 && !result.summary && (
            <div className="tag-note">AI tidak menemukan token yang layak dari {result.considered} kandidat.</div>
          )}

          {result.picks.map((p) => (
            <div key={`${p.chainId}:${p.address}`} className="readme-box" style={{ marginTop: 8, marginBottom: 0 }}>
              <b>{p.symbol}</b> <span className="tag-note">{p.name} · {p.chainId}</span>{" "}
              <span className={`tf-badge ${p.verdict === "beli" ? "buy" : "neutral"}`}>{p.verdict}</span>
              {p.confidence !== null && <span className="tag-note"> · keyakinan {p.confidence}%</span>}
              <div style={{ marginTop: 4 }}>{p.reason}</div>
              <div className="tag-note" style={{ marginTop: 4 }}>⚠️ Risiko: {p.risk}</div>
              <div className="tag-note" style={{ marginTop: 4 }}>
                {p.security.checked
                  ? `🛡️ ${p.security.source}: ${p.security.warnings.length ? p.security.warnings.join(", ") : "tidak ada warning"}`
                  : "🛡️ Cek keamanan otomatis belum bisa diverifikasi untuk token ini — cek manual."}
              </div>
              <div style={{ marginTop: 6 }}>
                <a href={p.url} target="_blank" rel="noopener noreferrer" className="link-btn chart">
                  Buka di DexScreener
                </a>
              </div>
            </div>
          ))}

          <div className="tag-note" style={{ marginTop: 10 }}>
            {result.considered} token dianalisa AI
            {result.excluded.length > 0 &&
              ` · ${result.excluded.length} dibuang otomatis (${result.excluded
                .slice(0, 4)
                .map((e) => `${e.symbol}: ${e.reasons[0]}`)
                .join("; ")}${result.excluded.length > 4 ? "; …" : ""})`}
            {result.model && ` · model ${result.model}`}. Ini saringan, <b>bukan jaminan untung atau bebas rugpull</b> — AI
            hanya memilih dari data yang ada. DYOR sebelum beli.
          </div>
        </div>
      )}
    </div>
  );
}
