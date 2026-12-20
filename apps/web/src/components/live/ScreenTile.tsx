"use client";

import { useEffect, useRef, useState } from "react";
import { usePointerDrag } from "@/lib/usePointerDrag";
import { MonitorUp } from "lucide-react";

// A floating shared-screen tile. The tile takes the shared source's own shape
// (a portrait window stays portrait, a 16:9 screen stays 16:9), so the video
// fills it edge to edge with no black letterbox bars. Draggable, corner-
// resizable, clamped to the stage.
export function ScreenTile({ stream }: { stream: MediaStream | null }) {
  const vidRef = useRef<HTMLVideoElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: -1, y: -1 });
  const [aspect, setAspect] = useState(16 / 9); // shared source's width / height
  const [w, setW] = useState(560);
  const h = Math.round(w / aspect);

  useEffect(() => { if (vidRef.current) vidRef.current.srcObject = stream; }, [stream]);

  // Read the shared source's real shape off the video track: it decides the
  // tile's shape, so nothing is letterboxed and nothing is cropped.
  useEffect(() => {
    const v = vidRef.current;
    if (!v) return;
    const update = () => { if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight); };
    update();
    v.addEventListener("loadedmetadata", update);
    v.addEventListener("resize", update);
    return () => { v.removeEventListener("loadedmetadata", update); v.removeEventListener("resize", update); };
  }, [stream]);

  // Widest tile that still fits the stage at the stream's shape.
  const fitW = (ww: number, p: DOMRect) =>
    Math.max(160, Math.min(ww, p.width - 16, Math.max(120, p.height - 16) * aspect));

  // Spotlight on first mount: upper-centre of the stage.
  useEffect(() => {
    if (pos.x >= 0 || !boxRef.current?.parentElement) return;
    const p = boxRef.current.parentElement.getBoundingClientRect();
    const width = fitW(Math.round(p.width * 0.6), p);
    if (width !== w) setW(width);
    setPos({ x: Math.max(8, (p.width - width) / 2 + 60), y: Math.max(8, p.height * 0.14) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.x, w, aspect]);

  const clamp = (x: number, y: number, ww: number, hh: number) => {
    const p = boxRef.current?.parentElement?.getBoundingClientRect();
    if (!p) return { x, y };
    return { x: Math.max(8, Math.min(x, p.width - ww - 8)), y: Math.max(8, Math.min(y, p.height - hh - 8)) };
  };

  // Keep the tile on the stage when the window, the side panel or the stream's
  // shape changes its size.
  useEffect(() => {
    const parent = boxRef.current?.parentElement;
    if (!parent) return;
    const ro = new ResizeObserver(() => {
      const p = parent.getBoundingClientRect();
      const fit = fitW(w, p);
      if (fit !== w) setW(fit);
      setPos((q) => (q.x < 0 ? q : clamp(q.x, q.y, fit, Math.round(fit / aspect))));
    });
    ro.observe(parent);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, aspect]);

  const drag = usePointerDrag();
  const onDrag = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).dataset.resize) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY, ox = pos.x, oy = pos.y;
    const move = (ev: PointerEvent) => setPos(clamp(ox + (ev.clientX - sx), oy + (ev.clientY - sy), w, h));
    drag(move);
  };
  const onResize = (e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation();
    const sx = e.clientX, ow = w;
    const p = boxRef.current?.parentElement?.getBoundingClientRect();
    const maxW = p ? fitW(920, p) : 920;
    const move = (ev: PointerEvent) => setW(Math.max(240, Math.min(maxW, ow + (ev.clientX - sx))));
    drag(move);
  };

  return (
    <div ref={boxRef} onPointerDown={onDrag} data-interactive
      style={{ left: pos.x < 0 ? undefined : pos.x, top: pos.x < 0 ? 72 : pos.y, width: w, height: h, right: pos.x < 0 ? 16 : undefined, opacity: pos.x < 0 ? 0 : 1 }}
      className="group absolute z-10 cursor-grab touch-none overflow-hidden rounded-xl border border-border/60 bg-black shadow-pop active:cursor-grabbing">
      {stream
        ? <video ref={vidRef} autoPlay muted playsInline className="h-full w-full object-contain" />
        : <div className="grid h-full place-items-center text-muted-foreground"><MonitorUp className="size-6" /></div>}
      <span data-resize onPointerDown={onResize}
        className="absolute bottom-0 right-0 size-5 cursor-nwse-resize opacity-0 grip transition group-hover:opacity-100" />
    </div>
  );
}
