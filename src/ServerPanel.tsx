import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { openUrl } from "@tauri-apps/plugin-opener";
import { NEW } from "./ActionSettings";
import { same, short, started } from "./servers";
import type { Row, Server, useServers } from "./servers";

type Draft = { name: string; dir: string; command: string; snippet: string };

const EMPTY: Draft = { name: "", dir: "", command: "", snippet: "" };

type Props = {
  view: string; // "servers" is the panel, "server" the editor; in any other this only holds the drafts
  servers: Server[];
  live: ReturnType<typeof useServers>;
  editing: string; // a saved server's id, NEW, or the folder of a running one that is to be saved
  onEdit: (id: string) => void;
  onChange: (servers: Server[], id: string) => void; // with the server to come back to in the panel
  onPickFolder: () => Promise<string | null>;
  onLostFocus: () => void;
  onAct: () => void; // what went wrong before is over
  onError: (e: unknown) => void;
};

export default function ServerPanel({ view, servers, live, editing, onEdit, onChange, onPickFolder, onLostFocus, onAct, onError }: Props) {
  // edits not saved stay with their server until Astral quits, as with the actions
  const [drafts, setDrafts] = useState<Record<string, Draft | undefined>>({});
  const [commands, setCommands] = useState<Record<string, string[]>>({}); // to suggest, by folder
  const [home, setHome] = useState("");
  useEffect(() => {
    homeDir().then(setHome, () => {}); // without it folders show in full
  }, []);

  const saved = servers.find((s) => s.id === editing);
  const base = { ...EMPTY, ...saved };

  function edit(id: string, from: Draft, change: Partial<Draft>) {
    setDrafts((all) => {
      const next = { ...(all[id] ?? from), ...change };
      const changed = (Object.keys(EMPTY) as (keyof Draft)[]).some((key) => next[key] !== from[key]);
      return { ...all, [id]: changed ? next : undefined };
    });
  }

  // name and command from the project, where the user has not given them
  function fill(id: string, dir: string) {
    invoke<{ name: string; commands: string[] }>("project", { dir }).then((found) => {
      setCommands((all) => ({ ...all, [dir]: found.commands }));
      setDrafts((all) => {
        const draft = all[id];
        if (draft?.dir !== dir) return all; // moved on since
        return { ...all, [id]: { ...draft, name: draft.name.trim() ? draft.name : found.name, command: draft.command.trim() ? draft.command : (found.commands[0] ?? "") } };
      });
    }, onError);
  }

  if (view === "servers") {
    return (
      <Panel
        live={live}
        home={home}
        editing={editing}
        unsaved={(id) => !!drafts[id]}
        onEdit={onEdit}
        onSave={({ dir, tab }) => {
          if (!drafts[dir]) {
            edit(dir, EMPTY, { dir, name: tab ?? "" }); // the name is what links it to its tab
            fill(dir, dir);
          }
          onEdit(dir);
        }}
        onLostFocus={onLostFocus}
        onAct={onAct}
        onError={onError}
      />
    );
  }
  if (view !== "server") return null;
  const draft = drafts[editing];
  const keep = () => setDrafts((all) => ({ ...all, [editing]: undefined }));
  return (
    <Editor
      saved={saved}
      others={servers.filter((s) => s !== saved)}
      running={live.rows.some((r) => r.saved === saved && r.running)}
      value={draft ?? base}
      edited={!!draft}
      home={home}
      commands={commands[(draft ?? base).dir] ?? []}
      onEdit={(change) => edit(editing, base, change)}
      onPick={() => {
        onAct();
        onPickFolder().then((dir) => {
          if (!dir) return;
          edit(editing, base, { dir });
          fill(editing, dir);
        }, onError);
      }}
      onDiscard={keep}
      onSave={({ snippet, ...rest }) => {
        keep();
        const server = { id: saved?.id ?? String(Date.now()), ...rest, ...(snippet && { snippet }) };
        onChange(saved ? servers.map((s) => (s === saved ? server : s)) : [...servers, server], server.id);
      }}
      onDelete={() => {
        keep();
        onChange(servers.filter((s) => s !== saved), "");
      }}
    />
  );
}

type PanelProps = Pick<Props, "live" | "editing" | "onEdit" | "onLostFocus" | "onAct" | "onError"> & {
  home: string;
  unsaved: (id: string) => boolean;
  onSave: (row: Row) => void;
};

