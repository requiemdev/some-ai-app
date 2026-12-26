import { useRef, useState } from "react";
import { DEFAULTS } from "./actions";
import type { Action } from "./actions";
import List from "./List";

export const NEW = "new"; // edited in place of an id

type Draft = Pick<Action, "name" | "prompt">;

type Props = {
  view: string; // "actions" is the list, "action" the editor; in any other this only holds the drafts
  actions: Action[];
  editing: string;
  onEdit: (id: string) => void;
  onChange: (actions: Action[], id: string) => void; // with the action to come back to in the list
};

export default function ActionSettings({ view, actions, editing, onEdit, onChange }: Props) {
  // edits not saved stay with their action until Astral quits, so no way out of the editor loses them
  const [drafts, setDrafts] = useState<Record<string, Draft | undefined>>({});
  const keep = (draft?: Draft) => setDrafts((all) => ({ ...all, [editing]: draft }));

  if (view === "actions") {
    const missing = DEFAULTS.filter((d) => !actions.some((a) => a.id === d.id));
    const note = (id: string) => (drafts[id] ? "Not saved" : undefined);
    return (
      <>
        <List
          label="Actions"
          start={editing}
          options={[
            ...actions.map((a) => ({ id: a.id, name: a.name, note: note(a.id) })),
            { id: NEW, name: "New action…", note: note(NEW) },
            { id: "restore", name: "Restore defaults", note: missing.length ? `Adds back ${missing.length}` : "None missing" },
          ]}
          // restoring only adds what was deleted: what the user wrote or changed is never replaced
          onPick={(id) => (id === "restore" ? missing.length && onChange([...actions, ...missing], id) : onEdit(id))}
        />
        <p className="note">To run one, type / in the message box.</p>
      </>
    );
  }
  if (view !== "action") return null;
  const saved = actions.find((a) => a.id === editing);
  return (
    <Editor
      saved={saved}
      draft={drafts[editing]}
      onDraft={keep}
      onSave={(draft) => {
        keep();
        const action = { ...draft, id: saved?.id ?? String(Date.now()) };
        onChange(saved ? actions.map((a) => (a === saved ? action : a)) : [...actions, action], action.id);
      }}
      onDelete={() => {
        keep();
        onChange(actions.filter((a) => a !== saved), "");
      }}
    />
  );
}

type EditorProps = {
  saved?: Action; // none for a new one
  draft?: Draft;
  onDraft: (draft?: Draft) => void;
  onSave: (draft: Draft) => void;
  onDelete: () => void;
};

function Editor({ saved, draft, onDraft, onSave, onDelete }: EditorProps) {
  const [at, setAt] = useState<keyof Draft>("name"); // the field to come back to after a look at another app
  const [missing, setMissing] = useState("");
  const [sure, setSure] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const { name, prompt } = draft ?? saved ?? { name: "", prompt: "" };
  const focus = (field: keyof Draft) => formRef.current?.querySelector<HTMLElement>(`[name=${field}]`)?.focus();

  const field = (key: keyof Draft) => ({
    name: key,
    className: "field",
    value: { name, prompt }[key],
    "data-focus": at === key || undefined,
    "aria-invalid": missing === key,
    onFocus: () => setAt(key),
    onChange: (e: { target: { value: string } }) => {
      const next = { name, prompt, [key]: e.target.value };
      setMissing("");
      onDraft(next.name === (saved?.name ?? "") && next.prompt === (saved?.prompt ?? "") ? undefined : next);
    },
  });

  return (
    <form
      className="view"
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        const empty = !name.trim() ? "name" : !prompt.trim() ? "prompt" : undefined;
        if (!empty) return onSave({ name: name.trim(), prompt: prompt.trim() });
        setMissing(empty);
        focus(empty);
      }}
    >
      <label className="field-label">
        Name
        <input {...field("name")} autoComplete="off" />
      </label>
      <label className="field-label">
        Prompt
        <textarea {...field("prompt")} rows={6} aria-describedby="prompt-note" />
      </label>
      <p className="note" id="prompt-note">
        What you add goes after the prompt, so call it “the text”.
      </p>
      {missing && (
        <p className="note note-error" role="alert">
          An action needs a {missing} before it can be saved.
        </p>
      )}
      <div className="buttons">
        {saved && (
          <button
            type="button"
            className="control control-plain"
            onClick={(e) => {
              e.currentTarget.focus(); // WebKit does not focus a button on click, and losing the focus is what calls it off
              if (sure) onDelete();
              else setSure(true);
            }}
            onBlur={() => setSure(false)}
          >
            {sure ? "Press again to delete" : "Delete"}
          </button>
        )}
        {draft && (
          <button
            type="button"
            className="control control-plain"
            onClick={() => {
              onDraft();
              setMissing("");
              focus("name");
            }}
          >
            Discard edits
          </button>
        )}
        <button type="submit" className="control control-plain">
          Save
        </button>
      </div>
    </form>
  );
}
