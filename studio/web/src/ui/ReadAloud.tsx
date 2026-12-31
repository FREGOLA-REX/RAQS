// Read rendered prose using local system voices and ordinary audio playback. One player owns playback at a time.
import { useEffect, useState } from "react";
import { loadSession, request } from "../api.ts";
import { prepareSpeech, speechChunks, type SpeechText } from "./spoken.ts";
import { Icon } from "./icons.tsx";
import type { Format } from "../../../src/shared/formats.ts";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";

const copy = ui.readAloud;

type State = { owner?: string; phase?: "loading" | "playing" | "paused" | "ready" | "error"; error?: string; voice?: string; rate?: number; part?: number; parts?: number; position?: number; duration?: number };
let state: State = {};
let generation = 0;
let player: HTMLAudioElement | undefined;
let resumePlayback: (() => Promise<void>) | undefined;
const pending = new Set<AbortController>();
const listeners = new Set<() => void>();
type Availability = "checking" | "available" | "unavailable" | "error";
let availability: Availability = "checking";
let availabilityRead: Promise<void> | undefined;
const notify = () => { for (const listener of listeners) listener(); };
const update = (value: State) => { state = value; notify(); };
const checkAvailability = (): Promise<void> => {
  if (availabilityRead) return availabilityRead;
  if (availability === "checking" || availability === "error") { availability = "checking"; notify(); }
  const attempt: Promise<void> = loadSession().then(
    (session) => { availability = session.speech?.available === true ? "available" : "unavailable"; notify(); },
    () => { availability = "error"; notify(); },
  ).finally(() => { if (availabilityRead === attempt) availabilityRead = undefined; });
  availabilityRead = attempt;
  return attempt;
};
const online = () => { void checkAvailability(); };
const stop = () => {
  generation += 1;
  for (const request of pending) request.abort();
  pending.clear();
  if (player) { player.pause(); player.removeAttribute("src"); player.load(); player = undefined; }
  resumePlayback = undefined;
  update({ rate: state.rate });
};

async function start(owner: string, { text, language }: SpeechText) {
  stop();
  const token = generation;
  const chunks = speechChunks(text, language);
  let next = 0;
  type AudioSource = { url: string; voice: string };
  let prepared: { index: number; result: Promise<AudioSource> } | undefined;
  const render = (index: number) => {
    const abort = new AbortController();
    pending.add(abort);
    const result = request<AudioSource>("POST", "/api/speech", { text: chunks[index]!, language }, abort.signal).finally(() => pending.delete(abort));
    // A prefetched failure is reported when the next part is needed, without interrupting current speech.
    void result.catch(() => undefined);
    return result;
  };
  const play = async (): Promise<void> => {
    if (token !== generation) return;
    const index = next++;
    if (index >= chunks.length) { stop(); return; }
    update({ owner, phase: "loading", rate: state.rate ?? 1, part: index + 1, parts: chunks.length });
    try {
      const result = prepared?.index === index ? prepared.result : render(index);
      prepared = undefined;
      const audio = await result;
      if (token !== generation) return;
      const current = new Audio(audio.url); player = current;
      const owns = () => token === generation && player === current && index === next - 1;
      resumePlayback = () => !owns() ? Promise.resolve() : current.ended ? play() : current.play();
      const position = () => ({ position: Math.floor(current.currentTime), duration: Number.isFinite(current.duration) ? current.duration : undefined });
      const progress = () => {
        if (!owns()) return;
        const next = position();
        if (next.position !== state.position || next.duration !== state.duration) update({ ...state, ...next });
      };
      current.playbackRate = state.rate ?? 1;
      current.onloadedmetadata = progress;
      current.ontimeupdate = progress;
      current.onseeked = progress;
      current.onplaying = () => {
        if (!owns()) return;
        update({ owner, phase: "playing", voice: audio.voice, rate: current.playbackRate, part: index + 1, parts: chunks.length, ...position() });
        if (!prepared && index + 1 < chunks.length) prepared = { index: index + 1, result: render(index + 1) };
      };
      current.onpause = () => { if (owns() && !current.ended && state.phase !== "error") update({ ...state, phase: "paused" }); };
      current.onended = () => { if (owns() && state.phase !== "paused") void play(); };
      current.onerror = () => { if (owns()) update({ owner, phase: "error", rate: state.rate, error: copy.couldNotPlay }); };
      try { await current.play(); }
      catch (error) {
        if (!owns()) return;
        if (!current.error && error instanceof DOMException && error.name === "NotAllowedError") update({ owner, phase: "ready", voice: audio.voice, rate: current.playbackRate, part: index + 1, parts: chunks.length, ...position() });
        else if (state.phase !== "paused") update({ owner, phase: "error", rate: current.playbackRate, error: copy.couldNotPlay });
      }
    } catch (error) {
      if (token === generation) update({ owner, phase: "error", rate: state.rate, error: error instanceof Error ? error.message : copy.couldNotStart });
    }
  };
  await play();
}

