import Anthropic from "@anthropic-ai/sdk";
import { Channel, invoke } from "@tauri-apps/api/core";
import * as gemini from "./gemini";
import { SYSTEM } from "./gemini";
import { sse } from "./sse";
import type { Effort, Message, Model, Stream } from "./gemini";

export type Provider = {
  label: string;
  // API-key providers only; subscription providers reuse the login of the user's installed CLI
  keyHint?: string;
  // file types the attach picker offers; unset means any
  accept?: string;
  // levels the effort setting offers; unset means low, medium and high
  efforts?: Effort[];
  listModels(key: string): Promise<Model[]>;
  generate(key: string, model: string, messages: Message[], effort: Effort, stream: Stream): Promise<string>;
};

const turns = (messages: Message[]) => messages.filter((m) => m.role !== "error");
export const dataUrl = (a: { mimeType: string; data: string }) => `data:${a.mimeType};base64,${a.data}`;

// ---------- OpenAI API ----------

async function openai(key: string, path: string, body?: unknown, signal?: AbortSignal) {
  const res = await fetch(`https://api.openai.com/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new Error(json?.error?.message ?? `OpenAI request failed (${res.status})`);
  }
  return res;
}

export function toOpenAIInput(messages: Message[]) {
  return turns(messages).map((m) =>
    m.role === "model"
      ? { role: "assistant", content: m.text }
      : {
          role: "user",
          content: [
            ...(m.attachments ?? []).map((a) =>
              a.mimeType.startsWith("image/")
                ? { type: "input_image", image_url: dataUrl(a) }
                : { type: "input_file", filename: a.name, file_data: dataUrl(a) },
            ),
            ...(m.text ? [{ type: "input_text", text: m.text }] : []),
          ],
        },
  );
}

// ---------- Claude API ----------

const claude = (key: string) => new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });

// shortcut: only images and PDFs are sent as attachments (see `accept` below), add text documents when needed
export function toClaudeMessages(messages: Message[]): Anthropic.MessageParam[] {
  return turns(messages).map((m) => ({
    role: m.role === "model" ? "assistant" : "user",
    content: [
      ...(m.attachments ?? []).map(
        (a): Anthropic.ContentBlockParam =>
          a.mimeType === "application/pdf"
            ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: a.data } }
            : {
                type: "image",
                source: {
                  type: "base64",
                  media_type: a.mimeType as Anthropic.Base64ImageSource["media_type"],
                  data: a.data,
                },
              },
      ),
      ...(m.text ? [{ type: "text" as const, text: m.text }] : []),
    ],
  }));
}

// ---------- subscriptions, through the user's own CLI login ----------

// shortcut: the CLIs get the chat as one flattened prompt with every image of the chat attached to it, switch to their session resume when long chats matter
export function toTranscript(messages: Message[]) {
  const list = turns(messages);
  // the marker ties each image to its turn, and keeps an image-only prompt from being empty
  const said = (m: Message) =>
    [m.text, ...(m.attachments ?? []).map((a) => `[attached image: ${a.name}]`)].filter(Boolean).join("\n");
  if (list.length === 1) return said(list[0]);
  return (
    "Continue this conversation. Reply only with the next assistant message.\n\n" +
    list.map((m) => `${m.role === "model" ? "Assistant" : "User"}: ${said(m)}`).join("\n\n")
  );
}

const CLAUDE_EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

function cli(name: "claude" | "codex", label: string, models: () => Promise<Model[]>, efforts?: Effort[]): Provider {
  return {
    label,
    efforts,
    accept: "image/png,image/jpeg,image/gif,image/webp",
    async listModels() {
      await invoke("cli_status", { cli: name }); // rejects when the CLI is missing or signed out
      const list = await models();
      // "default" leaves the model to the CLI's own config; offered only when there is no list to pick from
      return list.length ? list : [{ name: "default", displayName: "Default" }];
    },
    generate(_key, model, messages, effort, { signal, onText }) {
      const id = crypto.randomUUID();
      const stop = () => invoke("cli_stop", { id }).catch(console.error);
      let text = "";
      // An empty piece comes first, once Rust knows the id: a stop sent before that may have overtaken the question, so it goes again.
      const pieces = new Channel<string>((piece) => {
        if (signal.aborted) stop();
        else if (piece) onText((text += piece));
      });
      const answer = invoke<string>("cli_ask", {
        id,
        cli: name,
        model,
        effort,
        // shortcut: the CLIs keep their own system prompt, so ours leads the prompt; move to their system-prompt flags if they ignore it
        prompt: `${SYSTEM}\n\n${toTranscript(messages)}`,
        images: turns(messages).flatMap((m) => m.attachments ?? []),
        pieces,
      });
      // like a fetch, it is over for the caller as soon as it is stopped
      const stopped = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => {
          stop();
          reject(signal.reason);
        });
      });
      return Promise.race([answer, stopped]);
    },
  };
}

type CodexModel = { slug: string; display_name: string; visibility: string; priority: number };

// codex ships its own model catalog, so the list follows the installed CLI
export function toCodexModels(catalog: string): Model[] {
  const { models } = JSON.parse(catalog) as { models: CodexModel[] };
  return models
    .filter((m) => m.visibility === "list")
    .sort((a, b) => a.priority - b.priority)
    .map((m) => ({ name: m.slug, displayName: m.display_name }));
}

export const providers: Record<string, Provider> = {
  "claude-cli": cli(
    "claude",
    "Claude subscription",
    async () => ["Fable", "Opus", "Sonnet", "Haiku"].map((m) => ({ name: m.toLowerCase(), displayName: m })),
    CLAUDE_EFFORTS,
  ),
  // an older codex without the catalog command lists nothing
  "codex-cli": cli("codex", "ChatGPT subscription", () =>
    invoke<string>("codex_models").then(toCodexModels, () => []),
  ),
  anthropic: {
    label: "Claude API",
    keyHint: "Claude API key",
    accept: "image/png,image/jpeg,image/gif,image/webp,application/pdf", // the API rejects other types
    efforts: CLAUDE_EFFORTS,
    async listModels(key) {
      const models: Model[] = [];
      for await (const m of claude(key).models.list()) models.push({ name: m.id, displayName: m.display_name });
      return models;
    },
    async generate(key, model, messages, effort, { signal, onText }) {
      const stream = claude(key).messages.stream(
        {
          model,
          max_tokens: 16000,
          system: SYSTEM,
          messages: toClaudeMessages(messages),
          ...(effort && { output_config: { effort } }),
        },
        { signal },
      );
      let text = "";
      stream.on("text", (more) => onText((text += more)));
      const res = await stream.finalMessage();
      if (res.stop_reason === "refusal") throw new Error("Claude declined to answer");
      return res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    },
  },
  openai: {
    label: "OpenAI API",
    keyHint: "OpenAI API key",
    async listModels(key) {
      const res = await openai(key, "models");
      const body = await res.json().catch(() => null);
      const data: { id: string; created: number }[] = body?.data ?? [];
      // /models also lists embedding, audio and image models, which cannot chat
      return data
        .filter((m) => /^(gpt-|o\d|chatgpt-)/.test(m.id) && !/audio|realtime|image|tts|transcribe|search|instruct/.test(m.id))
        .sort((a, b) => b.created - a.created)
        .map((m) => ({ name: m.id, displayName: m.id }));
    },
    async generate(key, model, messages, effort, { signal, onText }) {
      const body = {
        model,
        instructions: SYSTEM,
        input: toOpenAIInput(messages),
        stream: true,
        ...(effort && { reasoning: { effort } }),
      };
      let text = "";
      for await (const event of sse(await openai(key, "responses", body, signal))) {
        switch (event.type) {
          case "response.output_text.delta":
          case "response.refusal.delta":
            onText((text += event.delta));
            break;
          case "error": // documented flat, but reported to come nested as well
          case "response.failed":
            throw new Error((event.response?.error ?? event.error ?? event).message ?? "OpenAI request failed");
          case "response.incomplete": // at the output limit, say: what there is of it is still the answer
          case "response.completed": {
            const reason = event.response?.incomplete_details?.reason;
            if (!text) throw new Error(reason ? `OpenAI returned no answer (${reason})` : "OpenAI returned no answer");
            return text;
          }
        }
      }
      throw new Error("The answer from OpenAI broke off.");
    },
  },
  gemini: { label: "Gemini API", keyHint: "Gemini API key", listModels: gemini.listModels, generate: gemini.generate },
};

if (import.meta.env.DEV) {
  const chat: Message[] = [
    { role: "user", text: "hi", attachments: [{ name: "a.png", mimeType: "image/png", data: "QQ==" }] },
    { role: "error", text: "boom" },
    { role: "model", text: "yo" },
  ];
  const same = (got: unknown, want: unknown, name: string) =>
    console.assert(JSON.stringify(got) === JSON.stringify(want), `${name} self-check failed`, got);
  same(
    toOpenAIInput(chat),
    [
      { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,QQ==" }, { type: "input_text", text: "hi" }] },
      { role: "assistant", content: "yo" },
    ],
    "toOpenAIInput",
  );
  same(
    toClaudeMessages(chat),
    [
      { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QQ==" } }, { type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "yo" }] },
    ],
    "toClaudeMessages",
  );
  same(toTranscript(chat.slice(0, 1)), "hi\n[attached image: a.png]", "toTranscript");
  same(toTranscript(chat).split("\n\n").slice(1), ["User: hi\n[attached image: a.png]", "Assistant: yo"], "toTranscript");
  same(
    toCodexModels('{"models":[{"slug":"b","display_name":"B","visibility":"list","priority":2},{"slug":"x","display_name":"X","visibility":"hide","priority":0},{"slug":"a","display_name":"A","visibility":"list","priority":1}]}'),
    [{ name: "a", displayName: "A" }, { name: "b", displayName: "B" }],
    "toCodexModels",
  );
}
