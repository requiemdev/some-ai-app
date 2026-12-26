export type Option = { id: string; name: string; note?: string; hint?: string; selected?: boolean; picked?: boolean };

type Props = {
  label: string;
  options: Option[];
  start?: string; // the row to begin at, where none is selected
  onPick: (id: string) => void;
  onLeave?: () => void; // back to the field above, by Up from the first row or by typing
};

// rows the arrow keys walk through, as in Spotlight's results
export default function List({ label, options, start: from, onPick, onLeave }: Props) {
  const start = Math.max(0, options.findIndex((o) => o.selected || o.id === from));
  return (
    <div
      className="list"
      role="listbox"
      aria-label={label}
      onKeyDown={(e) => {
        const typing = (e.key.length === 1 && e.key !== " ") || e.key === "Backspace";
        // the key itself still goes to what has the focus by then
        if (typing && !e.metaKey && !e.ctrlKey) return onLeave?.();
        const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const rows = [...e.currentTarget.children] as HTMLElement[];
        const next = rows.indexOf(document.activeElement as HTMLElement) + step;
        if (next < 0 && onLeave) onLeave();
        else rows[(next + rows.length) % rows.length]?.focus();
      }}
    >
      {options.map((o, i) => (
        <button
          key={o.id}
          type="button"
          role="option"
          className={o.picked ? "option picked" : "option"}
          aria-selected={o.selected ?? false}
          data-focus={i === start || undefined}
          onClick={() => onPick(o.id)}
        >
          <span className="option-name">{o.name}</span>
          {o.note && <span className="option-note">{o.note}</span>}
          {o.hint && <span className="option-note option-hint">{o.hint}</span>}
          {o.selected && <span aria-hidden="true">✓</span>}
        </button>
      ))}
    </div>
  );
}
