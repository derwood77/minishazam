# MiniShazam

A zero-dependency, 100% browser-based audio fingerprinting app (simplified Shazam-style) built with plain HTML, CSS, JavaScript, and the Web Audio API.

## Run locally

For microphone access, serve the folder over `localhost`:

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000`.

## Deploy to GitHub Pages

1. Upload the files in this folder (`index.html`, `styles.css`, `fingerprint.js`, `matcher.js`, `app.js`, `README.md`) to the root of a GitHub repository.
2. In the repository, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to **Deploy from a branch**, select `main` and `/ (root)`, and click **Save**.
4. Your app will be live over HTTPS (required for mic access on desktop and mobile) at `https://<your-username>.github.io/<repo-name>/`.

## Optional: Pre-index a shared tune catalog

By default, added tunes are stored in each visitor's own browser (`IndexedDB`). To give all first-time visitors a preloaded catalog:

1. Open the app locally and add your reference tunes.
2. Click **Export DB** to download `mini-shazam-db.json` (contains only compact frequency-peak hashes, not playable audio).
3. Place `mini-shazam-db.json` in the root of your repo alongside `index.html` and commit/push it.

On a visitor's first load, `app.js` automatically fetches `./mini-shazam-db.json` if present. If a visitor clicks **Clear**, their empty choice is saved locally so it won't unexpectedly reload on refresh.