export function ReadAloud({ id, text, format = "markdown" }: { id: string; text: string; format?: Format }) {
  const [value, setValue] = useState(state);
  const [supported, setSupported] = useState(availability);
  useEffect(() => {
    const changed = () => { setValue(state); setSupported(availability); };
    listeners.add(changed);
    if (listeners.size === 1) window.addEventListener("online", online);
    void checkAvailability();
    return () => {
      listeners.delete(changed);
      if (!listeners.size) window.removeEventListener("online", online);
      if (state.owner === id) stop();
    };
  }, [id, text, format]);
  const mine = value.owner === id;
  const active = mine && value.phase !== "error";
  const loading = active && value.phase === "loading";
  const toggle = async () => {
    if (!active) {
      const spoken = prepareSpeech(text, format);
      if (!spoken.text) { stop(); update({ owner: id, phase: "error", rate: state.rate, error: copy.nothingToRead }); return; }
      return await start(id, spoken);
    }
    if (value.phase === "playing") player?.pause();
    else if (state.owner === id && resumePlayback) {
      try { await resumePlayback(); }
      catch { update({ owner: id, phase: "error", rate: state.rate, error: copy.blocked }); }
    }
  };
  const retry = !active && supported === "error";
  const label = retry ? copy.retryAvailability : loading ? copy.preparing : active ? (value.phase === "playing" ? copy.pauseReading : copy.resumeReading) : copy.readAloud;
  const title = !active && supported === "checking" ? copy.checking : !active && supported === "unavailable" ? copy.unavailable : label;
  const seek = (position: number) => {
    if (state.owner !== id || !player || !Number.isFinite(player.duration)) return;
    try { player.currentTime = Math.max(0, Math.min(position, player.duration)); update({ ...state, position: Math.floor(player.currentTime), error: undefined }); }
    catch { update({ ...state, error: copy.positionFailed }); }
  };
  const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  return <span className="read-aloud" data-current={mine || undefined}>
    <span className="read-aloud-controls">
    <button className="button quiet small" aria-label={label} title={title} disabled={loading || (!active && (supported === "checking" || supported === "unavailable"))} onClick={() => retry ? void checkAvailability() : void toggle()}><Icon name={active ? (value.phase === "playing" ? "pause" : "play") : "speaker"} size={14} /> {retry ? common.actions.retry : active ? (value.phase === "playing" ? copy.pause : copy.resume) : copy.readAloud}</button>
    {active ? <>
      <button className="icon-button small" aria-label={copy.stop} title={copy.stop} onClick={stop}><Icon name="stop" size={13} /></button>
      <span role="status" className="faint">{loading ? copy.preparingAudio : value.phase === "ready" ? copy.ready : value.phase === "paused" ? copy.paused : copy.readingVoice(value.voice)}</span>
      {!loading ? <select className="inspector-select" aria-label={copy.speed} value={value.rate ?? 1} onChange={(event) => { const rate = Number(event.target.value); if (player) player.playbackRate = rate; update({ ...state, rate }); }}>{[0.8, 1, 1.2, 1.5].map((rate) => <option key={rate} value={rate}>{rate}×</option>)}</select> : null}
    </> : null}
    </span>
    {active && !loading && value.duration && value.duration > 0 ? <span className="read-aloud-position">
      <input type="range" aria-label={copy.positionLabel} aria-valuetext={`${value.parts && value.parts > 1 ? copy.partOf(value.part, value.parts) : ""}${copy.timeOf(clock(value.position ?? 0), clock(value.duration))}`} min={0} max={value.duration} step={1} value={Math.min(value.position ?? 0, value.duration)} onChange={(event) => seek(Number(event.target.value))} />
      <span className="faint">{value.parts && value.parts > 1 ? copy.partShort(value.part, value.parts) : ""}{clock(value.position ?? 0)} / {clock(value.duration)}</span>
    </span> : null}
    {mine && value.error ? <span role="status" className="faint">{value.error}</span> : null}
    {retry && !value.error ? <span role="status" className="faint">{copy.availabilityFailed}</span> : null}
  </span>;
}
