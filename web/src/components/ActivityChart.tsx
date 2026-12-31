import { useState } from "react";

type Day = { day: string; count: number };

/** Fixed 30-day histogram. Native range input supplies keyboard and touch navigation. */
export function ActivityChart({ days }: { days: Day[] }) {
  const [chosen, setChosen] = useState(days.length - 1);
  const [hover, setHover] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const current = hover ?? chosen;
  const active = days[current];
  const step = Math.max(
    1,
    Math.ceil(Math.max(...days.map((d) => d.count)) / 4),
  );
  const top = step * 4;
  if (!active) return null;
  const label = `${active.day} UTC · ${active.count} created`;
  return (
    <div className="relative h-44 pt-2 pr-2 pb-7 pl-10 text-xs text-dim">
      <div className="relative h-full">
        {[0, 1, 2, 3, 4].map((tick) => (
          <div
            key={tick}
            aria-hidden="true"
            className="absolute w-full border-t border-line"
            style={{ bottom: `${tick * 25}%` }}
          >
            <span className="absolute right-full -translate-y-1/2 pr-2">
              {tick * step}
            </span>
          </div>
        ))}
        <ol
          aria-label="Memories created per day, UTC"
          className="absolute inset-0 flex"
        >
          {days.map(({ day, count }, i) => (
            <li
              key={day}
              className="relative flex min-w-0 flex-1 items-end justify-center"
              style={{
                background:
                  (hover !== null || focused) && i === current
                    ? "var(--color-track)"
                    : undefined,
              }}
            >
              <span className="sr-only">
                {day} UTC, {count} created
              </span>
              <span
                className="w-4/5"
                aria-hidden="true"
                style={{
                  height: `${(count / top) * 100}%`,
                  minHeight: count ? 2 : 0,
                  background:
                    "repeating-linear-gradient(to top,var(--accent) 0 4px,transparent 4px 5px)",
                }}
              />
            </li>
          ))}
        </ol>
        <div
          aria-hidden="true"
          className="absolute top-full mt-2 flex w-full justify-between"
        >
          {[0, 7, 14, 21, 29].map((i) => (
            <span
              key={i}
              className={i === 7 || i === 21 ? "hidden sm:inline" : ""}
            >
              {days[i]?.day}
            </span>
          ))}
        </div>
        <input
          type="range"
          min={0}
          max={days.length - 1}
          value={chosen}
          aria-label="Inspect daily captures"
          aria-valuetext={label}
          className="absolute inset-0 m-0 h-full w-full cursor-crosshair opacity-0"
          onChange={(event) => setChosen(event.currentTarget.valueAsNumber)}
          onPointerMove={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            const index = Math.floor(
              ((event.clientX - bounds.left) / bounds.width) * days.length,
            );
            setHover(Math.max(0, Math.min(index, days.length - 1)));
          }}
          onPointerLeave={() => setHover(null)}
          onKeyDown={() => setHover(null)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {focused && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 outline outline-accent"
          />
        )}
        {(focused || hover !== null) && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0 border border-line bg-panel px-2 py-1 text-ink"
            style={current < days.length / 2 ? { right: 0 } : { left: 0 }}
          >
            {label}
          </span>
        )}
      </div>
    </div>
  );
}
