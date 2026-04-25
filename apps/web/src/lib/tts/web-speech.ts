/**
 * Web Speech API wrapper used by the BrowserTTSProvider path. Drives an
 * approximate AI-side amplitude via setInterval so the sphere reacts even
 * though Web Speech doesn't expose an analysable audio stream.
 */
let ampTimer: ReturnType<typeof setInterval> | null = null;

/** Chrome populates `getVoices()` async — resolve once it's ready. */
function getVoices(timeoutMs = 1500): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      resolve([]);
      return;
    }
    const existing = window.speechSynthesis.getVoices();
    if (existing.length > 0) {
      resolve(existing);
      return;
    }
    const t = setTimeout(() => {
      window.speechSynthesis.onvoiceschanged = null;
      resolve(window.speechSynthesis.getVoices());
    }, timeoutMs);
    window.speechSynthesis.onvoiceschanged = () => {
      clearTimeout(t);
      window.speechSynthesis.onvoiceschanged = null;
      resolve(window.speechSynthesis.getVoices());
    };
  });
}

/** Warm up speechSynthesis inside the user-gesture callback. */
export function primeWebSpeech(): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  // A near-silent zero-length utterance unlocks subsequent speak() calls.
  try {
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    window.speechSynthesis.speak(u);
  } catch {
    /* ignore */
  }
}

export async function speakWithWebSpeech(
  text: string,
  hooks: { onStart?: () => void; onEnd?: () => void; onAmp?: (amp: number) => void } = {},
): Promise<void> {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    console.warn("[web-speech] speechSynthesis unavailable");
    return;
  }
  if (!text.trim()) return;
  cancelWebSpeech();

  const voices = await getVoices();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.05;
  u.pitch = 1.0;
  u.volume = 1.0;
  const preferred =
    voices.find((v) => /samantha|google us english|jenny|aria|natural/i.test(v.name)) ??
    voices.find((v) => v.lang?.toLowerCase().startsWith("en")) ??
    voices[0];
  if (preferred) u.voice = preferred;

  u.onstart = () => {
    hooks.onStart?.();
    ampTimer = setInterval(() => {
      const t = performance.now() / 1000;
      const amp = 0.35 + 0.4 * Math.abs(Math.sin(t * 8)) + 0.15 * Math.random();
      hooks.onAmp?.(Math.min(1, amp));
    }, 60);
  };
  const finish = () => {
    if (ampTimer) clearInterval(ampTimer);
    ampTimer = null;
    hooks.onAmp?.(0);
    hooks.onEnd?.();
  };
  u.onend = finish;
  u.onerror = (e) => {
    console.warn("[web-speech] error", e);
    finish();
  };

  // Chrome bug: if speechSynthesis was paused/idle for a while, speak() is no-op.
  // Resuming first reliably kicks it.
  window.speechSynthesis.resume();
  window.speechSynthesis.speak(u);
}

export function cancelWebSpeech(): void {
  if (typeof window === "undefined") return;
  window.speechSynthesis?.cancel();
  if (ampTimer) clearInterval(ampTimer);
  ampTimer = null;
}
