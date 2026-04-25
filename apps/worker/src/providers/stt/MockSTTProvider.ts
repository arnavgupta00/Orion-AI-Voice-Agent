import type { STTEvent, STTProvider } from "./STTProvider.js";

/** Echoes scripted transcripts. Used in tests and dev preset when no key. */
export class MockSTTProvider implements STTProvider {
  readonly name = "mock";
  private listeners = new Set<(event: STTEvent) => void>();
  async connect(): Promise<void> {}
  async sendAudio(_chunk: ArrayBuffer): Promise<void> {}
  onEvent(callback: (event: STTEvent) => void): void {
    this.listeners.add(callback);
  }
  async close(): Promise<void> {
    this.listeners.clear();
  }
  /** Test helper to inject a final transcript. */
  injectFinal(text: string) {
    for (const l of this.listeners) l({ type: "final", text });
  }
}
