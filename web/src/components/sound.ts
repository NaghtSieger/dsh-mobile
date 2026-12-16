// Synthesized Web Audio API chimes for turn completion & approval alerts (zero external .mp3 dependency)

let sharedAudioCtx: AudioContext | null = null;
let unlocked = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return sharedAudioCtx;
}

export function unlockAudioOnGesture(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().then(() => {
      unlocked = true;
    }).catch(() => undefined);
  } else {
    unlocked = true;
  }
}

export function installAudioUnlockListener(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handler = () => {
    unlockAudioOnGesture();
    if (unlocked) {
      window.removeEventListener('pointerdown', handler);
      window.removeEventListener('keydown', handler);
    }
  };
  window.addEventListener('pointerdown', handler, { passive: true });
  window.addEventListener('keydown', handler, { passive: true });
  return () => {
    window.removeEventListener('pointerdown', handler);
    window.removeEventListener('keydown', handler);
  };
}

export function playAgentChime(
  kind: 'complete' | 'approval' | 'question' | 'error' = 'complete',
  volume = 0.45,
): void {
  const ctx = getAudioContext();
  if (!ctx || volume <= 0) return;
  const vol = Math.max(0.02, Math.min(1, volume)) * 0.22;

  const notes: Array<{ freq: number; delay: number; dur: number; type: OscillatorType }> =
    kind === 'approval'
      ? [
          { freq: 660, delay: 0, dur: 0.11, type: 'triangle' },
          { freq: 880, delay: 0.12, dur: 0.18, type: 'triangle' },
        ]
      : kind === 'question'
        ? [
            { freq: 523.25, delay: 0, dur: 0.09, type: 'sine' },
            { freq: 783.99, delay: 0.1, dur: 0.16, type: 'triangle' },
          ]
        : kind === 'error'
          ? [
              { freq: 320, delay: 0, dur: 0.12, type: 'sawtooth' },
              { freq: 240, delay: 0.13, dur: 0.18, type: 'sawtooth' },
            ]
          : [
              { freq: 587.33, delay: 0, dur: 0.09, type: 'sine' },
              { freq: 880, delay: 0.09, dur: 0.16, type: 'sine' },
            ];

  const schedule = () => {
    // Read currentTime after resume() resolves so the first iOS Safari chime is scheduled on a running context.
    const now = ctx.currentTime;
    for (const n of notes) {
      try {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = n.type;
        osc.frequency.setValueAtTime(n.freq, now + n.delay);
        gain.gain.setValueAtTime(0.0001, now + n.delay);
        gain.gain.exponentialRampToValueAtTime(vol, now + n.delay + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + n.delay + n.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + n.delay);
        osc.stop(now + n.delay + n.dur + 0.02);
      } catch {
        // ignore audio node errors
      }
    }
  };

  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => {
        unlocked = true;
        schedule();
      })
      .catch(() => undefined);
  } else {
    unlocked = true;
    schedule();
  }
}
