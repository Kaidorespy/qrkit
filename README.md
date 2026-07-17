# QRKit

> ⚠️ **Status: untested.** Built in a single automated pass and not yet tested or used by a human. Any "verified / tested / exercised" language below describes checks the build agent ran in its own sandbox — treat those as *claims*, not confirmation. Expect bugs. Bug reports and PRs welcome.

A small, honest QR code generator and scanner. Part of `toolbox` — no ads, no
accounts, no analytics, no cloud round-trip for your data. Two pieces:

1. **`webapp/`** — a self-contained PWA (Generate + Scan tabs) that runs in
   any browser and installs to your phone's home screen.
2. **`desktop/`** — a Python script that screenshots your screen (or reads an
   image file) and decodes any QR code it finds, for the "see a QR code on a
   computer screen, decode it instantly" use case.

Both pieces are full implementations, not stubs (see "How the build agent
checked it" below for what was and wasn't exercised).

---

## 1. The PWA (`webapp/`)

### What works

- **Generate tab**: type text or a URL, get a QR code rendered live on a
  `<canvas>`, download it as a PNG. The QR encoder (`qrcode-encoder.js`) is
  hand-written vanilla JS — no libraries, no CDN. It implements:
  - Byte-mode data encoding
  - Reed-Solomon error correction (GF(256) arithmetic, generator polynomial
    construction, polynomial division)
  - Module placement (finder patterns, alignment pattern, timing patterns,
    format info with BCH(15,5) encoding, the zigzag data-placement walk)
  - All 8 standard data masks, scored with the official 4-rule penalty
    formula, picking the best one
  - Automatic version selection (smallest QR that fits the input)

- **Scan tab**: uses the browser's native `BarcodeDetector` API over a live
  camera feed (`getUserMedia`) to scan QR codes in real time, entirely
  on-device. If `BarcodeDetector` isn't available (notably **iOS Safari**,
  which doesn't implement it), the app detects this and shows a clear
  explanatory message instead of silently failing or showing a dead camera
  view.

- Installable via "Add to Home Screen" (see below), works offline once
  installed (service worker caches the whole app shell — there's nothing
  else to fetch, since there's no backend).

### Scope narrowed on purpose (documented, not hidden)

The encoder deliberately covers a subset of the full QR spec, chosen so the
implementation could be small and easy to reason about rather than large and
maybe-correct:

- **Byte mode only.** No numeric/alphanumeric/kanji mode optimization. This
  means a QR encoding e.g. `"12345"` will be a little larger than a numeric-
  mode-optimized encoder would produce, but it's simpler and handles any
  Unicode text uniformly via UTF-8 bytes.
- **Error-correction level M only** (the spec's second-lowest tier; roughly
  15% of the code can be damaged/obscured and still decode). L/Q/H aren't
  implemented.
- **Versions 1–6 only** (of the spec's 1–40), which caps payload size at
  **~106 bytes** of text/URL at level M. Versions 7+ need multi-alignment-
  pattern grids and an extra 18-bit version-info block that versions 1–6
  don't — capping here kept the alignment-pattern and format-info logic
  much simpler (and much easier to verify correctly) at the cost of max
  payload size. Trying to encode longer text raises a clear JS error stating
  the byte count and the ~106 byte ceiling, rather than producing a broken
  or truncated code.
- **Non-ASCII text** is encoded as raw UTF-8 bytes with no ECI header. Most
  modern scanners (including this app's own Scan tab, and iOS/Android camera
  apps) will still decode it correctly by assuming UTF-8, but it's a spec
  deviation worth knowing about — a strict decoder could show mojibake for
  non-Latin text.
- **Scan tab has no fallback decoder.** It only works where `BarcodeDetector`
  exists. See "Next iteration ideas" below.

### How to run it

No build step — it's static files.

```bash
cd ~/toolbox/qrkit/webapp
python3 -m http.server 8080
```

Then open `http://localhost:8080/` (or your machine's LAN IP, e.g.
`http://192.168.1.23:8080/`, from your phone on the same network — camera
access via `getUserMedia` requires either `localhost` or HTTPS, so for
scanning from a phone over LAN you'll need a real TLS cert or a tunnel like
`ngrok`/`cloudflared`; Generate works fine over plain HTTP either way since it
doesn't touch the camera).

### Installing as an app ("Add to Home Screen")

- **Android (Chrome)**: open the page, tap the ⋮ menu → "Add to Home
  screen" / "Install app". It installs like a native app icon and opens
  without browser chrome.
- **iOS (Safari)**: open the page, tap the Share icon → "Add to Home
  Screen". Note: the Scan tab won't work on iOS regardless (see above) —
  Generate works fine.
- **Desktop Chrome/Edge**: an install icon appears in the address bar, or
  use the ⋮ menu → "Install QRKit…".

### Files

| File | Purpose |
|---|---|
| `index.html` | Markup + styling (light/dark aware, no external CSS) |
| `qrcode-encoder.js` | The QR encoder itself, exposed as `window.QRKitEncoder.encodeQR(text)` |
| `app.js` | UI wiring: tabs, canvas rendering, camera/scan loop, service worker registration |
| `manifest.json` | PWA manifest (name, icons, standalone display) |
| `sw.js` | Service worker: cache-first app shell for offline use |
| `icons/` | 192px and 512px app icons |

---

## 2. The desktop helper (`desktop/screenshot_decode.py`)

### What it does

Takes a screenshot (whole screen, or a `--region x,y,w,h`) or reads an image
file you point it at, finds any QR code in it using `cv2.QRCodeDetector`
(pure `pip install`, no system `libzbar` package required — this was a
deliberate choice over `pyzbar`), prints the decoded text to stdout, and
copies it to your clipboard if `pyperclip` is installed.

### Install

```bash
cd ~/toolbox/qrkit/desktop
python3 -m venv venv && source venv/bin/activate   # optional but recommended
pip install -r requirements.txt
```

### Usage

```bash
# Screenshot the whole screen and decode
python3 screenshot_decode.py

# Screenshot just a region (x, y, width, height in pixels)
python3 screenshot_decode.py --region 100,100,500,500

# Decode an existing image file instead of taking a screenshot
python3 screenshot_decode.py path/to/image.png

# Skip the clipboard copy
python3 screenshot_decode.py --no-clipboard

# Also save the captured/cropped image somewhere
python3 screenshot_decode.py --save last_capture.png
```

Exit codes: `0` success, `1` bad input (missing file/region), `2` couldn't
capture a screenshot at all, `3` no QR code found in the image.

### Screen capture quirks by platform

- **Windows / macOS**: `PIL.ImageGrab.grab()` works out of the box — no
  extra install needed. This is the primary code path.
- **Linux**: `PIL.ImageGrab`'s native X11 grab turned out to be unreliable
  in testing (failed with an X error on the development machine, a
  ChromeOS/Crostini container). The script therefore **falls back to
  shelling out** to whichever of these is installed, in order: `scrot`,
  `gnome-screenshot`, `maim`, ImageMagick's `import`, `spectacle`, or `grim`
  (Wayland/wlroots). On the dev machine, installing `scrot`
  (`sudo apt install scrot`) fixed screenshot capture entirely — this is a
  cheap, honest workaround, not a guess. If none of those tools are present
  and `PIL.ImageGrab` doesn't work on your distro/session type either, the
  script prints exactly that and exits cleanly rather than hanging or
  crashing; pass an image file path instead as a workaround.
- Pure Wayland sessions without any of the above tools and without XWayland
  are not supported yet — untested gap, flagged rather than silently broken.

### Clipboard behavior

- If `pyperclip` is installed **and** a working clipboard mechanism is
  available (`xclip`/`xsel` on X11, `wl-clipboard` on Wayland, native on
  Windows/macOS), the decoded text is copied automatically.
- If `pyperclip` isn't installed, or is installed but no clipboard mechanism
  is found (e.g. bare Linux without `xclip`), the script prints a clear
  message to stderr and continues — it never crashes over this.

---

## How the build agent checked it (unconfirmed)

The following are checks the build agent reports running in its own sandbox
during development. They have **not** been independently reproduced or
confirmed by a human — treat them as a description of intent, not a guarantee:

1. **Reed-Solomon codeword generation** was cross-checked byte-for-byte
   against the well-known `qrcode` Python library for identical input
   (forcing it into byte mode) — exact match.
2. **An independent bit-level self-decoder** was written in Python (reverse
   the zigzag placement, un-apply the chosen mask, de-interleave codeword
   blocks, verify each block's Reed-Solomon parity, parse the byte-mode
   header) and used to round-trip 13 test cases: a plain URL, a URL with a
   query string, exact-boundary-length strings forcing each of versions 1–6,
   a multi-block version-6 string near the 106-byte cap, an empty string, a
   single character, and non-ASCII (Japanese) text. All 13 recovered the
   exact original text.
3. **The actual JavaScript file** (not a re-implementation — the literal
   `qrcode-encoder.js` that ships in `webapp/`) was executed in a real JS
   engine (QuickJS via Python bindings, since this dev machine has no
   Node.js), run through the same 13 test cases, rendered to PNG, and
   decoded with **OpenCV's `cv2.QRCodeDetector`** in Python. All 13 passed.
4. `desktop/screenshot_decode.py` was run against those same generated PNGs
   (file-decode mode), against a real full-screen screenshot on the dev
   machine (via the `scrot` fallback), and with clipboard copy verified
   both with and without `pyperclip`/`xclip` installed.

One honest caveat found along the way: `cv2.QRCodeDetector` (OpenCV's
built-in scanner) turned out to be more sensitive to exact image scale/quiet
zone than expected — the identical, verified-correct QR code decoded fine at
some render scales and failed to even *detect* at others. This is a known
limitation of OpenCV's detector (it's less robust than dedicated libraries
like ZXing or ZBar), not an encoder bug — confirmed by the independent
bit-level decoder succeeding on the exact same matrix every time regardless
of render scale. `screenshot_decode.py` and the PWA both use reasonable
default render sizes, but if you ever see a real QR code that a phone camera
reads fine but this desktop tool doesn't, try a closer/larger screenshot
region first.

---

## What's NOT implemented (be honest about gaps)

- QR **versions 7–40** (payloads beyond ~106 bytes) — see "Scope narrowed on
  purpose" above.
- **Alphanumeric/numeric/kanji mode** optimization (byte mode only).
- **Error-correction levels L/Q/H** (M only).
- **Scan tab has no non-`BarcodeDetector` fallback** — doesn't work on iOS
  Safari or older browsers.
- **No WiFi-credential or vCard QR formats** — Generate is plain text/URL
  only.
- **No batch generation.**
- Non-ASCII text uses raw UTF-8 without an ECI header (see above).

## Next iteration ideas

1. **Hand-rolled JS scan decoder** (jsQR-style: image → grayscale →
   binarize → locate finder patterns → sample modules → Reed-Solomon
   decode) as a fallback when `BarcodeDetector` is unavailable, so Scan
   works on iOS Safari too. This is the single highest-value gap.
2. **WiFi-credential QR format** (`WIFI:T:WPA;S:<ssid>;P:<password>;;`) — a
   small addition to the Generate tab: a toggle that switches the text
   input into SSID/password/security-type fields and builds the special
   string, letting people share WiFi access by QR without exposing the
   plaintext password as obviously.
3. **Contact-card (vCard) QR format** — another Generate-tab mode: a small
   form (name, phone, email) that builds a `BEGIN:VCARD...END:VCARD` payload.
4. **Batch QR generation** — paste/upload a list of strings (e.g. one URL
   per line, or a CSV column), get a ZIP or a printable sheet of QR codes
   back. Useful for e.g. inventory labels.
5. **Extend the encoder to versions 7–40 and alphanumeric mode**, once the
   v1–6/byte-mode core has been round-robin-reviewed — bringing in
   alignment-pattern-grid placement and version-info BCH encoding, plus
   character-set detection for alphanumeric-mode payloads (shorter codes for
   uppercase+digits+a few symbols).
