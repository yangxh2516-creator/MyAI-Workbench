import { useEffect, useRef } from "react";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && typeof dialog.showModal === "function" && !dialog.open) {
      try { dialog.showModal(); } catch { /* fallback for environments without top-layer modal */ }
    }
    cancelBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCancelRef.current();
        return;
      }
      if (e.key === "Tab") {
        const focusables = [cancelBtnRef.current, confirmBtnRef.current].filter(
          (el): el is HTMLButtonElement => el !== null && !el.disabled,
        );
        if (!focusables.length) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !focusables.includes(active as HTMLButtonElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !focusables.includes(active as HTMLButtonElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (dialog && dialog.open && typeof dialog.close === "function") {
        dialog.close();
      }
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) prev.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      open={typeof HTMLDialogElement === "undefined" || typeof HTMLDialogElement.prototype.showModal !== "function" ? true : undefined}
      aria-modal="true"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === dialogRef.current) onCancel();
      }}
      className="m-auto w-[min(92vw,24rem)] rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-0 text-[var(--text-primary)] shadow-[0_16px_40px_rgba(26,24,22,0.18)] backdrop:bg-black/35 backdrop:backdrop-blur-[1px]"
    >
      <div className="p-5">
        <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">{title}</h3>
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">{message}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onCancel}
            className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            onClick={onConfirm}
            className={`cursor-pointer rounded-lg px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--on-primary)] transition ${
              danger
                ? "bg-[var(--status-err)] hover:opacity-90"
                : "bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)]"
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
