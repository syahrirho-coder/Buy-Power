import { KeyPoolError, createKeyPool } from "@/lib/key-pool";

// Groq (OpenAI-compatible) dengan ROTASI KEY. Isi GROQ_API_KEYS=key1,key2,... (maks 10,
// GROQ_API_KEY tunggal tetap didukung). Key kena 429/401/5xx otomatis cooldown dan
// request diulang ke key lain. Free tier Groq ~30 request/menit per key -> jeda 2.2 dtk/key.
const groqKeys = createKeyPool({
  name: "Groq",
  listEnv: "GROQ_API_KEYS",
  singleEnv: "GROQ_API_KEY",
  maxKeys: 10,
  minGapMs: Number(process.env.GROQ_MIN_GAP_MS) || 2200,
  signupHint: "Daftar gratis & ambil key di https://console.groq.com/keys",
});

export const getGroqUsage = groqKeys.usage;
export const groqKeyCount = groqKeys.keyCount;

// llama-3.3-70b-versatile & llama-3.1-8b-instant sudah di-deprecate Groq (shutdown 16 Agu 2026).
// Default sekarang openai/gpt-oss-120b (production, pengganti resmi yang direkomendasikan Groq).
// GROQ_MODEL boleh berisi beberapa model dipisah koma = urutan fallback kalau model pertama
// ditolak (dihapus / tidak ada). Contoh: GROQ_MODEL=openai/gpt-oss-120b,qwen/qwen3.8-27b
const DEFAULT_MODELS = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"];
export const GROQ_MODELS = (process.env.GROQ_MODEL ?? "")
  .split(/[,\s]+/)
  .map((m: string) => m.trim())
  .filter(Boolean);
if (!GROQ_MODELS.length) GROQ_MODELS.push(...DEFAULT_MODELS);
export const GROQ_MODEL = GROQ_MODELS[0];

class ModelRejectedError extends Error {}

export type ChatMessage = { role: "system" | "user"; content: string };

/** Panggil Groq dalam mode JSON; kembalikan objek hasil parse. Model gagal (dihapus/tidak ada) -> coba model berikutnya. */
export async function groqJson(messages: ChatMessage[]): Promise<{ json: any; model: string }> {
  let lastErr: unknown;
  for (const model of GROQ_MODELS) {
    try {
      return await groqJsonWith(model, messages);
    } catch (e) {
      if (e instanceof ModelRejectedError) {
        lastErr = e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr ?? new Error("Tidak ada model Groq yang bisa dipakai");
}

async function groqJsonWith(model: string, messages: ChatMessage[]): Promise<{ json: any; model: string }> {
  return groqKeys.withKey(async (key) => {
    let res: Response;
    try {
      res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.2,
          // gpt-oss = model reasoning: token "berpikir" ikut dihitung, jadi budget dilonggarkan
          // dan effort diturunkan ke low supaya cepat (reasoning_effort hanya dikirim ke gpt-oss).
          max_completion_tokens: 4000,
          ...(model.startsWith("openai/gpt-oss") ? { reasoning_effort: "low" } : {}),
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (e: any) {
      throw new KeyPoolError(`Groq jaringan: ${String(e?.message ?? e)}`, { rotate: true, cooldownMs: 5_000 });
    }

    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      throw new KeyPoolError("Groq 429: kena rate limit", {
        rotate: true,
        cooldownMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 30_000,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new KeyPoolError(`Groq ${res.status}: API key ditolak`, { rotate: true, cooldownMs: 60 * 60_000 });
    }
    if (res.status >= 500) {
      throw new KeyPoolError(`Groq ${res.status}: server error`, { rotate: true, cooldownMs: 15_000 });
    }

    let body: any = null;
    try {
      body = await res.json();
    } catch {
      /* bukan JSON */
    }
    if (!res.ok) {
      const msg = String(body?.error?.message ?? `Groq HTTP ${res.status}`);
      if (res.status === 404 || /model/i.test(String(body?.error?.code ?? "") + msg)) {
        throw new ModelRejectedError(`Model ${model} ditolak Groq: ${msg}`);
      }
      throw new Error(msg);
    }

    const text: string = body?.choices?.[0]?.message?.content ?? "";
    try {
      return { json: JSON.parse(text), model: String(body?.model ?? model) };
    } catch {
      throw new Error("Groq membalas bukan JSON valid");
    }
  });
}
