// A voice recording as the local speech-to-text server reads it (§240): 16 kHz mono 16-bit PCM in a WAV file.
// The browser records in its own format (WebM/Opus, MP4/AAC); it decodes that itself and resamples it here, so the
// studio needs no audio converter.

export const SAMPLE_RATE = 16_000;
/** The studio refuses longer recordings; the composer stops recording by itself at this length. */
export const MAX_SECONDS = 120;

/** The message a recording sends: the words spoken, after any draft already typed, on a line of their own. */
export function withSpoken(draft: string, spoken: string): string {
  return draft.trim() ? `${draft.trimEnd()}\n${spoken}` : spoken;
}

/** Samples in [-1, 1] as a 16-bit PCM mono WAV file. */
export function encodeWav(samples: Float32Array, rate = SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per frame
  view.setUint16(34, 16, true); // bits per sample
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return bytes;
}

/** A recording in the browser's own format as a 16 kHz mono WAV file, at most MAX_SECONDS long. */
export async function recordingToWav(recording: Blob): Promise<Uint8Array<ArrayBuffer>> {
  const context = new AudioContext();
  let decoded: AudioBuffer;
  try { decoded = await context.decodeAudioData(await recording.arrayBuffer()); }
  finally { void context.close(); }
  const frames = Math.max(1, Math.ceil(Math.min(decoded.duration, MAX_SECONDS) * SAMPLE_RATE));
  // One output channel: the offline context mixes the recorded channels down as it resamples.
  const offline = new OfflineAudioContext(1, frames, SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  return encodeWav((await offline.startRendering()).getChannelData(0));
}
