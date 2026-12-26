import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Attachment, Effort, Message, Model } from "./gemini";
import { dataUrl, providers } from "./providers";
import { MAC, native, startGlass } from "./glass";
import { filterActions, parseActions } from "./actions";
import type { Action } from "./actions";
import ActionSettings, { NEW } from "./ActionSettings";
import { Answer, CopyButton } from "./Answer";
import List from "./List";
import ServerPanel from "./ServerPanel";
import { parseServers, same, useServers } from "./servers";
import type { Server } from "./servers";
import "./App.css";

// what the card shows below the bar; Esc goes back one: connect, settings, chat, hidden; action, actions, settings; server, servers, where they were opened from
type View = "chat" | "model" | "settings" | "connect" | "actions" | "action" | "servers" | "server";
const inChat = (view: View) => view === "chat" || view === "model"; // the message box is there
const inSettings = (view: View) => !inChat(view) && view !== "servers" && view !== "server";

const BASE_EFFORTS: Effort[] = ["low", "medium", "high"];
const EFFORT_LABELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const NO_MODEL = "There is no model to ask. Check the AI connection in settings.";

// what the message box offers, for "/" or a snippet
type Command = { id: string; name: string; note?: string; run: () => void };

// localStorage can throw (private mode, blocked site data); never let that break rendering
const store = {
  get(name: string) {
    try {
      return localStorage.getItem(name) ?? "";
    } catch {
      return "";
    }
  },
  set(name: string, value: string) {
    try {
      if (value) localStorage.setItem(name, value);
      else localStorage.removeItem(name);
    } catch {
      /* state still holds the value for this session */
    }
  },
};

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const takes = (provider: string, type: string) => providers[provider].accept?.split(",").includes(type) ?? true;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// "Ctrl+Shift+KeyA", the form Rust parses, as the keys are printed
const keyLabel = (shortcut: string) => {
  const mac: Record<string, string> = { Ctrl: "⌃", Option: "⌥", Shift: "⇧", Cmd: "⌘" };
  const keys = shortcut.split("+").map((k) => (MAC && mac[k]) || k.replace(/^(Key|Digit)/, ""));
  return keys.join(MAC ? "" : "+");
};

const ICONS = {
  add: "M10 3.5v13M3.5 10h13",
  back: "M12.5 4.5 7 10l5.5 5.5",
  new: "M9 4H5.5A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16h9a1.5 1.5 0 0 0 1.5-1.5V11M14.5 3.5l2 2L10 12H8v-2z",
  model: "M9 3l1.8 4.7L15.5 9.5l-4.7 1.8L9 16l-1.8-4.7L2.5 9.5l4.7-1.8zM16 13v4M14 15h4",
  settings: "M3 6h7M14 6h3M3 14h3M10 14h7M12 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4M8 12a2 2 0 1 1 0 4 2 2 0 0 1 0-4",
  remove: "M7 7l6 6M13 7l-6 6",
  stop: "M7 5.5h6A1.5 1.5 0 0 1 14.5 7v6a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 13V7A1.5 1.5 0 0 1 7 5.5",
};

const Icon = ({ name }: { name: keyof typeof ICONS }) => (
  <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={ICONS[name]} />
  </svg>
);

// memo: a screenshot is megabytes of base64, too much to rebuild and compare on every key typed
const Preview = memo(({ file }: { file: Attachment }) =>
  file.mimeType.startsWith("image/") ? (
    <img className="chip-image" src={dataUrl(file)} alt={file.name} title={file.name} draggable={false} />
  ) : (
    <span className="chip-name">{file.name}</span>
  ),
);

// under a finished answer
const AnswerActions = ({ text, onError }: { text: string; onError: (e: unknown) => void }) => (
  // the message box keeps the caret
  <div className="message-actions" onMouseDown={(e) => e.preventDefault()}>
    <CopyButton text={text} onError={onError} />
  </div>
);

