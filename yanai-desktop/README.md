# Yanai AI

A free, open source chat client for OpenRouter and Groq. Runs as a web app (GitHub Pages) and as a desktop app for macOS and Windows.

## Project layout

```
src/            the app (index.html, styles.css, app.js, early.js, icon.svg)
src/vendor/     generated: pdf.js, mammoth, marked, DOMPurify, fonts, Tailwind CSS (git-ignored)
electron/       desktop shell (main.js, preload.js)
scripts/        build-vendor.js (copies libraries), serve.js (local web server)
.github/        workflows: desktop installers + GitHub Pages
```

## Run locally

```bash
npm install
npm start          # builds vendor files + CSS, opens the desktop app
npm run dev        # same, with DevTools
npm run serve      # web version at http://localhost:8000
```

## Build installers

```bash
npm run dist:mac   # on a Mac  -> dist/*.dmg, *.zip
npm run dist:win   # on Windows -> dist/*.exe (installer + portable)
```

Or let GitHub build both: push a tag such as `v1.0.0` (`git tag v1.0.0 && git push --tags`).
The `Build desktop apps` workflow attaches the installers to a GitHub Release.

## Unsigned apps (free distribution)

Builds are not code-signed, which keeps everything free. Users will see a warning once:

- **macOS:** right-click the app, choose Open, then Open again. If macOS says the app is damaged, run
  `xattr -cr "/Applications/Yanai AI.app"` once.
- **Windows:** SmartScreen shows "Windows protected your PC". Click More info, then Run anyway.

Removing these warnings requires paid certificates (Apple Developer Program, a Windows code-signing certificate).

## Where desktop data lives

- Chats, library and settings: `yanai-store.json` in the app data folder
- API keys: `yanai-keys.json`, encrypted with the OS keychain (Keychain on macOS, DPAPI on Windows)

The app data folder is `~/Library/Application Support/Yanai AI` on macOS and `%APPDATA%\Yanai AI` on Windows.
Use Settings > General > Export Data to move chats from the web version to the desktop app (keys are not exported).

## Web deployment

The `Deploy web version` workflow runs `npm run build:web` and publishes `src/` to GitHub Pages.
In the repo settings, set Pages > Source to "GitHub Actions".
