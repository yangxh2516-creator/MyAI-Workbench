import { useEffect, useState } from "react";

export interface LightBeamEvent {
  id: string;
  sourceSelector: string;
  targetSelector: string;
  color: string;
}

interface ActiveArc {
  id: string;
  d: string;
  color: string;
}

export function LightBeamOverlay({ beams, onDone }: { beams: readonly LightBeamEvent[]; onDone: (id: string) => void }) {
  const [arcs, setArcs] = useState<ActiveArc[]>([]);

  useEffect(() => {
    if (!beams.length) return;
    if (typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      for (const b of beams) onDone(b.id);
      return;
    }
    const timers: number[] = [];
    const nextArcs: ActiveArc[] = [];
    for (const beam of beams) {
      const src = document.querySelector(beam.sourceSelector)?.getBoundingClientRect();
      const dst = document.querySelector(beam.targetSelector)?.getBoundingClientRect();
      if (!src || !dst || (!src.width && !src.height) || (!dst.width && !dst.height)) {
        onDone(beam.id);
        continue;
      }
      const x1 = src.right - 8;
      const y1 = src.top + src.height / 2;
      const x2 = dst.left + 8;
      const y2 = dst.top + dst.height / 2;
      const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      nextArcs.push({ id: beam.id, d, color: beam.color });
      timers.push(window.setTimeout(() => onDone(beam.id), 1100));
    }
    setArcs(nextArcs);
    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [beams, onDone]);

  if (!arcs.length) return null;
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-40 h-full w-full overflow-visible"
    >
      <style>{`
        @keyframes myai-beam-dash {
          0% { stroke-dashoffset: 100; opacity: 0; }
          18% { opacity: 0.9; }
          85% { opacity: 0.75; }
          100% { stroke-dashoffset: -100; opacity: 0; }
        }
      `}</style>
      {arcs.map((arc) => (
        <g key={arc.id}>
          <path
            d={arc.d}
            fill="none"
            stroke={arc.color}
            strokeWidth={4}
            strokeOpacity={0.18}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray="34 100"
            style={{ animation: "myai-beam-dash 1.05s cubic-bezier(0.22, 1, 0.36, 1) forwards" }}
          />
          <path
            d={arc.d}
            fill="none"
            stroke={arc.color}
            strokeWidth={1.75}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray="28 100"
            style={{ animation: "myai-beam-dash 1.05s cubic-bezier(0.22, 1, 0.36, 1) forwards" }}
          />
        </g>
      ))}
    </svg>
  );
}
