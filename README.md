# Junie Desktop

An unofficial, modest desktop companion for the Junie CLI. It uses Junie's local Agent Client Protocol (ACP) process and leaves account sign-in, model selection, provider configuration, and billing to Junie.

## Features

- Start sessions in a selected project and reopen Junie sessions exposed through ACP. Keep sessions running while switching between sessions or projects, and send prompts to different sessions in parallel. While Junie is working, queue a prompt for later or steer the current task when the Junie CLI advertises steering support.
- Keep a local session list and transcript preview with per-session activity status, streaming replies, and queued permission or form requests. Stop cancels the selected session; quitting the app closes all its Junie processes.
- See and change the current Junie model and reasoning effort below the prompt. The selectors use the signed-in account's live model catalog and supported effort levels from `junie list-models`.
- Negotiate ACP V2 when Junie supports it, with a V1 reconnect fallback for older CLI versions. V2 sessions can advertise slash commands, display agent plans, and request structured form input.
- Use `/goal` for multi-step work. Junie Desktop uses the native ACP command when the active session advertises Goal; otherwise it pipes an `orchestratedTask` JSON input to Junie CLI and streams JSONL progress and results into the same desktop session.
- Paste, drop, or select screenshots and documents. Images are saved in the project and added to the prompt as Junie `@path` references; supported ACP versions also receive image content directly.
- Preview screenshots in the conversation and open a movable, resizable preview window with zoom controls.
- Dictate with local CPU Parakeet.
- Play replies with local Kokoro speech synthesis.
- Use British or American pronunciation with the bundled loqui-g2p phonemizer.
- Open File → Settings, Help → Diagnostics for Junie CLI status and version, and Help → About for the CLI version.

Screenshot files are kept in the selected project. Junie Desktop creates `.junie-desktop/.gitignore` so generated attachments are excluded from Git.

## Security and data handling

Junie Desktop has no account or cloud service of its own. It has no telemetry, analytics, crash reporting, or remote usage logging, and does not send usage metrics or chat data to the app's maintainers. Preferences, session history, transcripts, and cached speech models are stored locally in the signed-in user's application data. Screenshots and documents added to a chat are copied into `.junie-desktop/attachments/` in the selected project.

For AI conversations, Junie Desktop starts the Junie CLI on the same computer and sends prompts, file references, and supported image content to it over the local Agent Client Protocol. The desktop app has no native LLM API integration and does not select or route requests to another provider. Junie CLI uses the user's existing sign-in and configuration; it may send prompts and context to the AI service configured for that account.

Speech recognition and synthesis run locally with Parakeet and Kokoro. On first use, the app downloads speech runtime or model files from fixed GitHub and Hugging Face URLs and stores them in the user's local application data. These requests download assets; they do not include prompts, transcripts, screenshots, or recordings. The app does not write or send usage logs, though Junie CLI may keep data according to its own behaviour and configuration.

## Code signing policy

Free code signing provided by SignPath.io, certificate by SignPath Foundation.

