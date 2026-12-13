# Soundboard

A static web page with a grid of emoji buttons; each one plays a short sound.
Only one sound plays at a time, clicking the playing button stops it.

## Files

- `index.html`: the buttons. Each has `data-sound="<name>"` (plays `media/<name>.mp3`),
  an `aria-label` and, in a comment above it, the source page of the sound.
- `soundboard.js`: playback, `styles.css`: layout.
- `tests/e2e.mjs`: browser test (headless Chromium, no dependencies, Node >= 22).

## Adding a sound

1. Put the MP3 into `media/` (short: at most about 5 seconds).
2. Add a button to `index.html`, with the source URL and author in a comment above it:
   ```html
   <!-- Title by Author: https://pixabay.com/sound-effects/... -->
   <button class="emoji-button" data-sound="name" aria-label="What it sounds like" aria-pressed="false">🐸</button>
   ```
3. Run the test: `node tests/e2e.mjs` (set `CI=1` where Chromium needs `--no-sandbox`,
   `CHROMIUM=...` for another browser binary). It fails if a button has no sound,
   a file is missing or unused, or a file does not load.

## Deployment

Every push to `main` runs `.github/workflows/deploy.yml`: minify, test the minified site,
force-push the result to the `dist` branch and call the server's webhook
(repository secret `WEBHOOK_SECRET`).

## License

The sounds are from [Pixabay](https://pixabay.com/) under the
[Pixabay Content License](https://pixabay.com/service/license-summary/), which allows them
in a website but not their distribution as standalone files. That is why this repository
is private. The source page of every sound is noted in `index.html`.
