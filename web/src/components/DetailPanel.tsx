import type { Memory } from "../api";
import { useTheme } from "../hooks";
import { formatTs, shortId, tierColors } from "../theme";

function MetaRow({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5 text-xs">
      <span className="shrink-0 uppercase tracking-wider text-dim">
        {label}
      </span>
      <span className="break-all text-right font-mono text-[11px] text-ink/90">
        {value}
      </span>
    </div>
  );
}

/**
 * Memory detail side panel. The body and provenance are untrusted text: they
 * are rendered as React children (escaped), never via dangerouslySetInnerHTML.
 */
export function DetailPanel({
  memory,
  title = "Memory detail",
  rank,
  onClose,
}: {
  memory: Memory;
  title?: string;
  rank?: number;
  onClose: () => void;
}) {
  const { theme } = useTheme();
  const provenanceText =
    typeof memory.provenance === "string"
      ? memory.provenance
      : JSON.stringify(memory.provenance ?? {}, null, 2);
  const sourcesText =
    typeof memory.sources === "string"
      ? memory.sources
      : JSON.stringify(memory.sources ?? [], null, 2);

  return (
    <aside className="panel inspector">
      <div className="panel-head">
        <h2>{title}</h2>
        <button type="button" onClick={onClose}>
          [Esc] Close
        </button>
      </div>
      <div className="p-5">
        <div className="text-xl font-bold text-accent">
          {shortId(memory.id)}
        </div>
        <div className="mt-1 break-all text-xs text-dim">{memory.id}</div>
        <div className="my-4 flex gap-4 text-dim">
          <span style={{ color: tierColors(theme)[memory.tier] }}>
            {memory.tier}
          </span>
          {memory.kind}
          {rank !== undefined && <span>rank {rank.toFixed(3)}</span>}
        </div>
        <pre className="whitespace-pre-wrap break-words border-y border-line py-6 text-[15px] leading-relaxed">
          {memory.body}
        </pre>
        <div className="py-4">
          <MetaRow label="created" value={formatTs(memory.createdAt)} />
          <MetaRow label="updated" value={formatTs(memory.updatedAt)} />
          <MetaRow label="last used" value={formatTs(memory.lastUsedAt)} />
          <MetaRow label="uses" value={memory.useCount} />
          <MetaRow label="review" value={memory.reviewState} />
          <MetaRow label="origin" value={memory.origin} />
          <MetaRow label="question" value={memory.questionStatus} />
          <MetaRow
            label="answer ref"
            value={memory.answerRef ? shortId(memory.answerRef) : null}
          />
          <MetaRow
            label="supersedes"
            value={memory.supersedes ? shortId(memory.supersedes) : null}
          />
          <MetaRow label="requested tier" value={memory.requestedTier} />
        </div>
        <div className="border-t border-line pt-4">
          <h2>Provenance</h2>
          <pre className="my-3 whitespace-pre-wrap break-words text-xs text-dim">
            {provenanceText}
          </pre>
          <h2>Sources</h2>
          <pre className="mt-3 whitespace-pre-wrap break-words text-xs text-dim">
            {sourcesText}
          </pre>
        </div>
      </div>
    </aside>
  );
}
