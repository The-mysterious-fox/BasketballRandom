/* Online 2-player with rooms for Basket Random.
 *
 * How it works: the HOST runs the real game and streams its screen + sound
 * to the GUEST over WebRTC (PeerJS). The guest's jump button is sent back to
 * the host and pressed there as the right-hand team's key (Arrow Up).
 * Pressing "2P" on the menu opens the room lobby.
 */
(() => {
  "use strict";

  // ---------- keep the game at 60 FPS ----------
  // The game's physics moves a fixed 1/60 s every frame, so on 90/120/144 Hz screens
  // the whole game ran too fast. Only let animation frames through at 60 per second.
  (() => {
    const realRaf = window.requestAnimationFrame.bind(window);
    const realCancel = window.cancelAnimationFrame.bind(window);
    const STEP = 1000 / 60;
    const waiting = new Map();
    let nextId = 0, rafId = 0, nextTime = 0;
    function frame(t) {
      rafId = 0;
      if (!waiting.size) return;
      if (t < nextTime - 2) { rafId = realRaf(frame); return; } // too soon: skip this screen refresh
      nextTime = Math.max(nextTime + STEP, t - STEP); // keeps an even 60/s on 120/144 Hz
      const cbs = [...waiting.values()]; waiting.clear();
      for (const cb of cbs) { try { cb(t); } catch (e) { setTimeout(() => { throw e; }); } }
    }
    window.requestAnimationFrame = cb => {
      const id = ++nextId; waiting.set(id, cb);
      if (!rafId) rafId = realRaf(frame);
      return id;
    };
    window.cancelAnimationFrame = id => {
      waiting.delete(id);
      if (!waiting.size && rafId) { realCancel(rafId); rafId = 0; }
    };
  })();

  const PEERJS_SRC = "https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js";
  const ID_PREFIX = "basketrandom-room-";
  const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I / O
  const CODE_LEN = 4;
  // Right-hand team (guest) is driven by Arrow Up; left team (host) by W / left-side taps.
  const GUEST_KEY = { code: "ArrowUp", key: "ArrowUp", keyCode: 38, which: 38 };

  // ---------- state ----------
  let mode = null;          // null | "host" | "guest"
  let peer = null;          // PeerJS Peer
  let conn = null;          // DataConnection to the other player
  let call = null;          // MediaConnection
  let roomCode = "";
  let twoPPoint = null;     // where the 2P button was pressed (client coords)
  let bypass = false;       // true while we replay a press into the game
  let guestKeyDown = false; // host: is the guest's key currently held
  const swallowed = new Set(); // pointerIds we are hiding from the game
  let audioTap = null;

  // ---------- Construct runtime helpers ----------
  const runtime = () => { try { return self.c3_runtimeInterface._localRuntime || null; } catch (e) { return null; } };
  const gameCanvas = () => document.querySelector("canvas");
  function globalVar(name) {
    const rt = runtime(); if (!rt) return undefined;
    try { for (const v of rt.GetEventSheetManager().GetAllGlobalVariables()) if (v.GetName() === name) return v.GetValue(); } catch (e) {}
    return undefined;
  }
  function layoutName() {
    const rt = runtime(); if (!rt) return "";
    try { const l = rt.GetMainRunningLayout(); return l ? l.GetName() : ""; } catch (e) { return ""; }
  }
  const onMenu = () => layoutName() === "game" && globalVar("menu") === 0;
  const inMatch = () => layoutName() === "game" && globalVar("menu") === 1 && globalVar("pause") === 0;

  function hitsTwoPlayerButton(cx, cy) {
    if (!onMenu()) return false;
    const rt = runtime(), cv = gameCanvas(); if (!rt || !cv) return false;
    try {
      const inst = rt.GetObjectClassByName("startButton2").GetInstances()[0];
      if (!inst) return false;
      const wi = inst.GetWorldInfo();
      if (!wi.IsVisible() || wi.GetWidth() < 10) return false;
      const r = cv.getBoundingClientRect();
      const p = wi.GetLayer().CanvasCssToLayer(cx - r.left, cy - r.top);
      const w = wi.GetWidth() * 0.6, h = wi.GetHeight() * 0.6; // generous hit box
      return Math.abs(p[0] - wi.GetX()) <= w && Math.abs(p[1] - wi.GetY()) <= h;
    } catch (e) { return false; }
  }

  // Replay a tap into the game (used to actually start 2P mode).
  function tapGame(pt) {
    const cv = gameCanvas(); if (!cv || !pt) return;
    const base = { bubbles: true, cancelable: true, pointerId: 4242, pointerType: "touch", isPrimary: true, clientX: pt.x, clientY: pt.y };
    bypass = true;
    cv.dispatchEvent(new PointerEvent("pointerdown", { ...base, button: 0, buttons: 1 }));
    bypass = false;
    setTimeout(() => {
      bypass = true;
      cv.dispatchEvent(new PointerEvent("pointerup", { ...base, button: 0, buttons: 0 }));
      bypass = false;
    }, 60);
  }

  function setGuestKey(down) {
    if (down === guestKeyDown) return;
    guestKeyDown = down;
    window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { ...GUEST_KEY, bubbles: true }));
  }

  function setGameSuspended(s) {
    const rt = runtime();
    try { rt && rt.SetSuspended(s); } catch (e) {}
    const ctx = audioContext();
    try { if (ctx) s ? ctx.suspend() : ctx.resume(); } catch (e) {}
  }
  function audioHandler() {
    try { return self.c3_runtimeInterface._domHandlers.find(h => typeof h.GetDestinationNode === "function" && typeof h.GetAudioContext === "function") || null; } catch (e) { return null; }
  }
  function audioContext() { const h = audioHandler(); try { return h ? h.GetAudioContext() : null; } catch (e) { return null; } }

  // ---------- input interception ----------
  const inUI = el => !!(el && el.closest && el.closest("#mp-root"));
  function swallow(e) { e.stopImmediatePropagation(); if (e.cancelable) e.preventDefault(); }

  window.addEventListener("pointerdown", e => {
    if (bypass || inUI(e.target)) return;
    if (mode === "guest") { swallow(e); return; }
    if (mode === "host" && conn && conn.open) {
      // The guest owns the right team: ignore host taps on the right half during play
      // (top strip left alone so the pause button still works).
      if (inMatch() && e.clientX > innerWidth / 2 && e.clientY > innerHeight * 0.2) { swallowed.add(e.pointerId); swallow(e); }
      return; // 2P presses pass straight through while a friend is connected
    }
    if (hitsTwoPlayerButton(e.clientX, e.clientY)) {
      swallowed.add(e.pointerId); swallow(e);
      twoPPoint = { x: e.clientX, y: e.clientY };
      if (mode === "host") showWaiting(); else showLobby();
    }
  }, true);
  for (const type of ["pointermove", "pointerrawupdate", "pointerup", "pointercancel"]) {
    window.addEventListener(type, e => {
      if (bypass || inUI(e.target)) return;
      if (mode === "guest" || swallowed.has(e.pointerId)) {
        if (type === "pointerup" || type === "pointercancel") swallowed.delete(e.pointerId);
        swallow(e);
      }
    }, true);
  }
  for (const type of ["keydown", "keyup"]) {
    window.addEventListener(type, e => {
      if (inUI(e.target)) return;
      if (mode === "guest") {
        swallow(e);
        if (!e.repeat && ["ArrowUp", "KeyW", "Space", "Enter", "ArrowLeft", "ArrowRight"].includes(e.code)) sendInput(type === "keydown");
        if (type === "keydown" && !e.repeat && (e.code === "Escape" || e.code === "KeyP") && hostState.pz && conn && conn.open) conn.send({ t: "tap", x: hostState.pz[0], y: hostState.pz[1] });
        return;
      }
      // Host: the real Arrow Up key belongs to the guest now.
      if (mode === "host" && conn && conn.open && e.isTrusted && e.code === "ArrowUp") swallow(e);
    }, true);
  }

  // ---------- PeerJS loading ----------
  let peerLoad = null;
  function loadPeer() {
    if (window.Peer) return Promise.resolve();
    if (!peerLoad) peerLoad = new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = PEERJS_SRC; s.onload = res;
      s.onerror = () => { peerLoad = null; rej(new Error("Couldn't load the online library. Check your connection.")); };
      document.head.appendChild(s);
    });
    return peerLoad;
  }
  const randomCode = () => Array.from({ length: CODE_LEN }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
  const cleanCode = s => (s || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, CODE_LEN);

  function closeNet() {
    try { call && call.close(); } catch (e) {}
    try { conn && conn.close(); } catch (e) {}
    try { peer && peer.destroy(); } catch (e) {}
    call = conn = peer = null;
  }

  // ---------- HOST ----------
  async function createRoom() {
    showPanel(`<h2>CREATING ROOM…</h2>`);
    try { await loadPeer(); } catch (e) { return showError(e.message); }
    mode = "host";
    openHostPeer(0);
  }
  function openHostPeer(attempt) {
    roomCode = randomCode();
    peer = new Peer(ID_PREFIX + roomCode);
    peer.on("open", () => showWaiting());
    peer.on("connection", onGuestConnection);
    peer.on("disconnected", () => { try { peer && !peer.destroyed && peer.reconnect(); } catch (e) {} });
    peer.on("error", err => {
      if (err.type === "unavailable-id" && attempt < 5) { try { peer.destroy(); } catch (e) {} return openHostPeer(attempt + 1); }
      if (err.type === "peer-unavailable") return; // ignore
      if (!(conn && conn.open)) { leaveOnline(); showError("Online error: " + (err.type || err.message)); }
    });
  }
  function onGuestConnection(c) {
    if (conn && conn.open) { // room full
      c.on("open", () => { c.send({ t: "full" }); setTimeout(() => c.close(), 400); });
      return;
    }
    conn = c;
    c.on("open", () => {
      c.send({ t: "hello" });
      startStream(c.peer);
      lastState = "";
      hidePanel();
      showBadge();
      toast("Friend joined!");
      if (onMenu()) tapGame(twoPPoint); // start the 2P match
      else toast("Friend joined! Go to the menu and press 2P.");
    });
    c.on("data", d => {
      if (!d || typeof d !== "object") return;
      if (d.t === "tap") { const cv = gameCanvas(); if (cv) { const r = cv.getBoundingClientRect(); tapGame({ x: r.left + d.x * r.width, y: r.top + d.y * r.height }); } }
      else if (d.t === "d") setGuestKey(true);
      else if (d.t === "u") setGuestKey(false);
    });
    const gone = () => {
      if (conn !== c) return;
      conn = null; setGuestKey(false);
      try { call && call.close(); } catch (e) {}
      call = null;
      if (mode === "host") { toast("Friend left the room"); showBadge(); }
    };
    c.on("close", gone);
    c.on("error", gone);
  }
  function buildStream() {
    const cv = gameCanvas();
    const stream = cv.captureStream(60);
    stream.getVideoTracks().forEach(t => { try { t.contentHint = "motion"; } catch (e) {} });
    // tap the game's sound
    try {
      const h = audioHandler(), ctx = audioContext();
      if (h && ctx) {
        if (!audioTap || audioTap.context !== ctx) {
          audioTap = ctx.createMediaStreamDestination();
          h.GetDestinationNode().connect(audioTap);
        }
        audioTap.stream.getAudioTracks().forEach(t => stream.addTrack(t));
      }
    } catch (e) { console.warn("[mp] audio capture failed", e); }
    return stream;
  }
  function startStream(guestId) {
    try { call && call.close(); } catch (e) {}
    call = peer.call(guestId, buildStream());
    // let it use more bandwidth for a sharp picture
    setTimeout(() => {
      try {
        for (const s of call.peerConnection.getSenders()) {
          if (!s.track || s.track.kind !== "video") continue;
          const p = s.getParameters();
          if (!p.encodings || !p.encodings.length) p.encodings = [{}];
          p.encodings[0].maxBitrate = 3000000;
          p.degradationPreference = "maintain-framerate";
          s.setParameters(p).catch(() => {});
        }
      } catch (e) {}
    }, 1000);
  }

  // Host: tell the guest whether a match is being played (taps = jump) or the game is
  // paused / on a menu (taps = press buttons), and show our room bar only then.
  let lastState = "";
  function pauseButtonPos() {
    const rt = runtime(), cv = gameCanvas(); if (!rt || !cv) return null;
    try {
      const wi = rt.GetObjectClassByName("pause").GetInstances()[0].GetWorldInfo();
      const r = cv.getBoundingClientRect();
      const p = wi.GetLayer().LayerToCanvasCss(wi.GetX(), wi.GetY());
      const q = wi.GetLayer().LayerToCanvasCss(wi.GetX() + wi.GetWidth(), wi.GetY());
      return [p[0] / r.width, p[1] / r.height, Math.abs(q[0] - p[0]) / r.width];
    } catch (e) { return null; }
  }
  setInterval(() => {
    const playing = inMatch();
    const badge = document.getElementById("mp-badge");
    if (badge) badge.hidden = mode === "host" && playing && !!(conn && conn.open);
    if (mode !== "host" || !conn || !conn.open) return;
    const st = JSON.stringify({ t: "st", play: playing ? 1 : 0, pz: pauseButtonPos() });
    if (st !== lastState) { lastState = st; try { conn.send(JSON.parse(st)); } catch (e) {} }
  }, 200);

  // ---------- GUEST ----------
  async function joinRoom(code) {
    code = cleanCode(code);
    if (code.length !== CODE_LEN) return showError(`Room codes are ${CODE_LEN} letters.`, true);
    showPanel(`<h2>JOINING ${code}…</h2><p class="mp-dim">Connecting to your friend</p>${cancelBtn()}`);
    try { await loadPeer(); } catch (e) { return showError(e.message); }
    mode = "guest"; roomCode = code;
    setGameSuspended(true);
    peer = new Peer();
    let gotHello = false;
    const failTimer = setTimeout(() => { if (!gotHello && mode === "guest") { leaveOnline(); showError("Couldn't reach that room. Check the code and try again.", true); } }, 15000);
    peer.on("open", () => {
      conn = peer.connect(ID_PREFIX + code, { reliable: true });
      conn.on("data", d => {
        if (!d || typeof d !== "object") return;
        if (d.t === "full") { clearTimeout(failTimer); leaveOnline(); showError("That room is full.", true); }
        if (d.t === "st") { hostState = d; const bar = document.getElementById("mp-guest-bar"); if (bar) bar.hidden = !!d.play; }
        if (d.t === "hello") { gotHello = true; clearTimeout(failTimer); showPanel(`<h2>CONNECTED!</h2><p class="mp-dim">Waiting for the game video…</p>${cancelBtn()}`); }
      });
      conn.on("close", () => { if (mode === "guest") { leaveOnline(); showError("Disconnected from the room."); } });
    });
    peer.on("call", c => {
      try { call && call.close(); } catch (e) {}
      call = c;
      c.answer();
      c.on("stream", s => { clearTimeout(failTimer); showGuestView(s, c); });
    });
    peer.on("error", err => {
      clearTimeout(failTimer);
      if (mode !== "guest") return;
      leaveOnline();
      showError(err.type === "peer-unavailable" ? `Room ${code} doesn't exist (or it closed).` : "Online error: " + (err.type || err.message), true);
    });
  }
  let guestPointers = 0;
  let hostState = { play: 1, pz: null };
  function sendInput(down) {
    if (mode !== "guest" || !conn || !conn.open) return;
    try { conn.send({ t: down ? "d" : "u" }); } catch (e) {}
  }
  function showGuestView(stream, c) {
    hidePanel();
    const cv = gameCanvas(); if (cv) cv.style.visibility = "hidden";
    let view = document.getElementById("mp-view");
    if (!view) {
      view = el(`<div id="mp-view"><video id="mp-video" playsinline autoplay></video>
        <div id="mp-touch"></div>
        <div id="mp-guest-bar" hidden><span>ROOM ${roomCode} - <b class="mp-blue-t">RIGHT TEAM</b> - TAP TO JUMP</span><button class="mp-mini" data-act="leave">LEAVE</button></div>
        <div id="mp-tapplay" hidden><span>TAP TO START</span></div></div>`);
      root().appendChild(view);
      pixelize(view);
      const touch = view.querySelector("#mp-touch");
      const down = e => {
        e.preventDefault(); tryPlay();
        const p = videoPoint(e);
        // On a menu / pause screen, or tapping the pause button: press it on the host's game.
        const pz = hostState.pz;
        const onPause = p && pz && Math.hypot((p.x - pz[0]) * 1.6, p.y - pz[1]) < Math.max(0.07, pz[2]);
        if (p && (!hostState.play || onPause)) { if (conn && conn.open) conn.send({ t: "tap", x: p.x, y: p.y }); return; }
        guestPointers++; if (guestPointers === 1) sendInput(true);
      };
      const up = e => { e.preventDefault(); if (!guestPointers) return; guestPointers = Math.max(0, guestPointers - 1); if (guestPointers === 0) sendInput(false); };
      touch.addEventListener("pointerdown", down);
      touch.addEventListener("pointerup", up);
      touch.addEventListener("pointercancel", up);
      view.querySelector("#mp-tapplay").addEventListener("pointerdown", e => { e.preventDefault(); tryPlay(); });
    }
    const v = view.querySelector("#mp-video");
    v.srcObject = stream;
    tryPlay();
  }
  // Where on the host's screen (0..1) a tap on the guest's video lands.
  function videoPoint(e) {
    const v = document.getElementById("mp-video"); if (!v || !v.videoWidth) return null;
    const r = v.getBoundingClientRect();
    const s = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const w = v.videoWidth * s, h = v.videoHeight * s;
    const x = (e.clientX - r.left - (r.width - w) / 2) / w, y = (e.clientY - r.top - (r.height - h) / 2) / h;
    return x < 0 || y < 0 || x > 1 || y > 1 ? null : { x, y };
  }
  function tryPlay() {
    const v = document.getElementById("mp-video"), btn = document.getElementById("mp-tapplay");
    if (!v) return;
    const p = v.play();
    if (p && p.then) p.then(() => { if (btn) btn.hidden = true; }).catch(() => { if (btn) btn.hidden = false; });
  }

  // ---------- leaving ----------
  function leaveOnline() {
    if (mode === "host") setGuestKey(false);
    const wasGuest = mode === "guest";
    closeNet();
    mode = null; roomCode = ""; guestPointers = 0;
    const view = document.getElementById("mp-view"); if (view) view.remove();
    const badge = document.getElementById("mp-badge"); if (badge) badge.remove();
    const cv = gameCanvas(); if (cv) cv.style.visibility = "";
    if (wasGuest) setGameSuspended(false);
  }

  // ---------- pixel font: the game's own sprite font ----------
  // images/shared-0-sheet0.png: 16x26 cells, white letters with a black outline.
  const FONT_ROWS = ["ABCDEFGHIJKLMNOP", "QRSTUVWXYZ", "", "    0123456789.,", ";:?!-_"];
  const fontImg = new Image();
  const glyphs = {};
  const tinted = {};
  const fontReady = new Promise(res => {
    fontImg.onload = () => {
      const c = document.createElement("canvas"); c.width = fontImg.width; c.height = fontImg.height;
      const g = c.getContext("2d"); g.drawImage(fontImg, 0, 0);
      const data = g.getImageData(0, 0, c.width, c.height).data;
      FONT_ROWS.forEach((row, r) => [...row].forEach((ch, col) => {
        if (ch === " ") return;
        const cx = col * 16, cy = r * 26 + 4;
        let x0 = 16, x1 = -1;
        for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++)
          if (data[((cy + y) * c.width + cx + x) * 4 + 3] > 0) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); }
        if (x1 >= 0) glyphs[ch] = { x: cx + x0, y: cy, w: x1 - x0 + 1 };
      }));
      res();
    };
    fontImg.onerror = res;
  });
  fontImg.src = "images/shared-0-sheet0.png";

  // 3-tone shading copied from the BASKET (grey) and RANDOM (gold) title letters
  const GRADS = { grey: [[255, 255, 255], [199, 207, 221], [146, 161, 185]], gold: [[255, 235, 87], [255, 200, 37], [255, 162, 20]] };
  function tintedSheet(rgb) {
    if (tinted[rgb]) return tinted[rgb];
    const c = document.createElement("canvas"); c.width = fontImg.width; c.height = fontImg.height;
    const g = c.getContext("2d"); g.drawImage(fontImg, 0, 0);
    if (GRADS[rgb]) {
      const pal = GRADS[rgb];
      const id = g.getImageData(0, 0, c.width, c.height), d = id.data;
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3] || d[i] < 100) continue; // keep the black outline
        const y = Math.floor(i / 4 / c.width) % 26 - 4; // row inside the glyph
        const col = d[i] < 200 ? pal[2] : y <= 5 ? pal[0] : y <= 9 ? pal[1] : pal[2];
        d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2];
      }
      g.putImageData(id, 0, 0);
      return (tinted[rgb] = c);
    }
    const m = rgb.match(/\d+/g).map(Number);
    if (!(m[0] > 240 && m[1] > 240 && m[2] > 240)) {
      const id = g.getImageData(0, 0, c.width, c.height), d = id.data;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] && d[i] > 180 && d[i + 1] > 180 && d[i + 2] > 180) { d[i] = m[0]; d[i + 1] = m[1]; d[i + 2] = m[2]; }
      g.putImageData(id, 0, 0);
    }
    return (tinted[rgb] = c);
  }
  const normText = t => t.toUpperCase().replace(/…/g, "...").replace(/[·•]/g, "-").replace(/↑/g, "UP").replace(/[’‘]/g, "'");
  // One word -> one pixel canvas, sized by the CSS var --ts (text scale).
  function wordCanvas(word, rgb) {
    const sheet = tintedSheet(rgb);
    let w = 0; for (const ch of word) w += glyphs[ch] ? glyphs[ch].w : 6;
    const c = document.createElement("canvas"); c.width = Math.max(1, w); c.height = 16; c.className = "mp-t";
    const g = c.getContext("2d"); let x = 0;
    for (const ch of word) { const gl = glyphs[ch]; if (gl) { g.drawImage(sheet, gl.x, gl.y, gl.w, 16, x, 0, gl.w, 16); x += gl.w; } else x += 6; }
    c.style.width = `calc(${c.width}px * var(--ts))`;
    c.style.height = `calc(16px * var(--ts))`;
    return c;
  }
  function textSpan(text, rgb) {
    const span = document.createElement("span"); span.className = "mp-tw";
    if (/^\s/.test(text)) span.appendChild(document.createTextNode(" "));
    normText(text).split(/\s+/).filter(Boolean).forEach((word, i) => {
      if (i) span.appendChild(document.createTextNode(" "));
      span.appendChild(wordCanvas(word, rgb));
    });
    if (/\s$/.test(text)) span.appendChild(document.createTextNode(" "));
    return span;
  }
  // Swap every bit of plain text inside an element for the game's pixel font.
  function pixelize(node) {
    if (!glyphs.A) { fontReady.then(() => glyphs.A && pixelize(node)); return; }
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
      acceptNode: n => (!n.nodeValue.trim() || n.parentElement.closest(".mp-tw,input,style,script")) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });
    const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const cs = getComputedStyle(n.parentElement);
      n.replaceWith(textSpan(n.nodeValue, cs.getPropertyValue("--grad").trim() || cs.color));
    }
  }

  // ---------- UI ----------
  function root() {
    let r = document.getElementById("mp-root");
    if (!r) {
      r = document.createElement("div"); r.id = "mp-root";
      document.body.appendChild(r);
      // keep our UI's events away from the game
      for (const t of ["pointerdown", "pointerup", "pointermove", "pointercancel", "keydown", "keyup", "touchstart", "touchend", "mousedown", "mouseup", "wheel"])
        r.addEventListener(t, e => e.stopPropagation());
      r.addEventListener("click", onClick);
      r.addEventListener("submit", e => { e.preventDefault(); const i = r.querySelector("#mp-code"); if (i) joinRoom(i.value); });
      r.addEventListener("input", e => { if (e.target.id === "mp-code") updateSlots(); });
      r.addEventListener("focusin", updateSlots);
      r.addEventListener("focusout", () => setTimeout(updateSlots));
      sizeUI(); window.addEventListener("resize", sizeUI);
    }
    return r;
  }
  // Match the game's own pixel size (the game is 290x190 pixels scaled up to fit).
  function sizeUI() {
    const r = document.getElementById("mp-root"); if (!r) return;
    const u = Math.max(1.4, Math.min(innerWidth / 290, innerHeight / 190));
    r.style.setProperty("--us", u.toFixed(3));
    r.style.setProperty("--ts-s", Math.max(1, u * 0.5).toFixed(3));
    r.style.setProperty("--ts-b", Math.max(1.3, u * 0.85).toFixed(3));
    r.style.setProperty("--ts-h", Math.max(2, u * 1.4).toFixed(3));
  }
  function el(html) { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; }
  const cancelBtn = (label = "CANCEL") => `<button class="mp-btn mp-grey" data-act="cancel">${label}</button>`;

  function showPanel(inner) {
    let p = document.getElementById("mp-panel");
    if (!p) { p = el(`<div id="mp-panel"><div class="mp-box"></div></div>`); root().appendChild(p); }
    const box = p.querySelector(".mp-box");
    box.innerHTML = inner;
    pixelize(box);
    updateSlots();
  }
  function hidePanel() { const p = document.getElementById("mp-panel"); if (p) p.remove(); }

  function updateSlots() {
    const input = document.getElementById("mp-code"); if (!input) return;
    const v = cleanCode(input.value);
    if (input.value !== v) input.value = v;
    const focused = document.activeElement === input;
    input.parentElement.querySelectorAll(".mp-slot").forEach((slot, i) => {
      slot.classList.toggle("cur", focused && i === Math.min(v.length, CODE_LEN - 1));
      const ch = v[i] || "";
      if (slot.dataset.ch === ch) return;
      slot.dataset.ch = ch; slot.textContent = "";
      if (ch) { if (glyphs.A) slot.appendChild(wordCanvas(ch, "rgb(255, 255, 255)")); else { slot.textContent = ch; pixelize(slot); } }
    });
  }

  function showLobby() {
    showPanel(`<h2>2 PLAYER</h2>
      <button class="mp-btn mp-orange" data-act="create">CREATE ONLINE ROOM</button>
      <form class="mp-join"><label class="mp-slots">${'<span class="mp-slot"></span>'.repeat(CODE_LEN)}<input id="mp-code" maxlength="${CODE_LEN}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" aria-label="Room code"></label><button class="mp-btn mp-blue" type="submit">JOIN</button></form>
      <button class="mp-btn mp-green" data-act="local">SAME DEVICE</button>
      ${cancelBtn("BACK")}`);
  }
  function roomLink() { const u = new URL(location.href); u.search = ""; u.hash = ""; u.searchParams.set("room", roomCode); return u.toString(); }
  function showWaiting() {
    showPanel(`<h2>ROOM CODE</h2><div class="mp-code">${roomCode}</div>
      <p class="mp-dim">SEND THIS CODE TO YOUR FRIEND<br>WAITING FOR THEM TO JOIN...</p>
      <button class="mp-btn mp-blue" data-act="copy">COPY INVITE LINK</button>
      ${cancelBtn("CLOSE ROOM")}`);
  }
  function showError(msg, retry) {
    showPanel(`<h2>OOPS!</h2><p>${msg}</p>${retry ? `<button class="mp-btn mp-orange" data-act="lobby">TRY AGAIN</button>` : ""}${cancelBtn("OK")}`);
  }
  function showBadge() {
    let b = document.getElementById("mp-badge");
    if (!b) { b = el(`<div id="mp-badge"><span></span><button class="mp-mini" data-act="leave">LEAVE</button></div>`); root().appendChild(b); pixelize(b.querySelector("button")); }
    const on = conn && conn.open;
    const span = b.querySelector("span");
    span.innerHTML = on ? `ROOM ${roomCode} - <b class="mp-blue-t">LEFT TEAM</b> - W OR TAP LEFT` : `ROOM ${roomCode} - WAITING FOR FRIEND...`;
    pixelize(span);
  }
  let toastTimer = 0;
  function toast(msg) {
    let t = document.getElementById("mp-toast");
    if (!t) { t = el(`<div id="mp-toast"></div>`); root().appendChild(t); }
    t.textContent = msg; pixelize(t); t.classList.add("on");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 2500);
  }

  function onClick(e) {
    const slots = e.target.closest(".mp-slots");
    if (slots) { const i = slots.querySelector("input"); if (i) i.focus(); return; }
    const b = e.target.closest("[data-act]"); if (!b) return;
    const act = b.dataset.act;
    if (act === "create") createRoom();
    else if (act === "lobby") showLobby();
    else if (act === "local") { hidePanel(); tapGame(twoPPoint); }
    else if (act === "cancel") { if (mode && !(mode === "host" && conn && conn.open)) leaveOnline(); hidePanel(); }
    else if (act === "leave") { leaveOnline(); hidePanel(); toast("Left the room"); }
    else if (act === "copy") {
      const link = roomLink();
      const done = () => toast("Invite link copied!");
      if (navigator.share && /Mobi|iPhone|iPad|Android/i.test(navigator.userAgent)) navigator.share({ title: "Basket Random", text: `Join my Basket Random room: ${roomCode}`, url: link }).catch(() => {});
      else if (navigator.clipboard) navigator.clipboard.writeText(link).then(done, () => prompt("Copy this link:", link));
      else prompt("Copy this link:", link);
    }
    else if (act === "joinlink") joinRoom(b.dataset.code);
  }

  // Sizes are in game pixels: calc(var(--us) * Npx). Text scale comes from --ts.
  const P = n => `calc(var(--us) * ${n}px)`;
  const css = `
  #mp-root{--us:2;--ts-s:1;--ts-b:1.7;--ts-h:2.8;--ts:var(--ts-s);position:fixed;inset:0;pointer-events:none;z-index:1000;color:#fff;font-family:sans-serif;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}
  #mp-root>*{pointer-events:auto}
  .mp-t{display:inline-block;vertical-align:middle;image-rendering:pixelated;image-rendering:crisp-edges}
  .mp-tw{font-size:calc(var(--ts) * 16px);line-height:calc(var(--ts) * 18px);white-space:normal}
  #mp-panel{position:absolute;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center}
  .mp-box{width:100%;max-height:100%;overflow:auto;box-sizing:border-box;background:#000;border-top:${P(2)} solid #2a2a3c;border-bottom:${P(2)} solid #2a2a3c;padding:${P(7)} ${P(6)};display:flex;flex-direction:column;align-items:center;gap:${P(4)};text-align:center}
  .mp-box h2{--ts:var(--ts-b);--grad:grey;color:#fff;margin:0 0 ${P(1)};font-weight:normal}
  .mp-box p{margin:0;color:#fff}
  .mp-box .mp-dim{color:#8f8fa8}
  .mp-code{--ts:var(--ts-h);--grad:gold;color:#ffc825;margin:${P(-1)} 0}
  .mp-btn,.mp-join{width:min(100%, ${P(150)})}
  .mp-btn{--c:#5a5a6e;--d:#35354a;box-sizing:border-box;background:var(--c);border:${P(1)} solid #000;border-radius:0;color:#fff;font:inherit;cursor:pointer;padding:${P(4)} ${P(4)} ${P(5)};display:flex;align-items:center;justify-content:center;box-shadow:inset 0 ${P(-2)} 0 var(--d),inset 0 ${P(1)} 0 rgba(255,255,255,.3),0 ${P(1)} 0 #000;-webkit-appearance:none;appearance:none}
  .mp-btn:active{transform:translateY(${P(1)});box-shadow:inset 0 ${P(-1)} 0 var(--d),inset 0 ${P(1)} 0 rgba(255,255,255,.3)}
  .mp-orange{--c:#dc5a10;--d:#902d15}.mp-blue{--c:#1095cb;--d:#1355a2}.mp-green{--c:#85c502;--d:#568f15}.mp-grey{--c:#4a4a5e;--d:#2c2c3e}
  .mp-blue-t{color:#3cc4ff;font-weight:normal}
  .mp-join{display:flex;gap:${P(3)};margin:0}
  .mp-join .mp-btn{width:auto;flex:0 0 auto;padding-left:${P(8)};padding-right:${P(8)}}
  .mp-slots{position:relative;flex:1;display:flex;gap:${P(2)};justify-content:center;align-items:center;cursor:text}
  .mp-slot{--ts:var(--ts-b);flex:1;max-width:${P(18)};height:calc(var(--ts-b) * 20px);box-sizing:border-box;background:#14141f;border:${P(1)} solid #6a6a85;display:flex;align-items:center;justify-content:center}
  .mp-slot.cur{border-color:#ffb400;background:#22223a}
  .mp-slots input{position:absolute;inset:0;width:100%;height:100%;opacity:0;font-size:16px;border:0;padding:0;margin:0;background:transparent;color:transparent;caret-color:transparent}
  .mp-mini{--ts:var(--ts-s);font:inherit;padding:${P(1)} ${P(3)} ${P(2)};border:${P(1)} solid #000;border-radius:0;background:#d23b2b;box-shadow:inset 0 ${P(-1)} 0 #8a1e15;color:#fff;cursor:pointer;-webkit-appearance:none;appearance:none}
  #mp-badge,#mp-guest-bar{position:absolute;left:50%;transform:translateX(-50%);top:${P(6)};display:flex;gap:${P(5)};align-items:center;white-space:nowrap;z-index:3}
  #mp-badge[hidden],#mp-guest-bar[hidden]{display:none}
  #mp-view{position:absolute;inset:0;background:#000;touch-action:none}
  #mp-video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none}
  #mp-touch{position:absolute;inset:0;touch-action:none}
  #mp-tapplay{--ts:var(--ts-b);--grad:grey;position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.6);z-index:4}
  #mp-tapplay[hidden]{display:none}
  #mp-toast{position:absolute;left:50%;bottom:${P(10)};transform:translate(-50%,${P(6)});background:#000;border:${P(1)} solid #fff;padding:${P(3)} ${P(6)};opacity:0;transition:opacity .15s steps(2),transform .15s steps(2);pointer-events:none!important;white-space:nowrap}
  #mp-toast.on{opacity:1;transform:translate(-50%,0)}`;
  const style = document.createElement("style"); style.textContent = css; document.head.appendChild(style);

  // ---------- invite links: ?room=CODE ----------
  const linkCode = cleanCode(new URLSearchParams(location.search).get("room"));
  if (linkCode.length === CODE_LEN) {
    const ready = () => {
      if (!runtime()) return setTimeout(ready, 300);
      showPanel(`<h2>JOIN ROOM</h2><div class="mp-code">${linkCode}</div><p class="mp-dim">YOUR FRIEND INVITED YOU TO PLAY</p>
        <button class="mp-btn mp-orange" data-act="joinlink" data-code="${linkCode}">JOIN</button>${cancelBtn("NOT NOW")}`);
    };
    window.addEventListener("load", ready);
  }

  window.addEventListener("beforeunload", closeNet);
  window.BasketOnline = { createRoom, joinRoom, leave: leaveOnline, get mode() { return mode; } }; // handy for debugging
})();
