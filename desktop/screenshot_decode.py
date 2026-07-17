#!/usr/bin/env python3
"""
screenshot_decode.py — "see a QR code on screen, decode it instantly."

Takes a screenshot (whole screen, or a given region) OR reads an image file,
decodes any QR code found with OpenCV (cv2.QRCodeDetector — pure pip install,
no system libzbar needed), prints the decoded text, and copies it to the
clipboard if pyperclip is installed (optional; degrades gracefully).

Usage:
    python3 screenshot_decode.py                     # screenshot whole screen, decode
    python3 screenshot_decode.py --region 100,100,400,400
    python3 screenshot_decode.py path/to/image.png    # decode an existing image
    python3 screenshot_decode.py --no-clipboard ...   # skip clipboard copy
    python3 screenshot_decode.py --save shot.png ...  # also save the screenshot taken

Screen capture backend notes (see README.md for the full explanation):
    - Windows / macOS: PIL.ImageGrab.grab() works out of the box.
    - Linux: PIL.ImageGrab's native X11 grab is unreliable across window
      managers/compositors in testing, so this script falls back to
      shelling out to a screenshot utility (scrot, gnome-screenshot, maim,
      ImageMagick's `import`, or spectacle) if one is installed. On Wayland
      without XWayland, none of these may work — see README.md for options.
"""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile

try:
    import cv2
except ImportError:
    print(
        "ERROR: opencv-python (or opencv-python-headless) is not installed.\n"
        "Install it with:  pip install -r requirements.txt",
        file=sys.stderr,
    )
    sys.exit(1)

try:
    import numpy as np
except ImportError:
    print("ERROR: numpy is required (it should come with opencv-python).", file=sys.stderr)
    sys.exit(1)

try:
    import pyperclip

    HAVE_PYPERCLIP = True
except ImportError:
    HAVE_PYPERCLIP = False

try:
    from PIL import Image

    HAVE_PIL = True
except ImportError:
    HAVE_PIL = False


# Linux screenshot fallback tools, in order of preference, and the argv used
# to invoke each one to capture the *whole screen* to a given output path.
LINUX_SCREENSHOT_TOOLS = [
    ("scrot", lambda out: ["scrot", "-o", out]),
    ("gnome-screenshot", lambda out: ["gnome-screenshot", "-f", out]),
    ("maim", lambda out: ["maim", out]),
    ("import", lambda out: ["import", "-window", "root", out]),
    ("spectacle", lambda out: ["spectacle", "-b", "-n", "-o", out]),
    ("grim", lambda out: ["grim", out]),  # wayland (wlroots compositors)
]


def take_screenshot_pil():
    """Try PIL.ImageGrab first (reliable on Windows/macOS)."""
    if not HAVE_PIL:
        return None
    try:
        from PIL import ImageGrab

        img = ImageGrab.grab()
        return img
    except Exception:
        return None


def take_screenshot_linux_tool():
    """Fall back to shelling out to a screenshot utility on Linux."""
    for name, build_cmd in LINUX_SCREENSHOT_TOOLS:
        if shutil.which(name) is None:
            continue
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
            tmp_path = tmp.name
        keep_tmp = False
        try:
            cmd = build_cmd(tmp_path)
            result = subprocess.run(cmd, capture_output=True, timeout=10)
            if result.returncode == 0 and os.path.exists(tmp_path) and os.path.getsize(tmp_path) > 0:
                if HAVE_PIL:
                    img = Image.open(tmp_path)
                    img.load()
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
                    return img
                else:
                    # No PIL: read directly via cv2 and return an ndarray marker.
                    keep_tmp = True
                    return ("cv2path", tmp_path)
        except Exception:
            pass
        finally:
            if not keep_tmp:
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
    return None


def take_screenshot():
    """
    Take a full-screen screenshot using the best available method.
    Returns a PIL.Image, a ("cv2path", path) tuple, or None on failure.
    """
    img = take_screenshot_pil()
    if img is not None:
        return img
    if sys.platform.startswith("linux"):
        img = take_screenshot_linux_tool()
        if img is not None:
            return img
    return None


