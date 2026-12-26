# Astral

A small always-on-top chat overlay for your desktop. Press **Ctrl+Shift+A** anywhere to show it, ask a question, and press **Esc** (or click away) to hide it again.

It talks to the AI you already pay for: a Claude or ChatGPT subscription, or an API key for Claude, OpenAI or Gemini.

## Using it

The bar stays in place, and one card grows down from it for the conversation, the model list, settings and connections. With nothing open, the model and settings buttons sit beside the bar as two round buttons.

- **Show / hide:** Ctrl+Shift+A (literal Control on macOS too). Changeable in settings.
- **Back:** Esc goes back one level: from an action to the list of actions, from there or the AI connection to settings, from settings or the model list to the chat, and from the chat it hides the window. The dev servers go back to where you opened them from. While the commands are listed, it clears the message box first.
- **Send:** Enter. Shift+Enter adds a new line. If a question fails, it returns to the message box with its attachments.
- **Actions:** saved prompts such as Fix grammar or Summarize. Type / to list them and keep typing to filter; Enter runs the first one, and the arrow keys reach the others. An action works on what is attached; with nothing attached, its prompt goes into the message box for you to add the text. The same list has your [dev servers](#dev-servers). A message that starts with / but matches nothing in it is sent as it is, and so is pasted text.
- **Stop:** the button that appears while an answer is being written, or Cmd+. (Ctrl+. on Windows and Linux). What has arrived stays as the answer; if nothing has, the question returns to the message box.
- **New chat:** the button that appears once there is a conversation, or Cmd+N (Ctrl+N on Windows and Linux). It also clears the message box and stops a reply still on its way.
- **Attach:** the + button, or paste a file or screenshot into the message box.
- **Copy:** under each answer. It puts the answer on the clipboard as Markdown. Each block of code has its own Copy, for the code alone.
- **Model:** the button to the right of the message box lists the models. Picking one changes it for the current chat.
- **Settings:** the settings button beside the model menu, or the Astral icon in the menu bar (macOS) or notification area (Windows). The same icon has **Quit Astral**. Cmd+, (Ctrl+, on Windows and Linux) also opens settings.

Answers appear as they are written, except with a ChatGPT subscription, where the CLI hands over the whole answer at the end. They are shown with their formatting, including tables and coloured code. Astral follows the system's light or dark appearance. It uses Liquid Glass on macOS 26 and later, a blurred background on older macOS, and a plain one on Windows and Linux.

## Dev servers

The **Dev servers** panel lists the servers running on this computer, by project and port, to open in the browser or stop. Save a project there, with its folder and the command that runs it, and Astral starts it for you in the Rex terminal, each server in a tab of its own under a session named "Dev servers". To open the panel, type / and pick **Dev servers**, or use settings or the Astral icon's menu.

There are three ways to start a saved server:

- **In the panel:** press **Start**. The row goes from "Starting…" to its port.
- **By command:** type / and the start of its name, or /start for all of them, and press Enter.
- **By snippet:** give the server a word of its own, such as `shop`. When that word is all there is in the message box, Enter starts the server. To send the word to the AI instead, pick **Send as a message** below it. A pasted word is always sent.

Starting one that already runs only shows the panel. Stop asks you to press it again. A server goes by its name in Rex, so stop it before you rename or delete it; a new folder or command counts from its next start.

**Show in Rex** brings Rex forward at the server's tab. For that, turn on Remote Control in Rex's settings, under General, Client Info. Without Rex you can still open and stop what is running.

## Connecting an AI

On first launch the window opens by itself and lists the providers. Pick one: a subscription connects right away, and an API provider asks for its key in the bar.

| Provider | What you need |
| --- | --- |
| Claude subscription | The `claude` CLI, signed in with your Claude plan |
| ChatGPT subscription | The `codex` CLI, signed in with your ChatGPT plan |
| Claude API | An API key from the [Claude Console](https://console.anthropic.com/) |
| OpenAI API | An API key from [platform.openai.com/api-keys](https://platform.openai.com/api-keys) |
| Gemini API | An API key from [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |

Paste the key and press Enter; it is checked before it is saved. Keys are stored unencrypted in the app's local data on your computer. The Claude API accepts image (PNG, JPEG, GIF, WebP) and PDF attachments only.

### Setting up a subscription

Subscriptions do not use an API key. Astral runs the official command-line tool for your plan and uses the login you set up there, so you need that tool installed and signed in once. Your login stays with the CLI; Astral never sees or stores it.

#### Claude subscription (Pro or Max)

1. Install Claude Code:

   ```sh
   # macOS or Linux
   curl -fsSL https://claude.ai/install.sh | bash
   ```

   ```powershell
   # Windows (PowerShell)
   irm https://claude.ai/install.ps1 | iex
   ```

   If you already have Node.js, `npm install -g @anthropic-ai/claude-code` works on every platform.

2. Sign in. This opens your browser; log in with the account that has your Claude plan:

   ```sh
   claude auth login
   ```

3. In Astral, pick **Claude subscription**.

#### ChatGPT subscription (a plan that includes Codex, such as Plus or Pro)

1. Install the Codex CLI:

   ```sh
   npm install -g @openai/codex
   ```

   On macOS, `brew install --cask codex` also works.

2. Sign in and choose **Sign in with ChatGPT** when asked:

   ```sh
   codex login
   ```

3. In Astral, pick **ChatGPT subscription**.

#### If it does not connect

- **"Could not start `claude`"** (or `codex`): the CLI is not installed, or not on your `PATH`. Open a new terminal and check that `claude --version` or `codex --version` prints a version, then restart Astral.
- **"Not signed in"**: run the sign-in command from step 2 again, then pick the provider again.
- To check a login yourself: `claude auth status` or `codex login status`.

Subscriptions accept image attachments only (PNG, JPEG, GIF, WebP). Each message is sent as a plain chat: the CLI runs without tools and without saving the conversation to its own history.

## Settings

- **Shortcut to show and hide** – click it, then press the new combination. It needs Ctrl, Alt/Option or Cmd/Win in it.
- **Clear chat when away for** – clears the conversation once you have been away for the chosen time. What you have typed or attached stays. Off by default.
- **Double-tap left Command to attach a screenshot** (Ctrl on Windows and Linux) – press the key twice quickly, from any app: Astral captures the display the pointer is on, opens, and attaches the picture. macOS asks for Screen Recording permission the first time. On Linux it works under X11, not Wayland.
- **Default model** – the model a new chat starts with.
- **Effort** – how hard the model thinks before answering. "Provider default" sends nothing; if a model rejects a level, set it back to that.
- **Actions** – add, change or delete the saved prompts. Edits you leave without saving are kept with their action until you quit Astral. "Restore defaults" brings back the built-in actions you deleted and changes nothing else; to reset one you edited, delete it first.
- **Dev servers** – the panel described [above](#dev-servers). Unsaved edits are kept as for actions.
- **AI connection** – switch provider or replace a key. The current connection stays until the new one checks out.

## Development

You need [Node.js](https://nodejs.org/), [Rust](https://rustup.rs/) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your platform. On Linux the screenshot feature also needs `libx11-dev libxcb1-dev libxrandr-dev libpipewire-0.3-dev libdbus-1-dev libclang-dev` (Debian/Ubuntu names).

```sh
npm install
npm run tauri dev      # run the app with hot reload
npm run tauri build    # build an installer for this platform
```

Tests for the Rust side:

```sh
cd src-tauri
cargo test                 # unit tests
cargo test -- --ignored    # live tests; each says above it what it needs
```

Windows installers are built by the **Windows build** GitHub Actions workflow, which is run manually and uploads the `.exe` and `.msi` as a run artifact and a draft release.