function Panel({ live, home, editing, unsaved, onEdit, onSave, onLostFocus, onAct, onError }: PanelProps) {
  const { snapshot, problem, pending, rows, start, stop } = live;
  const last = useRef<HTMLElement>(null);
  // a refresh can take away the button that has the focus, with its row or without
  useLayoutEffect(() => {
    if (!last.current || last.current.isConnected || document.activeElement !== document.body) return;
    last.current = null;
    onLostFocus();
  });
  const run = (doing: Promise<unknown>) => {
    onAct();
    doing.catch(onError);
  };

  return (
    <>
      <div className="list" onFocus={(e) => (last.current = e.target)}>
        {rows.length > 0 && (
          <ul className="servers" role="list" aria-label="Dev servers">
            {rows.map((row) => {
              const { id, name, dir, saved, ports, tab, running } = row;
              const state = ports.length ? `Port${ports.length > 1 ? "s" : ""} ${ports.join(", ")}` : running ? "Starting…" : tab ? "Stopped, its output is in Rex" : snapshot && "Not running";
              return (
                <li key={id} className="server">
                  <div className="server-text">
                    <div className="server-name">{name}</div>
                    <div className="server-note" title={dir} aria-live="polite" aria-atomic="true">
                      {[pending[id] ?? state, short(dir, home), saved && unsaved(id) && "Edits not saved"].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {ports.length > 0 && (
                    <button type="button" className="control control-plain" aria-label={`Open ${name}`} onClick={() => run(openUrl(`http://localhost:${ports[0]}`))}>
                      Open
                    </button>
                  )}
                  {tab && (
                    <button type="button" className="control control-plain" aria-label={`Show in Rex: ${name}`} onClick={() => run(invoke("show_tab", { name: tab }))}>
                      Show in Rex
                    </button>
                  )}
                  <button
                    type="button"
                    className="control control-plain"
                    aria-label={`${saved ? "Edit" : "Save"} ${name}`}
                    data-focus={(saved ? id : dir) === editing || undefined}
                    onClick={() => (saved ? onEdit(id) : onSave(row))}
                  >
                    {saved ? "Edit" : "Save"}
                  </button>
                  <Toggle
                    name={name}
                    on={started(row)}
                    disabled={!!pending[id] || (!started(row) && snapshot?.rex === false)}
                    onStart={() => saved && start(saved)}
                    onStop={() => stop(row)}
                  />
                </li>
              );
            })}
          </ul>
        )}
        {snapshot && !rows.length && <p className="note">Nothing is running. Save a project’s folder and command to start it from here.</p>}
        <button type="button" className="option" data-focus={editing === NEW || undefined} onClick={() => onEdit(NEW)}>
          <span className="option-name">New dev server…</span>
          {unsaved(NEW) && <span className="option-note">Not saved</span>}
        </button>
      </div>
      {snapshot?.rex === false && <p className="note">Starting a server needs Rex, which is not on this computer. Those already running can still be opened and stopped.</p>}
      {problem && (
        <p className="note note-error" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

type ToggleProps = { name: string; on: boolean; disabled: boolean; onStart: () => void; onStop: () => void };

// one button for both, so the focus stays on it as the server comes and goes
function Toggle({ name, on, disabled, onStart, onStop }: ToggleProps) {
  const [sure, setSure] = useState(false);
  const label = !on ? "Start" : sure ? "Press again to stop" : "Stop";
  return (
    <button
      type="button"
      className="control control-plain"
      aria-label={`${label} ${name}`}
      aria-disabled={disabled} // `disabled` would drop the focus
      onClick={(e) => {
        e.currentTarget.focus(); // as for Delete in ActionSettings.tsx
        if (disabled) return;
        setSure(on && !sure);
        if (!on) onStart();
        else if (sure) onStop();
      }}
      onBlur={() => setSure(false)}
    >
      {label}
    </button>
  );
}

type EditorProps = {
  saved?: Server; // none for a new one
  others: Server[];
  running: boolean; // its Rex tab is
  value: Draft;
  edited: boolean;
  home: string;
  commands: string[];
  onEdit: (change: Partial<Draft>) => void;
  onPick: () => void;
  onDiscard: () => void;
  onSave: (draft: Draft) => void;
  onDelete: () => void;
};

function Editor({ saved, others, running, value, edited, home, commands, onEdit, onPick, onDiscard, onSave, onDelete }: EditorProps) {
  const [at, setAt] = useState<keyof Draft>("name"); // the field to come back to after a look at another app
  const [wrong, setWrong] = useState<{ field?: keyof Draft; text: string }>();
  const [sure, setSure] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const focus = (field: keyof Draft) => formRef.current?.querySelector<HTMLElement>(`[name=${field}]`)?.focus();
  const more = commands.filter((c) => c !== value.command.trim());

  const field = (key: keyof Draft) => ({
    name: key,
    className: "field",
    autoComplete: "off",
    autoCapitalize: "off",
    autoCorrect: "off",
    spellCheck: false,
    value: value[key],
    "data-focus": at === key || undefined,
    "aria-invalid": wrong?.field === key,
    onFocus: () => setAt(key),
    onChange: (e: { target: { value: string } }) => {
      setWrong(undefined);
      onEdit({ [key]: e.target.value });
    },
  });

  function check(next: Draft): typeof wrong {
    const empty = (["name", "dir", "command"] as const).find((key) => !next[key]);
    if (empty) return { field: empty, text: `A dev server needs a ${empty === "dir" ? "folder" : empty} before it can be saved.` };
    if (others.some((s) => same(s.name, next.name))) return { field: "name", text: "Another dev server has this name." };
    // the tab goes by the name, so a new one would lose hold of what runs there
    if (saved && running && saved.name !== next.name) return { field: "name", text: `Stop ${saved.name} before you rename it.` };
    if (/\s/.test(next.snippet)) return { field: "snippet", text: "A snippet is a single word." };
    if (next.snippet.startsWith("/")) return { field: "snippet", text: "A snippet cannot start with /, which lists the commands." };
    const taken = next.snippet && others.find((s) => same(s.snippet ?? "", next.snippet));
    if (taken) return { field: "snippet", text: `${taken.name} has this snippet.` };
  }

  return (
    <form
      className="view"
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        const next = {
          name: value.name.trim(),
          // in full, and written as the running servers' folders are, or they would not match
          dir: value.dir.trim().replace(/^~(?=$|[\\/])/, home || "~").replace(/(.)[\\/]+$/, "$1"),
          command: value.command.trim(),
          snippet: value.snippet.trim(),
        };
        const found = check(next);
        if (!found) return onSave(next);
        setWrong(found);
        if (found.field) focus(found.field);
      }}
    >
      <label className="field-label">
        Name
        <input {...field("name")} />
      </label>
      <div className="field-row">
        <label className="field-label">
          Folder
          <input {...field("dir")} />
        </label>
        <button type="button" className="control control-plain" onClick={() => (setWrong(undefined), onPick())}>
          Choose…
        </button>
      </div>
      <label className="field-label">
        Command
        <input {...field("command")} />
      </label>
      {more.length > 0 && (
        <div className="suggestions" role="group" aria-label="Other commands in this project">
          {more.map((command) => (
            <button
              key={command}
              type="button"
              className="control control-plain"
              onClick={() => {
                setWrong(undefined);
                onEdit({ command });
                focus("command"); // the button picked goes away
              }}
            >
              {command}
            </button>
          ))}
        </div>
      )}
      <label className="field-label">
        Snippet (optional)
        <input {...field("snippet")} aria-describedby="snippet-note" />
      </label>
      <p className="note" id="snippet-note">
        A word that starts this server when it is all there is in the message box.
      </p>
      {wrong && (
        <p className="note note-error" role="alert">
          {wrong.text}
        </p>
      )}
      <div className="buttons">
        {saved && (
          <button
            type="button"
            className="control control-plain"
            onClick={(e) => {
              e.currentTarget.focus(); // as for Delete in ActionSettings.tsx
              if (running) setWrong({ text: `Stop ${saved.name} before you delete it.` });
              else if (sure) onDelete();
              else setSure(true);
            }}
            onBlur={() => setSure(false)}
          >
            {sure ? "Press again to delete" : "Delete"}
          </button>
        )}
        {edited && (
          <button
            type="button"
            className="control control-plain"
            onClick={() => {
              onDiscard();
              setWrong(undefined);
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