- **Committers and reviewers:** [engineering-staff](https://github.com/orgs/footprint-it-solutions/teams/engineering-staff) — Andrew Hemming ([@drewhemm](https://github.com/drewhemm)).
- **Approvers:** [Footprint IT Solutions organization owners](https://github.com/orgs/footprint-it-solutions/people?query=role%3Aowner) — Andrew Hemming ([@drewhemm](https://github.com/drewhemm)); an approver reviews and approves each signing request.
- **Privacy:** See [Security and data handling](#security-and-data-handling). This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. Junie CLI and the AI service configured for the user's account have their own privacy policies.

## Install on Windows

In a normal PowerShell window, paste this command to install the v0.2.0 Windows x64 release for the signed-in user:

```powershell
$env:JUNIE_DESKTOP_GITHUB_REPOSITORY=''; $env:JUNIE_DESKTOP_RELEASE_BASE='https://github.com/footprint-it-solutions/junie-desktop/releases/download/v0.2.0'; irm 'https://raw.githubusercontent.com/footprint-it-solutions/junie-desktop/main/install-junie-desktop.ps1' | iex
```

The bootstrap verifies the ZIP SHA-256, installs into `%LOCALAPPDATA%\Programs\Junie Desktop User`, and creates per-user Start Menu and Desktop shortcuts without Administrator access. Junie CLI must already be installed and signed in.

## Requirements

- Windows 11 is the primary target. Electron also runs on Linux and macOS for development.
- Junie CLI installed and available as `junie` on `PATH`, with its normal authentication already configured.
- A microphone and audio output for voice features.

Junie Desktop does not bundle Junie CLI, an LLM provider, or credentials. Start Junie CLI once and finish its sign-in before using this app.

On Windows, Junie Desktop also reads the current user and machine `PATH` values from the registry and checks `%USERPROFILE%\.local\bin`, which covers the default Junie CLI install location when Explorer has an older environment.

## Voice input and output

Voice input uses Parakeet locally on the CPU. The Windows app bundles NVIDIA's NeMo-Speech.cpp runtime, starts its local service when voice input is first used, and stops it when the app exits.

The first Parakeet recording downloads the pinned Q8_0 model (about 714 MB) into the current user's Junie Desktop data folder and verifies its SHA-256 before loading it. Later use can work offline. The runtime archive is about 8.7 MB. Runtime license and third-party notices ship with the app; the model's CC BY 4.0 attribution is in `licenses/PARAKEET-MODEL-NOTICE.txt`.

Voice input only transcribes into the draft prompt; it never submits the prompt. Voice output uses local Kokoro synthesis with `sherpa-onnx-node`. The first use downloads the Kokoro model (about 700 MB unpacked). Choose a British or American English voice in Preferences. Recordings and generated speech are not retained by the app after use.

In **Preferences → Audio devices**, choose the microphone for PTT and voice recording and the output device for voice playback. **System default** follows the devices selected in Windows. Refresh the device list after connecting or disconnecting audio hardware; the app releases the microphone immediately afterward.

## Run and package from source

Development requires Node.js 22 or newer and npm. Windows builds from Linux also need Rust 1.92 or newer, Cargo, the `x86_64-pc-windows-gnu` Rust target, and MinGW-w64.

```sh
npm install
npm start
```

Run the session lifecycle, ACP compatibility, and slash-command tests with:

```sh
npm test
```

Build an unpacked Windows app with:

```sh
npm run package:win
```

The app is written to `dist/win-unpacked`. To build a Windows NSIS installer, run:

```sh
npm run package:win:installer
```

The NSIS installer is configured for per-user installation under `%LOCALAPPDATA%\Programs` and does not request Administrator access. The portable ZIP package uses the included installer scripts to create per-user Start Menu and Desktop shortcuts.

The Windows package includes the loqui-g2p pronunciation helper and the NeMo-Speech.cpp runtime. Runtime code and data notices ship under the app's `licenses` directory.

## Screenshots and ACP

The app listens for pasted image data in the composer, so `Ctrl+V` works even though the Junie terminal UI does not paste screenshots from the clipboard. It also accepts screenshot files from the file picker or drag and drop. Each image is copied into the selected project and referenced with Junie's `@path` syntax. When Junie advertises ACP image prompt support, the same image is sent through ACP too; older builds still receive the project file path.

Images sent in ACP prompts are limited to five screenshots and 10 MiB total. Chat previews are reduced to small thumbnails in the app's local session store. The larger preview window keeps the image at useful resolution and supports `Ctrl`/`Command` + `+`, `-`, and `0` zoom shortcuts.

Model availability and effort choices come from the installed Junie CLI at runtime, so the list follows the account and custom model profiles configured for that user. The model and effort controls appear below the composer while a session is open.

Junie Desktop requests ACP V2 first and reconnects with V1 client capabilities when an agent selects V1. ACP V2 remains a preview and its support varies by Junie CLI version. The app uses native ACP command handling when Junie advertises `/goal` for the active session. If Goal is not advertised, the app starts a separate CLI session with `--input-format json --output-format json-stream`, sends `{ "orchestratedTask": { "task": "..." } }` over stdin, and displays its streamed progress and final answer in the desktop transcript. This uses the CLI's structured Goal task input, not a literal `/goal` prompt sent to ACP.

ACP-created session IDs are not currently resumable by the Junie CLI Goal command. To carry conversation context across this protocol boundary, the first fallback Goal receives recent user and Junie transcript text, including project `@path` references, up to 50,000 characters. If the user returns to ACP chat and then starts another Goal, the new visible transcript since the previous Goal is also bridged, with the same limit. The app shows when messages are omitted to fit that limit. ACP tool results and other hidden runtime state are not transferred. Junie returns its own CLI session ID; the app stores it and includes it in later structured Goal inputs so they resume the same CLI session. Goal runs can be stopped independently and continue while the user switches projects or sessions.

This CLI and JSONL path is a compatibility workaround. Native ACP V2 Goal support, once Junie exposes it in the active ACP session, is intended to supersede the fallback. [Junie ACP slash-command availability](https://junie.jetbrains.com/docs/slash-commands.html) is determined by the agent.

## Scope

Junie Desktop keeps an independent ACP process for each open session, so changing the selected session or project does not stop work in the others. Each session runs one foreground prompt at a time; additional prompts can be queued and are sent in order when the session becomes ready. Queue entries are stored with local session history. Steer uses Junie's advertised ACP steering extension to add a prompt to the current task, and falls back to the queue if Junie has already finished by the time the steer reaches it. Different sessions can run simultaneously. Sessions in the same project still share its files, so use separate Git worktrees when concurrent edits need filesystem isolation. Session listing, image prompt support, and prompt steering are capability-checked at runtime because ACP features can vary between Junie CLI releases.

The app does not implement additional model providers, native LLM APIs, a browser, workspace editors, terminals, or MCP management. ACP V2 plan updates and subagent activity are surfaced in the session UI; there is not a separate subagent transcript view. A Goal fallback uses the selected model when that model is available through `junie list-models` and stores its CLI session ID with the desktop session history.

## References

- [NVIDIA NeMo-Speech.cpp Windows installation](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/main/docs/install.md)
- [NVIDIA NeMo-Speech.cpp server API](https://github.com/NVIDIA/NeMo-Speech.cpp/blob/main/docs/server.md)
- [Junie CLI quickstart](https://junie.jetbrains.com/docs/junie-cli.html)
- [Junie for ACP clients](https://junie.jetbrains.com/docs/junie-cli-acp.html)
- [Junie CLI parameters](https://junie.jetbrains.com/docs/parameters.html)
- [Junie slash commands and ACP support](https://junie.jetbrains.com/docs/slash-commands.html)
- [Agent Client Protocol](https://agentclientprotocol.com/)
- [ACP V2 migration guide](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v2/migration.mdx)

## License

MIT. See [LICENSE](./LICENSE).
