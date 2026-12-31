import type { ReactNode } from "react";

export function EmptyState({
  icon,
  title,
  hint,
}: {
  icon?: ReactNode;
  title: string;
  hint?: string;
}) {
  return (
    <div className="glass flex flex-col items-center justify-center gap-2 rounded-2xl px-6 py-16 text-center">
      {icon && <div className="text-dim">{icon}</div>}
      <div className="text-sm font-medium text-ink/90">{title}</div>
      {hint && (
        <div className="max-w-sm text-xs leading-relaxed text-dim">{hint}</div>
      )}
    </div>
  );
}

export function ErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="glass flex flex-col items-center justify-center gap-3 rounded-2xl border-rose-400/20 px-6 py-12 text-center">
      <div className="text-sm font-medium text-rose-300">
        Something went wrong
      </div>
      <div className="max-w-md break-all font-mono text-[11px] text-dim">
        {message}
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-full border border-accent/50 bg-accent/10 px-4 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/20"
        >
          Retry
        </button>
      )}
    </div>
  );
}
