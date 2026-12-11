import { agentColors } from "../lib/agentTheme.ts";

const marks: Record<string, { path: string; filled?: boolean }> = {
  claude: { path: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M5.6 18.4 18.4 5.6M8.5 3.8l7 16.4M3.8 15.5l16.4-7" },
  codex: { path: "M12 3.5 19.5 7.8v8.4L12 20.5 4.5 16.2V7.8L12 3.5Zm-3.2 6.3L6.5 12l2.3 2.2m6.4-4.4L17.5 12l-2.3 2.2m-2.4-5.2-1.6 6" },
  gemini: { path: "M12 2.2Q13.2 10.8 21.8 12Q13.2 13.2 12 21.8Q10.8 13.2 2.2 12Q10.8 10.8 12 2.2Z", filled: true },
  deepseek: { path: "M3.5 13.2q4.8 2 8.6-3l4.8 3 3.6-3.8q1 10.6-8.6 10.6-5.6 0-8.4-6.8Zm3.8 1 2 1" },
  kimi: { path: "M15.5 4.2a7.8 7.8 0 1 0 4.3 13.2A6.5 6.5 0 0 1 15.5 4.2Z", filled: true },
  ollama: { path: "M6 20V5q1-3 3 1l1 4h4l2-6q2-2 2 1v13l-4 3H9ZM9 14h1m4 0h1" },
};

function resolveFamily(id: string): string {
  const family = id.toLowerCase().split("-")[0] ?? "";
  if (family === "antigravity" || family === "agy") return "gemini";
  if (family === "openai" || family === "gpt") return "codex";
  if (family === "moonshot") return "kimi";
  return family;
}

export function AgentAvatar({
  id,
  label = id,
  variant = "inline",
  pulse = false,
}: {
  id: string;
  label?: string;
  variant?: "inline" | "badge";
  pulse?: boolean;
}) {
  const entry = marks[resolveFamily(id)];
  const initial = Array.from(label.trim() || id)[0]?.toUpperCase() ?? "A";

  if (variant === "badge") {
    const colors = agentColors(id);
    return (
      <span
        aria-hidden="true"
        style={{ backgroundColor: colors.avatarBg }}
        className={`relative inline-flex h-9 w-9 shrink-0 select-none items-center justify-center rounded-xl text-white shadow-[0_2px_6px_rgba(26,24,22,0.14)] ring-1 ring-black/10 ${
          pulse ? "dot-pulse" : ""
        }`}
      >
        <svg viewBox="0 0 24 24" className="h-5 w-5">
          {entry ? (
            <path
              d={entry.path}
              fill={entry.filled ? "currentColor" : "none"}
              stroke={entry.filled ? "none" : "currentColor"}
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : (
            <text
              x="12"
              y="16.5"
              textAnchor="middle"
              fill="currentColor"
              fontSize="13.5"
              fontWeight="700"
              fontFamily="var(--font-sans)"
            >
              {initial}
            </text>
          )}
        </svg>
      </span>
    );
  }

  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4 shrink-0">
      {entry ? (
        <path
          d={entry.path}
          fill={entry.filled ? "currentColor" : "none"}
          stroke={entry.filled ? "none" : "currentColor"}
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <>
          <rect x="2" y="2" width="20" height="20" rx="4" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <text x="12" y="16.8" textAnchor="middle" fill="currentColor" fontSize="13" fontWeight="600" fontFamily="monospace">
            {initial}
          </text>
        </>
      )}
    </svg>
  );
}

export function UserAvatar({ label }: { label: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-9 w-9 shrink-0 select-none items-center justify-center rounded-xl bg-[var(--user-avatar-bg)] text-[12.5px] font-semibold text-[var(--user-avatar-fg)] shadow-[0_2px_6px_rgba(26,24,22,0.12)] ring-1 ring-black/10"
    >
      {Array.from(label.trim())[0] ?? "你"}
    </span>
  );
}