function App() {
  // installs from before onboarding only stored a Gemini key
  const [provider, setProvider] = useState(() => store.get("provider") || (store.get("apiKey") && "gemini"));
  const [apiKey, setApiKey] = useState(() => store.get("apiKey"));
  const [models, setModels] = useState<Model[]>([]);
  // the chat's picker changes the model for this chat only; the default in settings is the stored one
  const [defaultModel, setDefaultModel] = useState(() => store.get("model"));
  const [model, setModel] = useState(defaultModel);
  const [effort, setEffort] = useState(() => store.get("effort") as Effort);
  const [messages, setMessages] = useState<Message[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [partial, setPartial] = useState(""); // the reply as far as it has been written
  const active = providers[provider]; // undefined until onboarding is done
  const [view, setView] = useState<View>(active ? "chat" : "connect");
  const [keyFor, setKeyFor] = useState(""); // the provider whose key is being entered
  const [key, setKey] = useState("");
  const [connecting, setConnecting] = useState(""); // the provider being checked
  const [notice, setNotice] = useState(""); // what went wrong in settings, with the dev servers or while connecting
  // the format the Rust side parses: modifiers, then a KeyboardEvent.code
  const [shortcut, setShortcut] = useState(() => store.get("shortcut") || "Ctrl+Shift+KeyA");
  const [recording, setRecording] = useState(false);
  const [clearAfter, setClearAfter] = useState(() => store.get("clearAfter")); // minutes; "" is never
  const [doubleTap, setDoubleTap] = useState(() => store.get("doubleTap")); // "off", or "" for on
  const [actions, setActions] = useState(() => parseActions(store.get("actions")));
  const [editing, setEditing] = useState(""); // the action in the editor, or last in it
  const [servers, setServers] = useState(() => parseServers(store.get("servers")));
  const [server, setServer] = useState(""); // as `editing`, for the dev servers
  const [serversFrom, setServersFrom] = useState<View>("chat"); // where the panel goes back to
  const [literal, setLiteral] = useState(false); // the field's "/" or snippet came with pasted text, or is to be sent: no command

  // The commands stand in for the conversation while a "/" picks one, or while a snippet is all there is in the field.
  // A "/" text that fits none, such as a path, is an ordinary message.
  const startCommand = (s: Server): Command => ({ id: `start:${s.id}`, name: `Start ${s.name}`, note: "Dev server", run: () => startServer(s) });
  const offer = (): Command[] => {
    if (literal) return [];
    if (input.startsWith("/")) {
      const query = input.slice(1);
      const own = actions.map((a) => ({ id: a.id, name: a.name, run: () => run(a) }));
      const dev = [{ id: "dev-servers", name: "Dev servers", run: () => openServers("chat", true) }, ...servers.map(startCommand)];
      return [...filterActions<Command>(own, query), ...filterActions<Command>(dev, query)];
    }
    const named = input.trim() && servers.find((s) => same(s.snippet ?? "", input));
    return named ? [startCommand(named), { id: "send", name: "Send as a message", run: sendLiteral }] : [];
  };
  const offered = offer();
  const menu = view === "chat" && offered.length > 0;
  const shown = menu ? "menu" : view;

  const rootRef = useRef<HTMLElement>(null);
  const glass = useRef<ReturnType<typeof startGlass>>(undefined);
  const contentRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const efforts = active?.efforts ?? BASE_EFFORTS;
  // The native file picker takes focus from the window; that must not count as clicking outside.
  const picking = useRef(false);
  const request = useRef(0); // a reply to any but the latest is dropped
  const abort = useRef<AbortController>(undefined); // of the latest request
  const pointer = useRef(""); // where it was last seen on the screen
  const scrolled = useRef(0); // where the chat was left, for coming back to it
  // for what finishes later, when any of these may have changed
  const now = useRef({ view, shown, provider, messages });
  now.current = { view, shown, provider, messages };

  const showError = useCallback((e: unknown) => {
    const text = errorText(e);
    if (!inChat(now.current.view)) setNotice(text);
    else setMessages((m) => [...m.filter((old) => old.role !== "error" || old.text !== text), { role: "error", text }]);
  }, []);

  const hide = () => native("hide_window").catch(console.error);
  const focusView = () => rootRef.current?.querySelector<HTMLElement>("[data-focus]")?.focus();

  // a copy of what is leaving fades out as the glass closes over it; the real one is gone at once, so the card is measured without it
  function fadeOut() {
    const content = contentRef.current;
    if (!content?.offsetHeight || still()) return;
    const ghost = content.cloneNode(true) as HTMLElement;
    ghost.classList.add("ghost");
    ghost.inert = true;
    const chosen = content.querySelectorAll("select"); // a clone goes back to the first option
    ghost.querySelectorAll("select").forEach((select, i) => (select.value = chosen[i].value));
    content.after(ghost);
    ghost.scrollTop = content.scrollTop;
    ghost.animate({ opacity: [1, 0] }, { duration: 160, easing: "ease-out" }).onfinish = () => ghost.remove();
  }

  const keepPlace = () => {
    if (now.current.shown === "chat") scrolled.current = contentRef.current!.scrollTop;
  };

  function show(next: View) {
    if (next !== now.current.view) fadeOut();
    keepPlace();
    setView(next);
    setKeyFor("");
    setKey("");
    setNotice("");
  }

  const live = useServers(servers, view === "servers", () => setNotice(""), showError);

  function openServers(from: View, clear = false) {
    if (clear) setInput("");
    setServersFrom(from);
    setServer("");
    show("servers");
  }

  function startServer(server: Server) {
    openServers("chat", true);
    live.start(server);
  }

  // what a new chat starts with: the default, or the first where that is unset or no longer offered
  const startModel = () => (models.find((m) => m.name === defaultModel) ?? models[0])?.name ?? model;

  // a reply still on its way belongs to the chat being left
  function dropReply() {
    request.current++;
    abort.current?.abort();
    setBusy(false);
    setPartial("");
  }

  // what was written of the reply stays, or without any the question returns to the field: see `send`
  function stop() {
    abort.current?.abort();
    textRef.current?.focus();
  }

  // the providers are sent the whole chat each time, so dropping the messages is the whole context
  function newChat() {
    if (view === "chat") fadeOut();
    dropReply();
    setMessages([]);
    setAttachments([]);
    setInput("");
    setModel(startModel());
    show("chat");
    textRef.current?.focus();
  }

  useLayoutEffect(() => {
    const started = startGlass(rootRef.current!);
    glass.current = started;
    return started.stop;
  }, []);

  // measured with the change, not a frame after it, and also while hidden, when no resize observer runs
  useLayoutEffect(() => {
    const el = textRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`; // with its borders
    }
    glass.current?.fit();
  });

  useLayoutEffect(() => {
    contentRef.current!.scrollTop = shown === "chat" ? scrolled.current : 0;
  }, [shown, menu && input]); // each new filter starts at its first match

  useEffect(() => {
    focusView();
    // settings takes the field away, and it comes back with the caret ahead of the draft
    const el = textRef.current;
    if (el && !el.selectionEnd) el.setSelectionRange(el.value.length, el.value.length);
  }, [view, keyFor]);

  useEffect(() => {
    const unlisten = [
      getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (focused) picking.current = false;
        else if (!picking.current) hide();
      }),
      // the page's part of the way in; stage.rs fades the window and scales the glass
      listen("shown", () => {
        rootRef.current?.classList.remove("pointed");
        if (still()) return;
        rootRef.current?.animate([{ transform: "scale(0.96)" }, {}], { duration: 400, easing: "cubic-bezier(0.32, 0.72, 0, 1)" }); // OPEN in stage.rs
      }),
    ];
    window.addEventListener("focus", focusView);
    return () => {
      unlisten.forEach((u) => u.then((off) => off()));
      window.removeEventListener("focus", focusView);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return; // Esc during IME composition cancels the composition
      const command = MAC ? e.metaKey : e.ctrlKey;
      if (e.key === "Escape") {
        if (view === "connect" && !active) keyFor ? show("connect") : hide();
        else if (view !== "chat") show(back);
        else if (menu) {
          setInput("");
          textRef.current?.focus();
        }
        else hide();
      } else if (command && e.key === "," && active) show("settings");
      else if (command && e.key === "n" && active) newChat();
      else if (command && e.key === "." && busy) stop();
      else return;
      e.preventDefault(); // handled: otherwise WebKit passes it on to AppKit, which beeps at a key nothing took
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Rust registers the default shortcut at launch; this puts the saved one in its place, or retries the default.
  // Without a shortcut, or before a first connection, nothing on screen would say the app is running.
  useEffect(() => {
    if (!active) native("show_window").catch(console.error);
    native("set_shortcut", { shortcut }).catch((e) => {
      showError(e);
      native("show_window").catch(console.error);
    });
    if (doubleTap) native("set_double_tap", { enabled: false }).catch(showError); // Rust starts with it on
  }, []);

  // The tray's Settings item. Before onboarding is done, the connections are already what shows.
  // Double-tapping left Command (Ctrl off macOS): Rust took the screenshot and opened the window.
  useEffect(() => {
    if (!active) return;
    const unlisten = [
      listen("open-settings", () => show("settings")),
      listen("open-servers", () => openServers("chat")),
      listen<string>("screenshot", ({ payload: data }) => {
        show("chat");
        setAttachments((a) => [...a, { name: "Screenshot.jpg", mimeType: "image/jpeg", data }]);
      }),
      listen<string>("screenshot-failed", ({ payload }) => {
        show("chat");
        setMessages((m) => [...m, { role: "error", text: `Screenshot failed: ${payload}` }]);
      }),
    ];
    return () => unlisten.forEach((u) => u.then((off) => off()));
  }, [provider]);

  // Auto-clear: a chat left longer than the setting starts fresh; what is typed or attached stays. The clock starts on
  // leaving, so a reply that lands meanwhile is kept until it has been seen. The timer clears it while hidden, so it does
  // not collapse on the way in; the check on return covers a timer the system held back.
  const expire = useRef(() => {});
  expire.current = () => {
    setMessages([]);
    setModel(startModel());
  };
  useEffect(() => {
    if (busy) return;
    let away = 0;
    let timer = 0;
    const unlisten = getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      const limit = Number(store.get("clearAfter")) * 60_000;
      clearTimeout(timer);
      if (!focused) {
        away = picking.current ? 0 : Date.now();
        if (limit && away) timer = setTimeout(() => expire.current(), limit);
      } else if (limit && away && Date.now() - away >= limit) expire.current();
    });
    return () => {
      clearTimeout(timer);
      unlisten.then((off) => off());
    };
  }, [busy]);

  function takeModels(list: Model[]) {
    setModels(list);
    setModel((current) => (list.some((m) => m.name === current) ? current : (list[0]?.name ?? "")));
  }

  // At launch, and again wherever the list is wanted if that failed. A connection made meanwhile brings its own list.
  const loadModels = () => {
    if (!active || models.length) return;
    const current = () => now.current.provider === provider;
    active.listModels(apiKey).then((list) => current() && takeModels(list), (e) => current() && showError(e));
  };
  useEffect(loadModels, []);
  useEffect(() => {
    if (view === "model" || view === "settings") loadModels();
  }, [view]);

  // The question goes to the top, so its answer is read from the start. Until the answer is long enough for that, it goes
  // as far as it can and rises with each update; once there, or once the reader scrolls, the place is left alone.
  const seen = useRef(messages);
  const rising = useRef(false);
  useEffect(() => {
    if (shown !== "chat") return;
    const role = messages[messages.length - 1]?.role;
    // a finished reply was read as it came; coming back to a chat with nothing new keeps its place
    if (seen.current !== messages && role !== "model") rising.current = true;
    seen.current = messages;
    if (!rising.current) return;
    const content = contentRef.current!;
    const questions = content.querySelectorAll<HTMLElement>(".message-user");
    const last = questions[questions.length - 1];
    const top = last && questions.length > 1 ? last.offsetTop + 1 : 0; // past its own hairline, which would double the bar's
    content.scrollTo({ top: role === "error" ? content.scrollHeight : top, behavior: still() ? "auto" : "smooth" });
    rising.current = role !== "error" && top > content.scrollHeight - content.clientHeight;
  }, [messages, partial, shown]);
  const stopRising = () => (rising.current = false);

  // Safari/WKWebView fires the Enter that commits an IME composition with isComposing false but keyCode 229
  const isSubmit = (e: React.KeyboardEvent) =>
    e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229;

  async function connect(id: string) {
    const next = providers[id].keyHint ? key.trim() : "";
    if (connecting || (providers[id].keyHint && !next)) return;
    setConnecting(id);
    setNotice("");
    try {
      const list = await providers[id].listModels(next); // proves the key or CLI login works before it is kept
      // shortcut: the API key is stored in plaintext localStorage, move it to the OS keychain before shipping beyond personal use
      store.set("apiKey", next);
      if (id !== provider) {
        // the default model belongs to the provider being left
        store.set("model", "");
        setDefaultModel("");
        if (!(providers[id].efforts ?? BASE_EFFORTS).includes(effort)) {
          store.set("effort", "");
          setEffort("");
        }
      }
      store.set("provider", id);
      setApiKey(next);
      setProvider(id);
      takeModels(list);
      // the whole chat is sent each time, so one holding a file this provider rejects could never be continued
      const fits = (files?: Attachment[]) => !files?.some((a) => !takes(id, a.mimeType));
      if (now.current.messages.every((m) => fits(m.attachments))) setMessages((m) => m.filter((one) => one.role !== "error"));
      else {
        dropReply();
        setMessages([]);
      }
      setAttachments((files) => files.filter((a) => takes(id, a.mimeType)));
      if (now.current.view === "connect") show(active ? "settings" : "chat");
    } catch (e) {
      showError(e);
    } finally {
      setConnecting("");
    }
  }

  async function addFiles(files: FileList | null) {
    // the picker filters by itself; a paste does not
    const taken = Array.from(files ?? []).filter((file) => {
      if (takes(provider, file.type)) return true;
      const kinds = active.accept?.includes("pdf") ? "PNG, JPEG, GIF, WebP or PDF files" : "PNG, JPEG, GIF or WebP images";
      showError(`${active.label} takes ${kinds} only, not ${file.name}`);
    });
    textRef.current?.focus();
    // shortcut: inline attachments are capped by Gemini's ~20 MB request size, switch to the Files API for larger files
    const read = (file: File) =>
      new Promise<Attachment[]>((done) => {
        const reader = new FileReader();
        reader.onload = () =>
          done([
            {
              name: file.name,
              mimeType: file.type || "application/octet-stream",
              data: String(reader.result).split(",")[1] ?? "",
            },
          ]);
        reader.onerror = () => {
          showError(`Could not read ${file.name}`);
          done([]);
        };
        reader.readAsDataURL(file);
      });
    const added = await Promise.all(taken.map(read)); // together, so they keep their order
    setAttachments((a) => [...a, ...added.flat()]);
  }

  async function send(prompt = input, action?: string) {
    const text = prompt.trim();
    if (busy || (!text && !attachments.length)) return;
    if (!model) return showError(NO_MODEL);
    const past = messages.filter((m) => m.role !== "error");
    const next: Message[] = [...past, { role: "user", text, action, attachments }];
    const id = ++request.current;
    const { signal } = (abort.current = new AbortController());
    let written = "";
    let timer = 0;
    // each update measures the card and can set its glass moving, so they come at most this often
    const onText = (soFar: string) => {
      written = soFar;
      timer ||= setTimeout(() => {
        timer = 0;
        setPartial(written.trim() && written);
      }, 90);
    };
    setMessages(next);
    setInput("");
    setAttachments([]);
    setBusy(true);
    try {
      const reply = await active.generate(apiKey, model, next, effort, { signal, onText });
      if (id !== request.current) return;
      if (!reply.trim()) throw new Error("The answer came back empty.");
      setMessages((m) => [...m, { role: "model", text: reply }]);
    } catch (e) {
      if (id !== request.current) return;
      if (signal.aborted && written.trim()) return setMessages((m) => [...m, { role: "model", text: written }]);
      // back into the field, ahead of anything typed since: left in the chat, it would be sent again with every later one
      setMessages(signal.aborted ? past : [...past, { role: "error", text: errorText(e) || "The request failed." }]);
      setInput((typed) => [text, typed].filter(Boolean).join("\n"));
      setAttachments((added) => [...attachments, ...added]);
    } finally {
      clearTimeout(timer);
      timer = -1; // a piece that comes after the end sets no new one
      if (id === request.current) {
        setBusy(false);
        setPartial("");
      }
    }
  }

  function run(action: Action) {
    textRef.current?.focus(); // the row picked goes away
    // with nothing to work on, or no way to send yet, the prompt waits in the field for the user
    if (busy || !model || !attachments.length) setInput(`${action.prompt}\n\n`);
    else send(action.prompt, action.name);
  }

  // a snippet's word that is meant as a word; it stays one if it cannot be sent yet or comes back
  function sendLiteral() {
    textRef.current?.focus();
    setLiteral(true);
    send();
  }

  function pickProvider(id: string) {
    setNotice("");
    setKey("");
    setKeyFor(providers[id].keyHint ? id : "");
    // a subscription has nothing to enter, so picking it connects
    if (!providers[id].keyHint) connect(id);
  }

  function recordShortcut(e: React.KeyboardEvent) {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation(); // Esc cancels the recording here, instead of hiding the window
    if (e.key === "Escape") return setRecording(false);
    // a global shortcut without one of these would swallow ordinary typing everywhere
    if (!(e.ctrlKey || e.altKey || e.metaKey) || ["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    const next = [
      e.ctrlKey && "Ctrl",
      e.altKey && (MAC ? "Option" : "Alt"),
      e.shiftKey && "Shift",
      e.metaKey && (MAC ? "Cmd" : "Super"),
      e.code,
    ]
      .filter(Boolean)
      .join("+");
    setRecording(false);
    setNotice("");
    invoke("set_shortcut", { shortcut: next }).then(() => {
      store.set("shortcut", next);
      setShortcut(next);
    }, showError);
  }

  const back = view === "action" ? "actions" : view === "server" ? "servers" : view === "servers" ? serversFrom : view === "actions" || (view === "connect" && active) ? "settings" : "chat";
  const title = {
    settings: "Settings",
    actions: "Actions",
    action: editing === NEW ? "New action" : "Edit action",
    servers: "Dev servers",
    server: servers.some((s) => s.id === server) ? "Edit dev server" : "New dev server",
  }[view as string];
  const modelName = models.find((m) => m.name === model)?.displayName;

  return (
    <main
      className="app"
      ref={rootRef}
      onPointerMove={(e) => {
        // WebKit also sends moves of its own, from the same place, when what is under the pointer changes
        const at = `${e.screenX},${e.screenY}`;
        if (at !== pointer.current) e.currentTarget.classList.add("pointed");
        pointer.current = at;
      }}
      onPointerDown={(e) => e.target === e.currentTarget && hide()} // the clear margin around the card counts as outside
    >
      {!MAC && [0, 1, 2].map((i) => <div key={i} className="surface" />)}
      <div className="bar">
        <div className="row">
          {inChat(view) ? (
            <>
              <button
                type="button"
                className="icon-button"
                aria-label="Attach files"
                title="Attach files"
                onClick={() => {
                  picking.current = true;
                  fileRef.current?.click();
                }}
              >
                <Icon name="add" />
              </button>
              <input
                ref={fileRef}
                type="file"
                accept={active.accept}
                multiple
                hidden
                onChange={(e) => {
                  addFiles(e.target.files);
                  e.target.value = ""; // allow picking the same file again
                }}
              />
              <textarea
                ref={textRef}
                className="input"
                rows={1}
                data-focus={view === "chat" || !models.length || undefined}
                placeholder={modelName ? `Ask ${modelName}` : "Ask anything"}
                aria-label="Message"
                value={input}
                onFocus={() => view === "model" && models.length && show("chat")}
                onChange={(e) => {
                  keepPlace();
                  const { value } = e.target;
                  const pasted = (e.nativeEvent as InputEvent).inputType?.startsWith("insertFrom");
                  setLiteral(value.startsWith("/") && input.startsWith("/") ? literal : !!pasted);
                  setInput(value);
                }}
                onPaste={(e) => {
                  // text pastes as usual, also from apps that put a picture of it alongside
                  // (an image copied in a browser comes with HTML too, but that holds only the image)
                  const html = new DOMParser().parseFromString(e.clipboardData.getData("text/html"), "text/html");
                  if (!e.clipboardData.files.length || html.body.textContent?.trim()) return;
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }}
                onKeyDown={(e) => {
                  if (menu && e.key === "ArrowDown" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    contentRef.current?.querySelector<HTMLElement>(".option")?.focus();
                  }
                  if (!isSubmit(e)) return;
                  e.preventDefault();
                  if (menu) offered[0].run();
                  else send();
                }}
              />
              {/* beside New chat, not in its place: a click that comes just too late must not clear the chat */}
              {busy && (
                <button type="button" className="icon-button stop" aria-label="Stop" title="Stop" onClick={stop}>
                  <Icon name="stop" />
                </button>
              )}
              {messages.length > 0 && (
                <button type="button" className="icon-button new" aria-label="New chat" title="New chat" onClick={newChat}>
                  <Icon name="new" />
                </button>
              )}
              <button
                type="button"
                className="icon-button model-button"
                aria-label={`Model: ${modelName ?? "none"}`}
                aria-expanded={view === "model"}
                title={modelName ?? "No model"}
                onClick={() => show(view === "model" ? "chat" : "model")}
              >
                <Icon name="model" />
              </button>
            </>
          ) : (
            <>
              {active && (
                <button type="button" className="icon-button" aria-label="Back" title="Back" data-focus={view === "settings" || (view === "servers" && !server) || undefined} onClick={() => show(back)}>
                  <Icon name="back" />
                </button>
              )}
              {keyFor ? (
                <input
                  key={keyFor}
                  className="input"
                  type="password"
                  data-focus
                  placeholder={`Paste your ${providers[keyFor].keyHint}`}
                  aria-label={providers[keyFor].keyHint}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  onKeyDown={(e) => {
                    if (!isSubmit(e)) return;
                    e.preventDefault();
                    connect(keyFor);
                  }}
                />
              ) : (
                <h1 className="title" key={view}>
                  {title ?? (active ? "AI connection" : "Connect an AI to start")}
                </h1>
              )}
            </>
          )}
          {active && (
            <button
              type="button"
              className="icon-button"
              aria-label="Settings"
              aria-expanded={inSettings(view)}
              title="Settings"
              onClick={() => show(inSettings(view) ? "chat" : "settings")}
            >
              <Icon name="settings" />
            </button>
          )}
        </div>
        {inChat(view) && attachments.length > 0 && (
          <ul className="chips">
            {attachments.map((a, i) => (
              <li key={i} className="chip">
                <Preview file={a} />
                <button
                  type="button"
                  className="chip-remove"
                  aria-label={`Remove ${a.name}`}
                  onClick={() => {
                    setAttachments((list) => list.filter((_, j) => j !== i));
                    textRef.current?.focus();
                  }}
                >
                  <Icon name="remove" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="sr-only" role="status">
          {menu && `Return runs ${offered[0].name}. Commands: ${offered.length}. Down Arrow goes to the list.`}
        </p>
      </div>

      <div className="body">
        <div className="content" ref={contentRef} onWheel={stopRising} onPointerDown={stopRising} onKeyDown={stopRising}>
          {messages.length > 0 && (
            <div className="view messages" hidden={shown !== "chat"} role="log" aria-live="polite" aria-busy={!!partial} aria-label="Conversation" tabIndex={0}>
              {/* in the place the finished reply takes, so that one is not drawn anew */}
              {(partial ? [...messages, { role: "model", text: partial } as Message] : messages).map((m, i) => (
                <div key={i} className={`message message-${m.role}`} role={m.role === "error" ? "alert" : undefined}>
                  {m.role !== "error" && <span className="sr-only">{m.role === "user" ? "You:" : "Astral:"}</span>}
                  {m.role === "model" ? (
                    <Answer text={m.text} onError={showError} />
                  ) : (
                    <p className="message-text">{m.action ?? m.text}</p>
                  )}
                  {m.role === "model" && i < messages.length && <AnswerActions text={m.text} onError={showError} />}
                  {m.attachments && m.attachments.length > 0 && (
                    <ul className="message-files">
                      {m.attachments.map((a, j) => (
                        <li key={j} className="chip">
                          <Preview file={a} />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
              {busy && !partial && <div className="message message-thinking">Thinking…</div>}
            </div>
          )}

          {menu && (
            <div className="menu">
              <List
                label="Commands"
                options={offered.map(({ id, name, note }, i) => ({ id, name, note, ...(!i && { picked: true, hint: "Return" }) }))}
                onPick={(id) => offered.find((c) => c.id === id)!.run()}
                onLeave={() => textRef.current?.focus()}
              />
            </div>
          )}

          {view === "model" &&
            (models.length ? (
              <List
                label="Model"
                options={models.map((m) => ({ id: m.name, name: m.displayName, selected: m.name === model }))}
                onPick={(id) => {
                  setModel(id);
                  show("chat");
                }}
              />
            ) : (
              <div className="view">
                <p className="note">{NO_MODEL}</p>
              </div>
            ))}

          {view === "connect" && (
            <>
              <List
                label="AI connection"
                options={Object.entries(providers).map(([id, p]) => ({
                  id,
                  name: p.label,
                  note: connecting === id ? "Checking…" : p.keyHint ? "API key" : "Uses your plan, no key needed",
                  selected: id === provider,
                  picked: id === (keyFor || connecting),
                }))}
                onPick={pickProvider}
              />
              {keyFor && !notice && (
                <p className="note">
                  {connecting ? "Checking the key…" : "Press Return to connect. The key is stored unencrypted on this computer."}
                </p>
              )}
            </>
          )}

          {view === "settings" && (
            <div className="view">
              <div className="setting">
                AI connection
                <button type="button" className="control" aria-label={`AI connection: ${active.label}`} onClick={() => show("connect")}>
                  {active.label}
                </button>
              </div>
              <label className="setting">
                Default model
                <select
                  className="control"
                  value={models.some((m) => m.name === defaultModel) ? defaultModel : models[0]?.name} // nothing saved means the first one
                  onChange={(e) => {
                    store.set("model", e.target.value);
                    setDefaultModel(e.target.value);
                    setModel(e.target.value);
                  }}
                >
                  {models.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="setting">
                Effort
                <select
                  className="control"
                  value={effort}
                  onChange={(e) => {
                    store.set("effort", e.target.value);
                    setEffort(e.target.value as Effort);
                  }}
                >
                  <option value="">Provider default</option>
                  {efforts.map((e) => (
                    <option key={e} value={e}>
                      {EFFORT_LABELS[e]}
                    </option>
                  ))}
                </select>
              </label>
              <div className="setting">
                Actions
                <button
                  type="button"
                  className="control"
                  aria-label={`Actions: ${actions.length} saved`}
                  onClick={() => {
                    setEditing("");
                    show("actions");
                  }}
                >
                  {actions.length} saved
                </button>
              </div>
              <div className="setting">
                Dev servers
                <button type="button" className="control" aria-label={`Dev servers: ${servers.length} saved`} onClick={() => openServers("settings")}>
                  {servers.length} saved
                </button>
              </div>
              <div className="setting">
                Shortcut to show and hide
                <button
                  type="button"
                  className="control control-plain"
                  aria-label={`Shortcut to show and hide: ${recording ? "press the new one" : keyLabel(shortcut)}`}
                  onClick={(e) => {
                    e.currentTarget.focus(); // WebKit does not focus a button on click, and the key presses go to the focused element
                    setRecording(!recording);
                  }}
                  onBlur={() => setRecording(false)}
                  onKeyDown={recordShortcut}
                >
                  {recording ? "Press new shortcut…" : keyLabel(shortcut)}
                </button>
              </div>
              <label className="setting">
                Clear chat when away for
                <select
                  className="control"
                  value={clearAfter}
                  onChange={(e) => {
                    store.set("clearAfter", e.target.value);
                    setClearAfter(e.target.value);
                  }}
                >
                  <option value="">Never</option>
                  <option value="1">1 minute</option>
                  <option value="5">5 minutes</option>
                  <option value="15">15 minutes</option>
                  <option value="60">1 hour</option>
                </select>
              </label>
              <label className="setting">
                Double-tap {MAC ? "left Command" : "Ctrl"} to attach a screenshot
                <input
                  type="checkbox"
                  // a native switch where WebKit has one, a checkbox elsewhere
                  {...{ switch: "" }}
                  checked={!doubleTap}
                  onChange={(e) => {
                    const value = e.target.checked ? "" : "off";
                    invoke("set_double_tap", { enabled: !value }).then(() => {
                      store.set("doubleTap", value);
                      setDoubleTap(value);
                    }, showError);
                  }}
                />
              </label>
            </div>
          )}
          <ActionSettings
            view={view}
            actions={actions}
            editing={editing}
            onEdit={(id) => {
              setEditing(id);
              show("action");
            }}
            onChange={(list, id) => {
              store.set("actions", JSON.stringify(list));
              setActions(list);
              setEditing(id);
              show("actions");
            }}
          />
          <ServerPanel
            view={view}
            servers={servers}
            live={live}
            editing={server}
            onEdit={(id) => {
              setServer(id);
              show("server");
            }}
            onChange={(list, id) => {
              store.set("servers", JSON.stringify(list));
              setServers(list);
              setServer(id);
              show("servers");
            }}
            onPickFolder={() => {
              picking.current = true;
              return invoke<string | null>("pick_folder").finally(() => (picking.current = false));
            }}
            onLostFocus={() => rootRef.current?.querySelector<HTMLElement>(".icon-button")?.focus()} // Back
            onAct={() => setNotice("")}
            onError={showError}
          />
          {!inChat(view) && notice && (
            <p className="note note-error" role="alert">
              {notice}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}

export default App;
