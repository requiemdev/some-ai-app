import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { filled } from "./actions";

export type Server = { id: string; name: string; dir: string; command: string; snippet?: string };

// what `dev_servers` gives
type Listening = { pid: number; ports: number[]; process: string; dir: string; tab: string | null };
type Tab = { name: string; running: boolean };
type Snapshot = { listening: Listening[]; tabs: Tab[]; rex: boolean };

export type Row = {
  id: string;
  name: string;
  dir: string;
  saved?: Server;
  listening: Listening[];
  ports: number[]; // the lowest first
  tab?: string; // its Rex tab, also one whose command has ended: what it said is still there
  running: boolean; // that tab's command has not ended
};

// what the store holds; what is not a sound server is left out
export function parseServers(stored: string): Server[] {
  try {
    const list: Server[] = JSON.parse(stored);
    const sound = list.filter((s) => filled(s?.id) && filled(s.name) && filled(s.dir) && filled(s.command) && (s.snippet === undefined || filled(s.snippet)));
    return sound.filter((s, i) => sound.findIndex((other) => other.id === s.id) === i);
  } catch {
    return []; // nothing stored yet, or not a list
  }
}

export const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const short = (dir: string, home: string) => (home && `${dir}/`.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir);

const baseName = (dir: string) => dir.split(/[\\/]/).filter(Boolean).pop();

// the saved servers, then what else listens
export function rowsOf(saved: Server[], { listening, tabs }: Pick<Snapshot, "listening" | "tabs">): Row[] {
  const owner = (l: Listening) => {
    if (l.tab !== null) return saved.find((s) => s.name === l.tab);
    const here = saved.filter((s) => s.dir === l.dir);
    return here.length === 1 ? here[0] : undefined; // of several in one folder, nothing says which it is
  };
  const row = (id: string, name: string, dir: string, on: Listening[], label: string, saved?: Server): Row => {
    const tab = tabs.find((t) => t.name === label);
    const ports = [...new Set(on.flatMap((l) => l.ports))].sort((a, b) => a - b);
    return { id, name, dir, saved, listening: on, ports, tab: tab?.name ?? on.find((l) => l.tab)?.tab ?? undefined, running: tab?.running ?? false };
  };
  return [
    ...saved.map((s) => row(s.id, s.name, s.dir, listening.filter((l) => owner(l) === s), s.name, s)),
    ...listening
      .filter((l) => !owner(l))
      .map((l) => row(`pid:${l.pid}`, baseName(l.dir) ?? l.process, l.dir, [l], l.tab ?? ""))
      .sort((a, b) => a.ports[0] - b.ports[0]), // a refresh must not shuffle them
  ];
}

export const started = (row?: Row) => !!row && (row.running || row.ports.length > 0);

const EVERY_MS = 2000;

// What runs, asked for again while `showing`, and the starting and stopping of it.
export function useServers(saved: Server[], showing: boolean, onAct: () => void, onError: (e: unknown) => void) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [problem, setProblem] = useState(""); // why the last refresh failed
  const [pending, setPending] = useState<Record<string, string | undefined>>({}); // by row, what is being done to it
  const [focused, setFocused] = useState(() => document.hasFocus());
  const asked = useRef(0);
  const answered = useRef(0); // the latest question answered; an answer to an older one is dropped

  async function refresh() {
    const id = ++asked.current;
    const take = (why: string, next?: Snapshot) => {
      if (id < answered.current) return;
      answered.current = id;
      setProblem(why);
      if (next) setSnapshot(next); // what was last seen stays on screen when a refresh fails
    };
    try {
      const next = await invoke<Snapshot>("dev_servers");
      take("", next);
      return next;
    } catch (e) {
      take(String(e));
    }
  }

  useEffect(() => {
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    if (!showing || !focused) return;
    let timer = 0;
    let over = false;
    // the next question waits for the answer to this one, so slow ones do not pile up
    const poll = async () => {
      await refresh();
      if (!over) timer = setTimeout(poll, EVERY_MS);
    };
    poll();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [showing, focused]);

  async function act(id: string, doing: string, run: () => Promise<unknown>) {
    if (pending[id]) return;
    onAct();
    setPending((all) => ({ ...all, [id]: doing }));
    try {
      await run();
    } catch (e) {
      onError(e);
    }
    await refresh();
    setPending((all) => ({ ...all, [id]: undefined }));
  }

  const start = (server: Server) =>
    act(server.id, "Starting…", async () => {
      // it may run outside Rex, which Rust does not look at, and what is on screen may be old
      const now = await refresh();
      if (now && (!now.rex || started(rowsOf(saved, now).find((r) => r.id === server.id)))) return;
      const { name, dir, command } = server;
      await invoke("start_server", { name, dir, command });
    });

  const stop = (row: Row) =>
    act(row.id, "Stopping…", () =>
      row.tab && (row.running || row.listening.some((l) => l.tab))
        ? invoke("stop_tab", { name: row.tab })
        : Promise.all(row.listening.map(({ pid, ports }) => invoke("stop_server", { pid, port: ports[0] }))),
    );

  return { snapshot, problem, pending, start, stop, rows: rowsOf(saved, snapshot ?? { listening: [], tabs: [] }) };
}

if (import.meta.env.DEV) {
  const check = (got: unknown, want: unknown, name: string) =>
    console.assert(JSON.stringify(got) === JSON.stringify(want), `${name} self-check failed`, got);
  const web = { id: "1", name: "web", dir: "/a/web", command: "npm run dev", snippet: "w" };
  const api = { id: "2", name: "api", dir: "/a/api", command: "npm start" };
  check(parseServers(JSON.stringify([web, api, web])), [web, api], "parseServers");
  for (const stored of ["", "{", "null", "7", "{}", "[null]", '[{"id":"1"}]', JSON.stringify([{ ...web, snippet: " " }])]) check(parseServers(stored), [], `parseServers, ${stored}`);
  const on = (pid: number, dir: string, tab: string | null, ...ports: number[]) => ({ pid, ports, process: "node", dir, tab });
  const seen = (saved: Server[], listening: Listening[], tabs: Tab[] = []) => rowsOf(saved, { listening, tabs }).map((r) => `${r.name}:${r.ports}${r.tab ? "@" + r.tab : ""}`).join(" ");
  check(seen([web, api], []), "web: api:", "rowsOf, none running");
  check(seen([web], [on(1, "/x", "web", 9, 3), on(2, "/a/web", null, 5)]), "web:3,5,9@web", "rowsOf, by tab and folder");
  check(seen([web, { ...api, dir: web.dir }], [on(1, web.dir, null, 5)]), "web: api: web:5", "rowsOf, a shared folder");
  check(seen([web], [on(1, web.dir, "old", 5), on(2, "/", null, 4)]), "web: node:4 web:5@old", "rowsOf, not saved");
  check([short("/u/me/a", "/u/me"), short("/u/me", "/u/me"), short("/u/men", "/u/me"), short("/u", "")], ["~/a", "~", "/u/men", "/u"], "short");
  check(started(rowsOf([web], { listening: [], tabs: [{ name: "web", running: true }] })[0]), true, "started, nothing listens yet");
  check(started(rowsOf([web], { listening: [], tabs: [{ name: "web", running: false }] })[0]), false, "started, command ended");
}
