import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Attachment, Effort, Message, Model } from "./gemini";
import { providers } from "./providers";
import { MAC, native, startGlass } from "./glass";
import "./App.css";

// what the card shows below the bar; Esc goes back one: connect, settings, chat, hidden
type View = "chat" | "model" | "settings" | "connect";

const BASE_EFFORTS: Effort[] = ["low", "medium", "high"];
const EFFORT_LABELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const NO_MODEL = "There is no model to ask. Check the AI connection in settings.";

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
};

const Icon = ({ name }: { name: keyof typeof ICONS }) => (
  <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={ICONS[name]} />
  </svg>
);

type Option = { id: string; name: string; note?: string; selected: boolean; picked?: boolean };

// rows the arrow keys walk through, as in Spotlight's results
function List({ label, options, onPick }: { label: string; options: Option[]; onPick: (id: string) => void }) {
  const start = Math.max(0, options.findIndex((o) => o.selected));
  return (
    <div
      className="list"
      role="listbox"
      aria-label={label}
      onKeyDown={(e) => {
        const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const rows = [...e.currentTarget.children] as HTMLElement[];
        rows[(rows.indexOf(document.activeElement as HTMLElement) + step + rows.length) % rows.length]?.focus();
      }}
    >
      {options.map((o, i) => (
        <button
          key={o.id}
          type="button"
          role="option"
          className={o.picked ? "option picked" : "option"}
          aria-selected={o.selected}
          data-focus={i === start || undefined}
          onClick={() => onPick(o.id)}
        >
          <span className="option-name">{o.name}</span>
          {o.note && <span className="option-note">{o.note}</span>}
          {o.selected && <span aria-hidden="true">✓</span>}
        </button>
      ))}
    </div>
  );
}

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
  const active = providers[provider]; // undefined until onboarding is done
  const [view, setView] = useState<View>(active ? "chat" : "connect");
  const [keyFor, setKeyFor] = useState(""); // the provider whose key is being entered
  const [key, setKey] = useState("");
  const [connecting, setConnecting] = useState(""); // the provider being checked
  const [notice, setNotice] = useState(""); // what went wrong in settings or while connecting
  // the format the Rust side parses: modifiers, then a KeyboardEvent.code
  const [shortcut, setShortcut] = useState(() => store.get("shortcut") || "Ctrl+Shift+KeyA");
  const [recording, setRecording] = useState(false);
  const [clearAfter, setClearAfter] = useState(() => store.get("clearAfter")); // minutes; "" is never
  const [doubleTap, setDoubleTap] = useState(() => store.get("doubleTap")); // "off", or "" for on

  const rootRef = useRef<HTMLElement>(null);
  const glass = useRef<ReturnType<typeof startGlass>>(undefined);
  const contentRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const efforts = active?.efforts ?? BASE_EFFORTS;
  // The native file picker takes focus from the window; that must not count as clicking outside.
  const picking = useRef(false);
  const request = useRef(0); // a reply to any but the latest is dropped
  const pointer = useRef(""); // where it was last seen on the screen
  const scrolled = useRef(0); // where the chat was left, for coming back to it
  // for what finishes later, when any of these may have changed
  const now = useRef({ view, provider, messages });
  now.current = { view, provider, messages };

  const showError = (e: unknown) => {
    const text = errorText(e);
    if (now.current.view === "settings" || now.current.view === "connect") setNotice(text);
    else setMessages((m) => [...m.filter((old) => old.role !== "error" || old.text !== text), { role: "error", text }]);
  };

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

  function show(next: View) {
    if (next !== now.current.view) fadeOut();
    if (now.current.view === "chat") scrolled.current = contentRef.current!.scrollTop;
    setView(next);
    setKeyFor("");
    setKey("");
    setNotice("");
  }

  // what a new chat starts with: the default, or the first where that is unset or no longer offered
  const startModel = () => (models.find((m) => m.name === defaultModel) ?? models[0])?.name ?? model;

  // the providers are sent the whole chat each time, so dropping the messages is the whole context
  function newChat() {
    if (view === "chat") fadeOut();
    request.current++; // a reply still on its way belongs to the chat being left
    setBusy(false);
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
    contentRef.current!.scrollTop = view === "chat" ? scrolled.current : 0;
  }, [view]);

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
        rootRef.current?.animate([{ transform: "scale(0.96)" }, {}], { duration: 200, easing: "cubic-bezier(0.32, 0.72, 0, 1)" });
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
        if (view === "connect" && active) show("settings");
        else if (view === "connect" && keyFor) show("connect");
        else if (view === "settings" || view === "model") show("chat");
        else hide();
      } else if (command && e.key === "," && active) show("settings");
      else if (command && e.key === "n" && active) newChat();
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

  // the question goes to the top, so its answer is read from the start
  const seen = useRef(messages);
  useEffect(() => {
    if (view !== "chat" || seen.current === messages) return; // coming back to a chat with nothing new keeps its place
    seen.current = messages;
    const questions = contentRef.current?.querySelectorAll<HTMLElement>(".message-user");
    const last = questions?.[questions.length - 1];
    const top = last && questions.length > 1 ? last.offsetTop + 1 : 0; // past its own hairline, which would double the bar's
    contentRef.current?.scrollTo({ top: messages[messages.length - 1]?.role === "error" ? contentRef.current.scrollHeight : top, behavior: still() ? "auto" : "smooth" });
  }, [messages, view]);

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
        request.current++; // with the reply still on its way to it
        setBusy(false);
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

  async function send() {
    const text = input.trim();
    if (busy || (!text && !attachments.length)) return;
    if (!model) return showError(NO_MODEL);
    const past = messages.filter((m) => m.role !== "error");
    const next: Message[] = [...past, { role: "user", text, attachments }];
    const id = ++request.current;
    setMessages(next);
    setInput("");
    setAttachments([]);
    setBusy(true);
    try {
      const reply = await active.generate(apiKey, model, next, effort);
      if (id !== request.current) return;
      if (!reply.trim()) throw new Error("The answer came back empty.");
      setMessages((m) => [...m, { role: "model", text: reply }]);
    } catch (e) {
      if (id !== request.current) return;
      // back into the field, ahead of anything typed since: left in the chat, it would be sent again with every later one
      setMessages([...past, { role: "error", text: errorText(e) || "The request failed." }]);
      setInput((typed) => [text, typed].filter(Boolean).join("\n"));
      setAttachments((added) => [...attachments, ...added]);
    } finally {
      if (id === request.current) setBusy(false);
    }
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

  const back = view === "connect" && active ? "settings" : "chat";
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
          {view === "chat" || view === "model" ? (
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
                onChange={(e) => setInput(e.target.value)}
                onPaste={(e) => {
                  // text pastes as usual, also from apps that put a picture of it alongside
                  // (an image copied in a browser comes with HTML too, but that holds only the image)
                  const html = new DOMParser().parseFromString(e.clipboardData.getData("text/html"), "text/html");
                  if (!e.clipboardData.files.length || html.body.textContent?.trim()) return;
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }}
                onKeyDown={(e) => {
                  if (!isSubmit(e)) return;
                  e.preventDefault();
                  send();
                }}
              />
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
                <button type="button" className="icon-button" aria-label="Back" title="Back" data-focus={view === "settings" || undefined} onClick={() => show(back)}>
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
                  {view === "settings" ? "Settings" : active ? "AI connection" : "Connect an AI to start"}
                </h1>
              )}
            </>
          )}
          {active && (
            <button
              type="button"
              className="icon-button"
              aria-label="Settings"
              aria-expanded={view === "settings" || view === "connect"}
              title="Settings"
              onClick={() => show(view === "settings" || view === "connect" ? "chat" : "settings")}
            >
              <Icon name="settings" />
            </button>
          )}
        </div>
        {(view === "chat" || view === "model") && attachments.length > 0 && (
          <ul className="chips">
            {attachments.map((a, i) => (
              <li key={i} className="chip">
                <span className="chip-name">{a.name}</span>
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
      </div>

      <div className="body">
        <div className="content" ref={contentRef}>
          {messages.length > 0 && (
            <div className="view messages" hidden={view !== "chat"} role="log" aria-live="polite" aria-label="Conversation" tabIndex={0}>
              {messages.map((m, i) => (
                <div key={i} className={`message message-${m.role}`} role={m.role === "error" ? "alert" : undefined}>
                  {m.role !== "error" && <span className="sr-only">{m.role === "user" ? "You:" : "Astral:"}</span>}
                  {m.role === "model" ? (
                    <Markdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        a: ({ href, children }) => (
                          <a
                            href={href}
                            onClick={(e) => {
                              e.preventDefault();
                              if (href) openUrl(href).catch(showError);
                            }}
                          >
                            {children}
                          </a>
                        ),
                      }}
                    >
                      {m.text}
                    </Markdown>
                  ) : (
                    <p className="message-text">{m.text}</p>
                  )}
                  {m.attachments && m.attachments.length > 0 && (
                    <ul className="message-files">
                      {m.attachments.map((a, j) => (
                        <li key={j} className="chip">
                          <span className="chip-name">{a.name}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
              {busy && <div className="message message-thinking">Thinking…</div>}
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
          {(view === "settings" || view === "connect") && notice && (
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
