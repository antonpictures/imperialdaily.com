"use client";

import { useEffect, useRef, useState } from "react";
import { Mic, VideoOff } from "lucide-react";
import type { DeviceOpt } from "@/lib/live/liveStore";
import { openOwnMic } from "@/lib/live/devices";
import { cn } from "@/lib/cn";
import { Select } from "@/components/ui";

// Device pickers, a self-preview and a mic meter — the Test check on Chat's
// home, where a call is tried without calling.


export function DeviceSelect({ icon: Icon, opts, value, onChange }: { icon: typeof Mic; opts: DeviceOpt[]; value?: string; onChange: (id: string) => void }) {
  if (!opts.length) return <p className="text-label text-faint">No device found</p>;
  const shown = value ?? opts[0]?.id ?? "";
  return (
    <label className="flex min-w-0 items-center gap-2 text-muted-foreground">
      <Icon className="size-3.5 shrink-0" />
      <Select value={shown} title={opts.find((o) => o.id === shown)?.label} onChange={(e) => onChange(e.target.value)} className="min-w-0 flex-1">
        {opts.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </Select>
    </label>
  );
}

// Live camera preview for the home's Test check. Opens its OWN stream (separate
// from the call) and releases it on unmount.
export function CameraPreview({ camId, onGranted }: { camId?: string; onGranted: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<"loading" | "on" | "denied">("loading");
  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    setState("loading");
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: camId ? { deviceId: { exact: camId } } : true });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        if (ref.current) ref.current.srcObject = stream;
        setState("on"); onGranted();
      } catch { if (!stopped) setState("denied"); }
    })();
    return () => { stopped = true; stream?.getTracks().forEach((t) => t.stop()); };
  }, [camId, onGranted]);
  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-hairline bg-track shadow-card">
      <video ref={ref} autoPlay muted playsInline className={cn("h-full w-full object-cover transition-opacity", state === "on" ? "opacity-100" : "opacity-0")} />
      {state !== "on" && (
        <div className="absolute inset-0 grid place-items-center gap-1 text-center">
          <VideoOff className="size-6 text-muted-foreground" />
          <p className="text-caption text-muted-foreground">{state === "denied" ? "Camera off or blocked" : "Starting camera…"}</p>
        </div>
      )}
    </div>
  );
}

// Live mic level for the home's Test check (own stream, released on unmount).
// The level goes straight to the bar, only when it moves: as React state it
// re-rendered at the display's rate and laid out the bar's width.
export function MicMeter({ micId, onGranted }: { micId?: string; onGranted: () => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    let stream: MediaStream | null = null, ctx: AudioContext | null = null, raf = 0, stopped = false, shown = 0;
    const unlock = new AbortController();
    setDenied(false);
    (async () => {
      try {
        stream = await openOwnMic(micId);
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        onGranted();
        ctx = new AudioContext();
        void ctx.resume().catch(() => {});
        if (ctx.state === "suspended") {
          const c = ctx;
          window.addEventListener("pointerdown", () => void c.resume().catch(() => {}), { once: true, signal: unlock.signal });
        }
        const analyser = ctx.createAnalyser(); analyser.fftSize = 512;
        ctx.createMediaStreamSource(stream).connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        const loop = () => {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
          const pct = Math.round(Math.min(1, Math.sqrt(sum / buf.length) * 3.5) * 100);
          if (pct !== shown && bar.current) { shown = pct; bar.current.style.transform = `translateX(${pct - 100}%)`; }
          raf = requestAnimationFrame(loop);
        };
        loop();
      } catch { if (!stopped) setDenied(true); }
    })();
    return () => { stopped = true; unlock.abort(); cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); ctx?.close().catch(() => {}); };
  }, [micId, onGranted]);
  return (
    <div className="flex min-w-[6rem] flex-1 items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/10">
        <div ref={bar} className="h-full rounded-full bg-success transition-transform duration-meter" style={{ transform: "translateX(-100%)" }} />
      </div>
      {denied && <span className="text-micro text-danger">mic blocked</span>}
    </div>
  );
}
