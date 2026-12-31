export function SkeletonCard({ className = "" }: { className?: string }) {
  return (
    <div className={`glass rounded-2xl p-4 ${className}`}>
      <div className="skeleton h-3 w-20" />
      <div className="skeleton mt-3 h-8 w-24" />
      <div className="skeleton mt-3 h-3 w-32" />
    </div>
  );
}

export function SkeletonRow({ wide = false }: { wide?: boolean }) {
  return (
    <div className="glass flex items-center gap-3 rounded-xl p-3">
      <div className="skeleton h-6 w-16 shrink-0" />
      <div className="skeleton h-5 w-14 shrink-0 rounded-full" />
      <div className="skeleton h-5 w-16 shrink-0 rounded-full" />
      <div className={`skeleton h-4 ${wide ? "w-full" : "w-2/3"}`} />
      <div className="skeleton h-4 w-8 shrink-0" />
    </div>
  );
}

export function SkeletonChart({ className = "" }: { className?: string }) {
  return (
    <div className={`glass rounded-2xl p-4 ${className}`}>
      <div className="skeleton h-3 w-28" />
      <div className="skeleton mt-4 h-44 w-full rounded-xl" />
    </div>
  );
}

export function SkeletonList({ rows = 6 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: rows }, (_, i) => `row-${i}`).map((id, i) => (
        <SkeletonRow key={id} wide={i % 3 === 0} />
      ))}
    </div>
  );
}
