// Ward: looks for a two-step setup QR code (otpauth://totp/…) among the page's images, canvases and SVGs and decodes
// it here with the vendored jsQR. background.js injects this file (after vendor/jsQR.js) into the top frame only after
// a real focus in a one-time code field on a site Ward holds a login for, so no other page pays for it. It reads only
// what the page already drew: a cross-origin image taints the canvas and is skipped, nothing is fetched, and the
// result goes back to background.js alone, which offers it through the save bar.
globalThis.wardQrSpot ||= async () => {
  const pixels = async (el) => {
    let src = el, w = el.width, h = el.height;
    if (el instanceof HTMLImageElement) {
      if (!el.complete) return null; // still loading (or lazy and off screen): the next look gets it
      w = el.naturalWidth, h = el.naturalHeight;
    } else if (el instanceof SVGSVGElement) { // drawn from a copy at its shown size; the page's CSS doesn't come along
      const r = el.getBoundingClientRect(), copy = el.cloneNode(true);
      w = Math.round(r.width), h = Math.round(r.height);
      copy.setAttribute('width', w);
      copy.setAttribute('height', h);
      copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      src = new Image();
      src.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
      await src.decode();
    }
    if (!(w > 20 && h > 20)) return null;
    const k = Math.min(1, 1000 / Math.max(w, h)) * (Math.max(w, h) < 200 ? 2 : 1), pad = 16; // white quiet zone around it
    const W = Math.round(w * k), H = Math.round(h * k);
    const g = new OffscreenCanvas(W + 2 * pad, H + 2 * pad).getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; // transparent QR codes read as black on black otherwise
    g.fillRect(0, 0, g.canvas.width, g.canvas.height);
    g.imageSmoothingEnabled = false;
    g.drawImage(src, pad, pad, W, H);
    return g.getImageData(0, 0, g.canvas.width, g.canvas.height); // throws on a cross-origin image: skipped
  };
  // shown, roughly square and QR-sized; the 12 largest
  const found = [...document.querySelectorAll('img, canvas, svg')].map((el) => [el, el.getBoundingClientRect()])
    .filter(([el, r]) => r.width >= 48 && r.width <= 1200 && Math.abs(r.width - r.height) <= r.width * 0.2
      && el.checkVisibility?.({ visibilityProperty: true }) !== false)
    .sort((a, b) => b[1].width - a[1].width).slice(0, 12);
  for (const [el] of found) {
    try {
      const d = await pixels(el), text = d && globalThis.jsQR(d.data, d.width, d.height)?.data;
      if (/^otpauth:\/\/totp\//i.test(text || '')) return text;
    } catch {}
  }
  return null;
};
