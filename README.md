# YANAI ASSIST
Web app (chat, image studio): https://yanai-ai.github.io/YANAI/
<img width="1916" height="985" alt="image" src="https://github.com/user-attachments/assets/3ed65ad5-60db-4a97-9992-a0cd436cccbf" />

## Desktop app: Yanai Code
The desktop app is **Yanai Code**, an AI coding agent in the style of Claude Code. Open a project folder and describe what you want; it plans, writes the files, runs commands and shows the result in a live preview on the right.

- Builds apps, games and websites, and previews them instantly (console errors, failed CDN files and syntax errors are fed back so it can fix them)
- Generates real images (photos, illustrations, game art) for the pages it builds, free and without a key
- Runs shell commands and dev servers (`npm run dev` and friends open in the preview automatically)
- Makes real PowerPoint decks (`.pptx`), renders HTML animations to MP4/WebM video, and exports PDFs
- Preview, Files and Terminal tabs; sessions saved per project; rewind any message to undo its file changes
- Permission modes: ask before edits, ask before commands (default), or full auto
- Models: **Auto** (recommended) picks the best free model you have a key for and switches when one hits its limit. Choices: Nemotron 3.5 Super VL, Nemotron 3 Ultra and Nemotron 3.5 Lightning on OpenRouter; GPT-OSS 120B, GPT-OSS 20B and Qwen 3.8 27B on Groq. Keys are shared with the website.
- Free limits: about 100 requests a day per Groq model, and 50 a day across OpenRouter's free models (1,000 a day after a one-time $10 OpenRouter credit). A single coding task can use 10 to 40 requests.

Download the latest version (rebuilt automatically on every push to `main`):

- Windows: https://github.com/yanai-ai/YANAI/releases/latest/download/Yanai-AI-Setup.exe
- Mac: https://github.com/yanai-ai/YANAI/releases/latest/download/Yanai-AI-Mac.dmg
- Linux: https://github.com/yanai-ai/YANAI/releases/latest/download/Yanai-AI-Linux.AppImage
- All files: https://github.com/yanai-ai/YANAI/releases/latest

The app is not code-signed, so Windows may show a SmartScreen warning ("More info" > "Run anyway") and on Mac you right-click the app > Open the first time.

### Files
- `code.html`, `code.js`, `code.css`: the Yanai Code interface and agent (also refreshed from GitHub Pages at launch, like the website files)
- `coder-host.js`: desktop-side file, terminal, preview, PowerPoint, video and PDF services
- `lib/`: bundled browser libraries (markdown, syntax highlighting, MP4/WebM muxers)
- Project notes for the agent: put a `YANAI.md` (or `AGENTS.md`) in a project folder and Yanai Code reads it as instructions.
