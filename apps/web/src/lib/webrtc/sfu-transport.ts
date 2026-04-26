/**
 * SfuTransport — bridges the browser's microphone and a single remote
 * audio track over a Cloudflare Realtime SFU session.
 *
 * Topology:
 *   - One RTCPeerConnection with two transceivers (sendonly mic, recvonly AI).
 *   - SDP offer is POSTed to `/session/:id/sfu/connect`; the worker
 *     provisions the SFU session + adapters and returns an answer.
 *   - The remote AI track auto-plays through an internal `<audio>` element
 *     and exposes an AnalyserNode for amplitude visualisation.
 *
 * This is the production audio transport. Latency from "TTS first byte"
 * to "browser speaker" is dominated by SFU jitter buffer (~60-120 ms),
 * which is why we prefer this over PCM-over-WebSocket.
 */

export interface SfuTransportEvents {
  onAiTrack?: (stream: MediaStream) => void;
  onConnected?: () => void;
  onError?: (err: unknown) => void;
}

export class SfuTransport {
  private pc: RTCPeerConnection | null = null;
  private micStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private audioCtx: AudioContext | null = null;
  /** Analyser fed by the remote AI track. Drives the AI-side sphere viz. */
  aiAnalyser: AnalyserNode | null = null;
  /** Analyser fed by the local mic. Drives the user-side sphere viz. */
  userAnalyser: AnalyserNode | null = null;

  setMicMuted(muted: boolean): void {
    this.micStream?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  }

  async start(workerBaseUrl: string, sessionId: string, events: SfuTransportEvents = {}): Promise<void> {
    try {
      // --- Mic ---
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      const micTrack = this.micStream.getAudioTracks()[0]!;

      // --- Peer connection ---
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
        bundlePolicy: "max-bundle",
      });
      this.pc = pc;
      // Transceiver order MUST match the worker's expectation:
      //   m-section 0 = mic (sendonly)
      // The AI recvonly m-section is added by the SFU during the
      // renegotiation step below (push and pull cannot share one
      // /tracks/new request).
      pc.addTransceiver(micTrack, { direction: "sendonly" });

      pc.addEventListener("track", (ev) => {
        const stream = ev.streams[0] ?? new MediaStream([ev.track]);
        this.remoteStream = stream;
        this.attachRemoteStream(stream);
        events.onAiTrack?.(stream);
      });

      // --- Offer / answer through worker ---
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      // Wait for ICE gathering to complete so the SDP we POST contains
      // candidates (Cloudflare SFU supports trickle, but bundling them
      // is a single-RTT shortcut).
      await waitForIceComplete(pc, 1500);

      const res = await fetch(`${workerBaseUrl}/session/${sessionId}/sfu/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sdp: pc.localDescription?.sdp ?? offer.sdp }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`sfu connect ${res.status}: ${text.slice(0, 200)}`);
      }
      const { sdp } = (await res.json()) as { sdp: string };
      await pc.setRemoteDescription({ type: "answer", sdp });

      // Wait for ICE/DTLS connectivity to the SFU. The SFU rejects
      // adding remote tracks until its PeerConnection with us is fully
      // connected ("Session is not ready yet" / 425). Once connected we
      // POST /sfu/pull, which causes the SFU to add a recvonly AI
      // m-section and return a renegotiation offer for us to answer.
      await waitForPcConnected(pc, 8000);

      const pullRes = await fetch(`${workerBaseUrl}/session/${sessionId}/sfu/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!pullRes.ok) {
        const text = await pullRes.text().catch(() => "");
        throw new Error(`sfu pull ${pullRes.status}: ${text.slice(0, 200)}`);
      }
      const { sdp: offerSdp } = (await pullRes.json()) as { sdp: string };
      await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceComplete(pc, 1500);
      const renRes = await fetch(`${workerBaseUrl}/session/${sessionId}/sfu/renegotiate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sdp: pc.localDescription?.sdp ?? answer.sdp }),
      });
      if (!renRes.ok) {
        const text = await renRes.text().catch(() => "");
        throw new Error(`sfu renegotiate ${renRes.status}: ${text.slice(0, 200)}`);
      }

      // --- Local mic analyser for viz ---
      this.audioCtx = new AudioContext();
      const micSrc = this.audioCtx.createMediaStreamSource(this.micStream);
      this.userAnalyser = this.audioCtx.createAnalyser();
      this.userAnalyser.fftSize = 512;
      micSrc.connect(this.userAnalyser);

      events.onConnected?.();
    } catch (err) {
      events.onError?.(err);
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.pc?.getSenders().forEach((s) => s.track?.stop());
    this.pc?.close();
    this.pc = null;
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
    this.remoteStream = null;
    if (this.audioEl) {
      this.audioEl.pause();
      this.audioEl.srcObject = null;
      this.audioEl.remove();
      this.audioEl = null;
    }
    await this.audioCtx?.close();
    this.audioCtx = null;
    this.aiAnalyser = null;
    this.userAnalyser = null;
  }

  private attachRemoteStream(stream: MediaStream): void {
    // Auto-play the AI audio. Chrome requires the element to be in the
    // document for autoplay to honour the user-gesture grant from start().
    if (!this.audioEl) {
      this.audioEl = document.createElement("audio");
      this.audioEl.autoplay = true;
      this.audioEl.style.display = "none";
      document.body.appendChild(this.audioEl);
    }
    this.audioEl.srcObject = stream;
    void this.audioEl.play().catch((err) => console.warn("ai audio play blocked:", err));

    // Wire an analyser so VoiceSphere can react to the AI's voice.
    if (this.audioCtx) {
      const src = this.audioCtx.createMediaStreamSource(stream);
      const an = this.audioCtx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      this.aiAnalyser = an;
    }
  }
}

function waitForIceComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    pc.addEventListener("icegatheringstatechange", check);
    const timer = setTimeout(done, timeoutMs);
  });
}

function waitForPcConnected(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      pc.removeEventListener("connectionstatechange", check);
      pc.removeEventListener("iceconnectionstatechange", check);
      clearTimeout(timer);
    };
    const check = () => {
      const cs = pc.connectionState;
      const ics = pc.iceConnectionState;
      if (cs === "connected" || ics === "connected" || ics === "completed") {
        cleanup();
        resolve();
      } else if (cs === "failed" || ics === "failed") {
        cleanup();
        reject(new Error(`pc connection failed (cs=${cs} ics=${ics})`));
      }
    };
    pc.addEventListener("connectionstatechange", check);
    pc.addEventListener("iceconnectionstatechange", check);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`pc not connected after ${timeoutMs}ms (cs=${pc.connectionState} ics=${pc.iceConnectionState})`));
    }, timeoutMs);
  });
}
