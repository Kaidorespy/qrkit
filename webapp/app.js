/* app.js — UI wiring for QRKit PWA (Generate + Scan tabs). No dependencies. */
(function () {
  "use strict";

  // ---------------------------------------------------------------------
  // Tab switching
  // ---------------------------------------------------------------------
  const tabButtons = document.querySelectorAll(".tab-btn");
  const panels = {
    generate: document.getElementById("panel-generate"),
    scan: document.getElementById("panel-scan"),
  };

  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      tabButtons.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      Object.keys(panels).forEach((key) => {
        panels[key].classList.toggle("hidden", key !== btn.dataset.tab);
      });
      if (btn.dataset.tab !== "scan") stopScanning();
    });
  });

  // ---------------------------------------------------------------------
  // Generate tab
  // ---------------------------------------------------------------------
  const textInput = document.getElementById("qr-text");
  const canvas = document.getElementById("qr-canvas");
  const ctx = canvas.getContext("2d");
  const errorBox = document.getElementById("gen-error");
  const infoBox = document.getElementById("gen-info");
  const downloadBtn = document.getElementById("download-btn");

  const MODULE_PX = 8; // pixels per QR module at render time
  const QUIET_ZONE = 4; // modules, per spec minimum

  let lastDataUrl = null;

  function renderQR(text) {
    errorBox.textContent = "";
    infoBox.textContent = "";
    downloadBtn.disabled = true;
    lastDataUrl = null;

    if (!text) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 280;
      canvas.height = 280;
      ctx.fillStyle = "#f4f4f4";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }

    let result;
    try {
      result = window.QRKitEncoder.encodeQR(text);
    } catch (err) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      errorBox.textContent = err.message;
      return;
    }

    const { size, modules, version, mask } = result;
    const dim = (size + 2 * QUIET_ZONE) * MODULE_PX;
    canvas.width = dim;
    canvas.height = dim;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = "#000000";
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (modules[r][c]) {
          ctx.fillRect((c + QUIET_ZONE) * MODULE_PX, (r + QUIET_ZONE) * MODULE_PX, MODULE_PX, MODULE_PX);
        }
      }
    }

    const byteLen = new TextEncoder().encode(text).length;
    infoBox.textContent = `Version ${version} (${size}x${size} modules), mask ${mask}, ${byteLen} bytes, error-correction level M.`;
    lastDataUrl = canvas.toDataURL("image/png");
    downloadBtn.disabled = false;
  }

  let debounceTimer = null;
  textInput.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => renderQR(textInput.value.trim()), 150);
  });

  downloadBtn.addEventListener("click", () => {
    if (!lastDataUrl) return;
    const a = document.createElement("a");
    a.href = lastDataUrl;
    a.download = "qrcode.png";
    a.click();
  });

  // Render placeholder on load.
  renderQR("");

  // ---------------------------------------------------------------------
  // Scan tab
  // ---------------------------------------------------------------------
  const scanUnsupported = document.getElementById("scan-unsupported");
  const scanControls = document.getElementById("scan-controls");
  const scanStartBtn = document.getElementById("scan-start-btn");
  const scanStopBtn = document.getElementById("scan-stop-btn");
  const video = document.getElementById("scan-video");
  const scanResult = document.getElementById("scan-result");
  const scanResultText = document.getElementById("scan-result-text");
  const scanCopyBtn = document.getElementById("scan-copy-btn");
  const scanError = document.getElementById("scan-error");

  let mediaStream = null;
  let detectRAF = null;
  let barcodeDetector = null;

  function barcodeDetectorSupported() {
    return typeof window.BarcodeDetector !== "undefined";
  }

  async function initScanUI() {
    if (!barcodeDetectorSupported()) {
      scanUnsupported.classList.remove("hidden");
      scanControls.classList.add("hidden");
      return;
    }
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (!formats.includes("qr_code")) {
        scanUnsupported.textContent =
          "Your browser's BarcodeDetector does not report QR code support. Try Chrome on Android or desktop Chrome.";
        scanUnsupported.classList.remove("hidden");
        scanControls.classList.add("hidden");
        return;
      }
    } catch (e) {
      // getSupportedFormats itself can throw on some partial implementations;
      // fall through and just try to construct the detector directly.
    }
    try {
      barcodeDetector = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch (e) {
      scanUnsupported.textContent =
        "Your browser exposes BarcodeDetector, but QR scanning could not be started here. Try Chrome on Android or desktop Chrome.";
      scanUnsupported.classList.remove("hidden");
      scanControls.classList.add("hidden");
      return;
    }
    scanControls.classList.remove("hidden");
  }

  async function startScanning() {
    scanError.textContent = "";
    scanResult.classList.add("hidden");
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
      });
    } catch (err) {
      scanError.textContent =
        "Could not access the camera (" + err.message + "). Check camera permissions for this site.";
      return;
    }
    video.srcObject = mediaStream;
    try {
      await video.play();
    } catch (err) {
      stopScanning();
      scanError.textContent =
        "Could not start the camera preview (" + err.message + "). Check autoplay and camera permissions for this site.";
      return;
    }
    scanStartBtn.classList.add("hidden");
    scanStopBtn.classList.remove("hidden");
    detectLoop();
  }

  function stopScanning() {
    if (detectRAF) {
      cancelAnimationFrame(detectRAF);
      detectRAF = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    video.srcObject = null;
    scanStartBtn.classList.remove("hidden");
    scanStopBtn.classList.add("hidden");
  }

  let lastDetectAttempt = 0;
  const DETECT_INTERVAL_MS = 300; // throttle detection to save CPU/battery

  async function detectLoop(timestamp) {
    if (!mediaStream) return;
    if (!lastDetectAttempt || (timestamp || 0) - lastDetectAttempt > DETECT_INTERVAL_MS) {
      lastDetectAttempt = timestamp || 0;
      try {
        if (video.readyState >= video.HAVE_CURRENT_DATA) {
          const codes = await barcodeDetector.detect(video);
          if (codes.length > 0) {
            showScanResult(codes[0].rawValue);
          }
        }
      } catch (err) {
        // Transient detection errors are common (frame not ready etc.) - ignore
        // unless the stream has gone away.
      }
    }
    detectRAF = requestAnimationFrame(detectLoop);
  }

  function showScanResult(text) {
    scanResultText.textContent = text;
    scanResult.classList.remove("hidden");
  }

  scanCopyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(scanResultText.textContent);
      scanCopyBtn.textContent = "Copied!";
      setTimeout(() => (scanCopyBtn.textContent = "Copy"), 1200);
    } catch (e) {
      scanError.textContent = "Clipboard copy failed: " + e.message;
    }
  });

  scanStartBtn.addEventListener("click", startScanning);
  scanStopBtn.addEventListener("click", stopScanning);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopScanning();
  });
  window.addEventListener("pagehide", stopScanning);

  initScanUI();

  // ---------------------------------------------------------------------
  // Service worker registration (installability + offline use)
  // ---------------------------------------------------------------------
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js").catch(() => {
        /* offline installs still work without SW; ignore registration errors */
      });
    });
  }
})();
