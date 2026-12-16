"use client";

/**
 * Seven-day bar chart for the dashboard (deployments, or WordPress activity).
 * One bar per series per day, side by side; a series with nothing that day
 * draws no bar, except the first series, which keeps a hairline so an empty
 * week still reads as a chart. Screen readers get one sentence instead of
 * the bars.
 */
export interface ActivitySeries {
  key: string;
  label: string;
  /** Background class for the bar and the legend swatch. */
  className: string;
  /** How a count reads: [one, many], e.g. ["update", "updates"]. Default: the label in lower case. */
  units?: [string, string];
}

/** "1 update", "3 updates" (or "2 success" style when no units are given). */
export function countText(s: ActivitySeries, n: number): string {
  const word = s.units ? s.units[n === 1 ? 0 : 1] : s.label.toLowerCase();
  return `${n} ${word}`;
}

export interface ActivityDay {
  day: string;
  date: string;
  values: Record<string, number>;
}

export function ActivityBars({
  label,
  series,
  days,
  emptyText,
}: {
  label: string;
  series: ActivitySeries[];
  days: ActivityDay[];
  /** Shown over the chart when the week has nothing at all. */
  emptyText?: string;
}) {
  const max = Math.max(
    1,
    ...days.map((d) => series.reduce((n, s) => n + (d.values[s.key] ?? 0), 0)),
  );
  const totals = series.map((s) => ({
    s,
    n: days.reduce((n, d) => n + (d.values[s.key] ?? 0), 0),
  }));
  const empty = totals.every(({ n }) => n === 0);
  const summary = `${label}: ${totals.map(({ s, n }) => countText(s, n)).join(", ")}.`;

  return (
    <div>
      <div
        className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
        aria-hidden
      >
        {series.map((s) => (
          <div key={s.key} className="flex items-center gap-1.5">
            <div className={`size-2.5 rounded-sm ${s.className}`} />
            <span className="text-muted-foreground">{s.label}</span>
          </div>
        ))}
      </div>
      <p className="sr-only">{summary}</p>
      <div className="relative">
        {empty && emptyText && (
          <p className="absolute inset-x-0 top-12 text-center text-sm text-muted-foreground">
            {emptyText}
          </p>
        )}
        <div className="flex items-end gap-2 sm:gap-3 h-40" aria-hidden>
          {days.map((day) => {
            const tip = series
              .map((s) => ({ s, n: day.values[s.key] ?? 0 }))
              .filter(({ n }, i) => n > 0 || i === 0)
              .map(({ s, n }) => countText(s, n))
              .join(", ");
            return (
              <div
                key={day.date}
                className="flex-1 flex flex-col items-center gap-1 group/bar relative"
              >
                <div className="absolute -top-8 bg-foreground text-background text-[10px] px-2 py-1 rounded-md opacity-0 group-hover/bar:opacity-100 transition-opacity whitespace-nowrap z-10 pointer-events-none">
                  {tip}
                </div>
                <div className="flex items-end gap-0.5 w-full h-32">
                  {series.map((s, i) => {
                    const n = day.values[s.key] ?? 0;
                    if (n === 0 && i > 0) return null;
                    return (
                      <div
                        key={s.key}
                        className="flex-1 flex flex-col justify-end"
                      >
                        <div
                          className={`${s.className} rounded-t-sm transition-all duration-500 min-h-[2px]`}
                          style={{ height: `${Math.max((n / max) * 100, 2)}%` }}
                        />
                      </div>
                    );
                  })}
                </div>
                <span className="text-[11px] text-muted-foreground font-medium">
                  {day.day}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
