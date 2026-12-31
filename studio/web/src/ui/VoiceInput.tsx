// The composer's microphone (§240): speak a message instead of typing it. One press records, the next stops; the
// studio writes the words down on this computer and the composer sends them as if they were typed. Shown only when
// the studio has its local speech-to-text server.
import { useEffect, useRef, useState } from "react";
import { ApiError, loadSession, transcribe } from "../api.ts";
import { locale } from "../i18n/locale.ts";
import { ui } from "../i18n/ui.ts";
import { Icon } from "./icons.tsx";
import { MAX_SECONDS, recordingToWav } from "./recording.ts";

const copy = ui.voiceInput;
const TICK_MS = 250;

let installed: Promise<boolean> | undefined;
const checkInstalled = (): Promise<boolean> => installed ??= loadSession().then(
  (session) => session.transcription?.available === true,
  () => { installed = undefined; return false; },
);

type Recording = { recorder: MediaRecorder; stream: MediaStream; chunks: Blob[]; keep: boolean; timer: number };

export function VoiceInput({ disabled, onText }: { disabled: boolean; onText(text: string): void }) {
  const [shown, setShown] = useState(false);
  const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "transcribing">("idle");
  const [seconds, setSeconds] = useState(0);
  const [note, setNote] = useState<string>();
  const recording = useRef<Recording>(undefined);
  const pending = useRef<AbortController>(undefined);
  const mounted = useRef(true);
  const deliver = useRef(onText);
  deliver.current = onText;

  useEffect(() => {
    mounted.current = true;
    void checkInstalled().then((value) => { if (mounted.current) setShown(value); });
    return () => {
      mounted.current = false;
      end(false);
      pending.current?.abort();
    };
  }, []);

  /** Stop recording: `keep` sends what was said, otherwise it is dropped. */
  const end = (keep: boolean) => {
    const current = recording.current;
    if (!current) return;
    current.keep = keep;
    if (current.recorder.state !== "inactive") current.recorder.stop();
  };

  const finish = async (audio: Blob) => {
    if (!audio.size) { setNote(copy.nothingHeard); setPhase("idle"); return; }
    setPhase("transcribing");
    const controller = new AbortController();
    pending.current = controller;
    try {
      const text = (await transcribe(await recordingToWav(audio), locale, controller.signal)).trim();
      if (controller.signal.aborted) return;
      if (text) deliver.current(text);
      else setNote(copy.nothingHeard);
    } catch (error) {
      // The studio's reason when it gave one; the browser's own errors (decoding, network) are in its language, not the UI's.
      if (!controller.signal.aborted) setNote(error instanceof ApiError && error.message ? error.message : copy.failed);
    } finally {
      if (pending.current === controller) { pending.current = undefined; setPhase("idle"); }
    }
  };

  const start = async () => {
    setNote(undefined);
    setPhase("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      setNote(name === "NotAllowedError" || name === "SecurityError" ? copy.denied : name === "NotFoundError" ? copy.noMicrophone : copy.failed);
      setPhase("idle");
      return;
    }
    const release = () => { for (const track of stream.getTracks()) track.stop(); };
    if (!mounted.current) { release(); return; }
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream);
      recorder.start();
    } catch {
      // Without this the microphone would stay on with nothing recording it.
      release();
      setNote(copy.failed);
      setPhase("idle");
      return;
    }
    const began = Date.now();
    const current: Recording = { recorder, stream, chunks: [], keep: true, timer: 0 };
    recorder.ondataavailable = (event) => { if (event.data.size) current.chunks.push(event.data); };
    recorder.onstop = () => {
      window.clearInterval(current.timer);
      release();
      if (recording.current === current) recording.current = undefined;
      if (current.keep && mounted.current) void finish(new Blob(current.chunks, { type: recorder.mimeType }));
      else setPhase("idle");
    };
    current.timer = window.setInterval(() => {
      const elapsed = (Date.now() - began) / 1000;
      if (elapsed >= MAX_SECONDS) { end(true); return; }
      if (document.visibilityState === "hidden") return;
      setSeconds(Math.floor(elapsed));
    }, TICK_MS);
    recording.current = current;
    setSeconds(0);
    setPhase("recording");
  };

  if (!shown) return null;
  const supported = typeof MediaRecorder !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  if (phase === "recording") {
    return <span className="voice-input recording">
      <button type="button" className="icon-button" aria-label={copy.cancel} title={copy.cancel} onClick={() => end(false)}><Icon name="close" size={14} /></button>
      {/* A timer region is not read out on every tick, unlike a status. */}
      <span className="voice-input-status" role="timer"><span className="voice-input-dot" aria-hidden="true" />{copy.listening(clock)}</span>
      <button type="button" className="voice-input-stop" aria-label={copy.stop} title={copy.stop} onClick={() => end(true)}><Icon name="stop" size={12} /></button>
    </span>;
  }
  const busy = phase !== "idle";
  return <span className="voice-input">
    {phase === "transcribing" ? <span className="voice-input-status faint" role="status">{copy.transcribing}</span> : note ? <span className="voice-input-status faint" role="status">{note}</span> : null}
    <button type="button" className="icon-button" aria-label={copy.start} title={supported ? copy.start : copy.unsupported} disabled={disabled || busy || !supported} onClick={() => void start()}>
      {busy ? <span className="spinner" /> : <Icon name="mic" size={16} />}
    </button>
  </span>;
}
