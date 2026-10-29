/** Голоса SpeechKit v3, проверенные запросами: какие роли каждый из них принимает. */
export const VOICES: Record<string, string[]> = {
  alexander: ["good", "neutral"],
  kirill: ["good", "neutral"],
  ermil: ["good", "neutral"],
  zahar: ["good", "neutral"],
  anton: ["good", "neutral"],
  marina: ["neutral"],
  alena: ["good", "neutral"],
  jane: ["good", "neutral"],
  dasha: ["good", "neutral"],
  masha: ["good", "neutral"],
};

export const FEMALE_VOICES = ["marina", "alena", "jane", "dasha", "masha"];

export type VoiceSettings = { voice: string; role: string; speed: number };
export const DEFAULT_VOICE: VoiceSettings = { voice: "alexander", role: "good", speed: 1.1 };

/** Берём только то, что сервер знает: из браузера может прийти что угодно. */
export function cleanVoice(v: { voice?: unknown; role?: unknown; speed?: unknown }, base: VoiceSettings = DEFAULT_VOICE): VoiceSettings {
  const voice = typeof v.voice === "string" && VOICES[v.voice] ? v.voice : base.voice;
  const roles = VOICES[voice]!;
  const role = typeof v.role === "string" && roles.includes(v.role) ? v.role : roles.includes(base.role) ? base.role : roles[0]!;
  const sp = Number(v.speed);
  const speed = Number.isFinite(sp) ? Math.min(1.4, Math.max(0.8, sp)) : base.speed;
  return { voice, role, speed };
}
