/* Online 2-player with rooms for Basket Random.
 *
 * How it works: the HOST runs the real game and streams its screen + sound
 * to the GUEST over WebRTC (PeerJS). The guest's jump button is sent back to
 * the host and pressed there as the right-hand team's key (Arrow Up).
 * Pressing "2P" on the menu opens the room lobby.
 */
(() => {
  "use strict";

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
      hidePanel();
      showBadge();
      toast("Friend joined!");
      if (onMenu()) tapGame(twoPPoint); // start the 2P match
      else toast("Friend joined! Go to the menu and press 2P.");
    });
    c.on("data", d => {
      if (!d || typeof d !== "object") return;
      if (d.t === "d") setGuestKey(true);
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
        <div id="mp-guest-bar"><span>ROOM ${roomCode} · YOU ARE <b style="color:#3cf">RIGHT</b> TEAM · TAP OR ↑ TO JUMP</span><button class="mp-mini" data-act="leave">LEAVE</button></div>
        <div id="mp-tapplay" hidden>TAP TO START</div></div>`);
      root().appendChild(view);
      const touch = view.querySelector("#mp-touch");
      const down = e => { e.preventDefault(); guestPointers++; if (guestPointers === 1) sendInput(true); tryPlay(); };
      const up = e => { e.preventDefault(); guestPointers = Math.max(0, guestPointers - 1); if (guestPointers === 0) sendInput(false); };
      touch.addEventListener("pointerdown", down);
      touch.addEventListener("pointerup", up);
      touch.addEventListener("pointercancel", up);
      view.querySelector("#mp-tapplay").addEventListener("pointerdown", e => { e.preventDefault(); tryPlay(); });
    }
    const v = view.querySelector("#mp-video");
    v.srcObject = stream;
    try { for (const r of c.peerConnection.getReceivers()) { if ("playoutDelayHint" in r) r.playoutDelayHint = 0; if ("jitterBufferTarget" in r) r.jitterBufferTarget = 0; } } catch (e) {}
    tryPlay();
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
    }
    return r;
  }
  function el(html) { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; }
  const cancelBtn = (label = "CANCEL") => `<button class="mp-btn mp-grey" data-act="cancel">${label}</button>`;

  function showPanel(inner) {
    let p = document.getElementById("mp-panel");
    if (!p) { p = el(`<div id="mp-panel"><div class="mp-box"></div></div>`); root().appendChild(p); }
    p.querySelector(".mp-box").innerHTML = inner;
  }
  function hidePanel() { const p = document.getElementById("mp-panel"); if (p) p.remove(); }

  function showLobby() {
    showPanel(`<h2>2 PLAYER</h2>
      <button class="mp-btn mp-orange" data-act="create">CREATE ONLINE ROOM</button>
      <form class="mp-join"><input id="mp-code" maxlength="${CODE_LEN}" placeholder="CODE" autocomplete="off" autocapitalize="characters" spellcheck="false"><button class="mp-btn mp-blue" type="submit">JOIN</button></form>
      <button class="mp-btn mp-green" data-act="local">SAME DEVICE</button>
      ${cancelBtn()}`);
  }
  function roomLink() { const u = new URL(location.href); u.search = ""; u.hash = ""; u.searchParams.set("room", roomCode); return u.toString(); }
  function showWaiting() {
    showPanel(`<h2>ROOM CODE</h2><div class="mp-code">${roomCode}</div>
      <p class="mp-dim">Send this code to your friend.<br>Waiting for them to join…</p>
      <button class="mp-btn mp-blue" data-act="copy">COPY INVITE LINK</button>
      ${cancelBtn("CLOSE ROOM")}`);
  }
  function showError(msg, retry) {
    showPanel(`<h2>OOPS</h2><p>${msg}</p>${retry ? `<button class="mp-btn mp-orange" data-act="lobby">TRY AGAIN</button>` : ""}${cancelBtn("OK")}`);
  }
  function showBadge() {
    let b = document.getElementById("mp-badge");
    if (!b) { b = el(`<div id="mp-badge"><span></span><button class="mp-mini" data-act="leave">LEAVE</button></div>`); root().appendChild(b); }
    const on = conn && conn.open;
    b.querySelector("span").innerHTML = on ? `ROOM ${roomCode} · YOU: <b style="color:#3cf">LEFT</b> (W / TAP LEFT)` : `ROOM ${roomCode} · WAITING FOR FRIEND`;
  }
  let toastTimer = 0;
  function toast(msg) {
    let t = document.getElementById("mp-toast");
    if (!t) { t = el(`<div id="mp-toast"></div>`); root().appendChild(t); }
    t.textContent = msg; t.classList.add("on");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 2500);
  }

  function onClick(e) {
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

  const css = `
  #mp-root{position:fixed;inset:0;pointer-events:none;z-index:1000;font-family:"Courier New",ui-monospace,monospace;font-weight:900;color:#fff;-webkit-user-select:none;user-select:none}
  #mp-root>*{pointer-events:auto}
  #mp-panel{position:absolute;inset:0;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center}
  .mp-box{background:#1d1d2b;border:4px solid #000;box-shadow:0 0 0 4px #fff,8px 8px 0 4px #000;padding:20px 22px;width:min(340px,86vw);text-align:center;display:flex;flex-direction:column;gap:10px}
  .mp-box h2{margin:0 0 4px;font-size:26px;letter-spacing:2px;color:#ffb400;text-shadow:3px 3px 0 #000}
  .mp-box p{margin:0;font-size:14px;line-height:1.4}
  .mp-dim{color:#bbb}
  .mp-code{font-size:52px;letter-spacing:10px;color:#3cf;text-shadow:4px 4px 0 #000;margin:-4px 0}
  .mp-btn{font:inherit;font-size:17px;padding:12px 10px;border:3px solid #000;color:#fff;cursor:pointer;box-shadow:4px 4px 0 #000;text-shadow:2px 2px 0 #000}
  .mp-btn:active{transform:translate(3px,3px);box-shadow:1px 1px 0 #000}
  .mp-orange{background:#ff6a00}.mp-blue{background:#1d8fe8}.mp-green{background:#3daa2e}.mp-grey{background:#555}
  .mp-join{display:flex;gap:8px;margin:0}
  .mp-join input{flex:1;min-width:0;font:inherit;font-size:22px;text-align:center;letter-spacing:6px;text-transform:uppercase;border:3px solid #000;padding:8px;background:#fff;color:#000}
  .mp-mini{font:inherit;font-size:12px;padding:4px 8px;border:2px solid #000;background:#d33;color:#fff;cursor:pointer}
  #mp-badge,#mp-guest-bar{position:absolute;left:50%;transform:translateX(-50%);top:6px;background:rgba(0,0,0,.65);padding:4px 6px 4px 10px;font-size:12px;display:flex;gap:10px;align-items:center;white-space:nowrap;border:2px solid #000;z-index:3}
  #mp-view{position:absolute;inset:0;background:#000;touch-action:none}
  #mp-video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none}
  #mp-touch{position:absolute;inset:0;touch-action:none}
  #mp-tapplay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.6);font-size:30px;z-index:4}
  #mp-tapplay[hidden]{display:none}
  #mp-toast{position:absolute;left:50%;bottom:24px;transform:translate(-50%,20px);background:#000;border:3px solid #fff;padding:8px 14px;font-size:15px;opacity:0;transition:.2s;pointer-events:none!important;white-space:nowrap}
  #mp-toast.on{opacity:1;transform:translate(-50%,0)}`;
  const style = document.createElement("style"); style.textContent = css; document.head.appendChild(style);

  // ---------- invite links: ?room=CODE ----------
  const linkCode = cleanCode(new URLSearchParams(location.search).get("room"));
  if (linkCode.length === CODE_LEN) {
    const ready = () => {
      if (!runtime()) return setTimeout(ready, 300);
      showPanel(`<h2>JOIN ROOM</h2><div class="mp-code">${linkCode}</div><p class="mp-dim">Your friend invited you to play online.</p>
        <button class="mp-btn mp-orange" data-act="joinlink" data-code="${linkCode}">JOIN</button>${cancelBtn("NOT NOW")}`);
    };
    window.addEventListener("load", ready);
  }

  window.addEventListener("beforeunload", closeNet);
  window.BasketOnline = { createRoom, joinRoom, leave: leaveOnline, get mode() { return mode; } }; // handy for debugging
})();