def pil_to_cv2(img):
    arr = np.array(img.convert("RGB"))
    return cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)


def crop_region(cv_img, region):
    x, y, w, h = region
    return cv_img[y : y + h, x : x + w]


def decode_qr(cv_img):
    """Return a list of decoded strings found in the image (possibly empty)."""
    detector = cv2.QRCodeDetector()
    results = []

    # Try multi-detect first (OpenCV >= 4.x); falls back to single-detect.
    try:
        ok, decoded_info, points, _ = detector.detectAndDecodeMulti(cv_img)
        if ok:
            results = [s for s in decoded_info if s]
    except Exception:
        pass

    if not results:
        data, points, _ = detector.detectAndDecode(cv_img)
        if data:
            results = [data]

    return results


def parse_region(s):
    try:
        parts = [int(p.strip()) for p in s.split(",")]
        if len(parts) != 4:
            raise ValueError
        return tuple(parts)
    except ValueError:
        raise argparse.ArgumentTypeError("region must be x,y,width,height (e.g. 100,100,400,300)")


def main():
    parser = argparse.ArgumentParser(description="Decode a QR code from a screenshot or image file.")
    parser.add_argument("image", nargs="?", help="Path to an image file. If omitted, a screenshot is taken.")
    parser.add_argument("--region", type=parse_region, help="Screenshot region as x,y,width,height")
    parser.add_argument("--save", metavar="PATH", help="Also save the screenshot/cropped image to PATH")
    parser.add_argument("--no-clipboard", action="store_true", help="Don't copy the result to the clipboard")
    args = parser.parse_args()

    cv_img = None

    if args.image:
        if not os.path.exists(args.image):
            print(f"ERROR: file not found: {args.image}", file=sys.stderr)
            sys.exit(1)
        cv_img = cv2.imread(args.image)
        if cv_img is None:
            print(f"ERROR: could not read image (unsupported format?): {args.image}", file=sys.stderr)
            sys.exit(1)
    else:
        shot = take_screenshot()
        if shot is None:
            print(
                "ERROR: could not capture a screenshot on this system.\n"
                "  - Windows/macOS: this should just work via Pillow's ImageGrab; "
                "check that Pillow is installed correctly.\n"
                "  - Linux: install one of: scrot, gnome-screenshot, maim, imagemagick "
                "(for `import`), spectacle, or grim (Wayland/wlroots), then retry.\n"
                "    e.g. `sudo apt install scrot`\n"
                "  You can always work around this by taking a screenshot yourself and "
                "passing the file path as an argument instead.",
                file=sys.stderr,
            )
            sys.exit(2)
        if isinstance(shot, tuple) and shot[0] == "cv2path":
            cv_img = cv2.imread(shot[1])
            try:
                os.remove(shot[1])
            except OSError:
                pass
        else:
            cv_img = pil_to_cv2(shot)

    if args.region:
        try:
            cv_img = crop_region(cv_img, args.region)
        except Exception as e:
            print(f"ERROR: invalid region for this image: {e}", file=sys.stderr)
            sys.exit(1)

    if args.save:
        cv2.imwrite(args.save, cv_img)
        print(f"(saved capture to {args.save})", file=sys.stderr)

    results = decode_qr(cv_img)

    if not results:
        print("No QR code found.", file=sys.stderr)
        sys.exit(3)

    for text in results:
        print(text)

    if not args.no_clipboard:
        if HAVE_PYPERCLIP:
            try:
                pyperclip.copy(results[0])
                print(f"(copied to clipboard)", file=sys.stderr)
            except Exception as e:
                print(f"(clipboard copy failed: {e})", file=sys.stderr)
        else:
            print(
                "(pyperclip not installed — skipping clipboard copy; "
                "pip install pyperclip to enable this)",
                file=sys.stderr,
            )


if __name__ == "__main__":
    main()
