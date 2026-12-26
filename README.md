# Astral

A small always-on-top chat overlay for your desktop. Press **Ctrl+Shift+A** anywhere to show it, ask a question, and press **Esc** (or click away) to hide it again.

It talks to the AI you already pay for: a Claude or ChatGPT subscription, or an API key for Claude, OpenAI or Gemini.

## Using it

The bar stays in place, and one card grows down from it for the conversation, the model list, settings and connections. With nothing open, the model and settings buttons sit beside the bar as two round buttons.

- **Show / hide:** Ctrl+Shift+A (literal Control on macOS too). Changeable in settings.
- **Back:** Esc goes back one level: from the AI connection to settings, from settings or the model list to the chat, and from the chat it hides the window.
- **Send:** Enter. Shift+Enter adds a new line. If a question fails, it returns to the message box with its attachments.
- **New chat:** the button that appears once there is a conversation, or Cmd+N (Ctrl+N on Windows and Linux). It also clears the message box and drops a reply still on its way.
- **Attach:** the + button, or paste a file or screenshot into the message box.
- **Model:** the button to the right of the message box lists the models. Picking one changes it for the current chat.
- **Settings:** the settings button beside the model menu, or the Astral icon in the menu bar (macOS) or notification area (Windows). The same icon has **Quit Astral**. Cmd+, (Ctrl+, on Windows and Linux) also opens settings.

Answers are shown with their formatting, including tables. Astral follows the system's light or dark appearance. It uses Liquid Glass on macOS 26 and later, a blurred background on older macOS, and a plain one on Windows and Linux.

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
cargo test -- --ignored    # live test; needs both CLIs installed and signed in
```

Windows installers are built by the **Windows build** GitHub Actions workflow, which is run manually and uploads the `.exe` and `.msi` as a run artifact and a draft release.
