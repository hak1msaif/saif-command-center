"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, FlipHorizontal, Maximize, Minimize, Pause, Play, RotateCcw } from "lucide-react";
import type { ScriptLine, SectionKind } from "../lib/production";

interface Props { code: string; title: string; version: number; approved: boolean; lines: ScriptLine[]; hooks: Array<{ label: string; text: string }> }
type View = "all" | SectionKind;
const PREFS = "saif_prompter";

export function Teleprompter({ code, title, version, approved, lines, hooks }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>("all");
  const [size, setSize] = useState(48);
  const [speed, setSpeed] = useState(40);          // pixels per second
  const [countdownFrom, setCountdownFrom] = useState(3);
  const [mirror, setMirror] = useState(false);
  const [running, setRunning] = useState(false);
  const [count, setCount] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  const [altHook, setAltHook] = useState<string | null>(null);

  useEffect(() => {
    try {
      const p = JSON.parse(localStorage.getItem(PREFS) ?? "{}");
      if (p.size) setSize(p.size); if (p.speed) setSpeed(p.speed); if (p.mirror) setMirror(true); if (p.countdown !== undefined) setCountdownFrom(p.countdown);
    } catch { /* first use */ }
  }, []);
  useEffect(() => { localStorage.setItem(PREFS, JSON.stringify({ size, speed, mirror, countdown: countdownFrom })); }, [size, speed, mirror, countdownFrom]);

  // Smooth scrolling while running.
  useEffect(() => {
    if (!running) return;
    let last = performance.now(), frame = 0, carry = 0;
    const tick = (now: number) => {
      const el = scroller.current;
      if (el) {
        carry += (speed * (now - last)) / 1000;
        const step = Math.floor(carry);
        if (step) { el.scrollTop += step; carry -= step; }
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) setRunning(false);
      }
      last = now;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, speed]);

  // Countdown before starting.
  useEffect(() => {
    if (count === null) return;
    if (count <= 0) { setCount(null); setRunning(true); return; }
    const t = setTimeout(() => setCount(count - 1), 1000);
    return () => clearTimeout(t);
  }, [count]);

  const toggle = useCallback(() => {
    if (count !== null) { setCount(null); return; }
    if (running) { setRunning(false); return; }
    if (countdownFrom > 0) setCount(countdownFrom); else setRunning(true);
  }, [count, running, countdownFrom]);

  const reset = () => { setRunning(false); setCount(null); scroller.current?.scrollTo({ top: 0 }); };
  const fullscreen = async () => {
    if (document.fullscreenElement) await document.exitFullscreen(); else await root.current?.requestFullscreen?.();
  };
  useEffect(() => {
    const on = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest("input, select, textarea")) return;
      if (e.code === "Space") { e.preventDefault(); toggle(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); scroller.current?.scrollBy({ top: size * 1.5 }); }
      else if (e.key === "ArrowUp") { e.preventDefault(); scroller.current?.scrollBy({ top: -size * 1.5 }); }
      else if (e.key === "ArrowRight") setSpeed((s) => Math.min(200, s + 5));
      else if (e.key === "ArrowLeft") setSpeed((s) => Math.max(5, s - 5));
      else if (e.key === "+" || e.key === "=") setSize((s) => Math.min(120, s + 4));
      else if (e.key === "-") setSize((s) => Math.max(20, s - 4));
      else if (e.key.toLowerCase() === "m") setMirror((m) => !m);
      else if (e.key.toLowerCase() === "f") void fullscreen();
      else if (e.key === "Home") reset();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [toggle, size]);

  let shown = view === "all" ? lines : lines.filter((l) => l.section === view);
  if (altHook && (view === "all" || view === "hook")) {
    // Swap the spoken hook lines for the chosen alternative, for rehearsing a variant. The stored script is unchanged.
    const firstHook = shown.findIndex((l) => l.section === "hook" && l.kind === "spoken");
    if (firstHook >= 0) shown = [...shown.slice(0, firstHook), { ...shown[firstHook]!, text: altHook }, ...shown.slice(firstHook + 1).filter((l) => !(l.section === "hook" && l.kind === "spoken"))];
  }
  const ctl = "h-8 rounded-md border border-white/15 bg-black/60 px-2 text-xs text-white outline-none focus:border-red-500";

  return (
    <div ref={root} className="fixed inset-0 z-50 flex flex-col bg-black text-white">
      <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-zinc-950/95 px-3 py-2 text-xs">
        <Link href={`/production/${code}`} className="inline-flex items-center gap-1 text-zinc-400 hover:text-white"><ArrowLeft className="size-3.5" /> {code}</Link>
        <span className="hidden max-w-64 truncate text-zinc-500 md:inline">{title} · v{version}{approved ? "" : " · not approved"}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button onClick={toggle} className="inline-flex h-8 items-center gap-1 rounded-md bg-red-600 px-3 font-medium hover:bg-red-500" aria-label={running ? "Pause" : "Start"}>
            {running || count !== null ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}{running ? "Pause" : count !== null ? "Cancel" : "Start"}
          </button>
          <button onClick={reset} className={ctl} aria-label="Back to the top"><RotateCcw className="size-3.5" /></button>
          <select value={view} onChange={(e) => setView(e.target.value as View)} className={ctl} aria-label="Show">
            <option value="all">Whole script</option><option value="hook">Hooks</option><option value="story">Story beats</option><option value="cta">CTA</option>
          </select>
          {hooks.length > 0 && (
            <select value={altHook ?? ""} onChange={(e) => setAltHook(e.target.value || null)} className={ctl} aria-label="Hook to read">
              <option value="">Script hook</option>{hooks.map((h) => <option key={h.label} value={h.text}>Hook {h.label}</option>)}
            </select>
          )}
          <label className="flex items-center gap-1 text-zinc-400">Size<input type="range" min={20} max={120} value={size} onChange={(e) => setSize(Number(e.target.value))} aria-label="Font size" /></label>
          <label className="flex items-center gap-1 text-zinc-400">Speed<input type="range" min={5} max={200} value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Scroll speed" /></label>
          <select value={countdownFrom} onChange={(e) => setCountdownFrom(Number(e.target.value))} className={ctl} aria-label="Countdown">
            <option value={0}>No countdown</option><option value={3}>3 s countdown</option><option value={5}>5 s countdown</option><option value={10}>10 s countdown</option>
          </select>
          <button onClick={() => setMirror((m) => !m)} aria-pressed={mirror} className={`${ctl} ${mirror ? "border-red-500" : ""}`} aria-label="Mirror text"><FlipHorizontal className="size-3.5" /></button>
          <button onClick={() => void fullscreen()} className={ctl} aria-label="Full screen">{full ? <Minimize className="size-3.5" /> : <Maximize className="size-3.5" />}</button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <div className="pointer-events-none absolute inset-x-0 top-[35%] z-10 border-t border-red-500/40" aria-hidden />
        <div ref={scroller} data-prompter-scroll className="h-full overflow-y-auto px-[6vw]" style={{ scrollbarWidth: "none" }}>
          <div style={{ transform: mirror ? "scaleX(-1)" : undefined, fontSize: size, lineHeight: 1.35 }} className="mx-auto max-w-5xl pb-[70vh] pt-[35vh]">
            {shown.map((l) => l.kind === "heading" ? (
              <p key={l.n} className="mb-[0.3em] mt-[1em] font-semibold uppercase tracking-widest text-red-400" style={{ fontSize: Math.max(14, size * 0.35) }}>{l.text}</p>
            ) : l.kind === "direction" ? (
              <p key={l.n} className="my-[0.3em] rounded bg-amber-400/10 px-2 italic text-amber-300" style={{ fontSize: Math.max(14, size * 0.45) }}>{l.text}</p>
            ) : l.kind === "blank" ? <div key={l.n} style={{ height: "0.5em" }} /> : (
              <p key={l.n} className="font-medium">{l.text}</p>
            ))}
          </div>
        </div>
        {count !== null && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/70" aria-live="assertive">
            <span className="text-[25vh] font-bold tabular-nums">{count}</span>
          </div>
        )}
      </div>
      <p className="border-t border-white/10 bg-zinc-950 px-3 py-1.5 text-2xs text-zinc-500">Space start or pause · Up and Down scroll · Left and Right speed · + and − size · M mirror · F full screen · Home back to top</p>
    </div>
  );
}
