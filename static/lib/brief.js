import {$} from "/lib/format.js";
import {REDUCED} from "/lib/motion.js";

// ---------- Persistent Morning Brief Floating Audio Mini-Player (survives page navigation)
export function initBriefPlayer() {
  if (window.top !== window && window.top?.BriefPlayer) {
    window.BriefPlayer = window.top.BriefPlayer;
    return;
  }
  const STORE_KEY = "brief:player";
  const SPEEDS = [1, 1.25, 1.5];
  const listeners = new Set();
  const ST = {key: null, title: "Morning Market Brief", time: 0, duration: 0, playing: false, rate: 1, loading: false, visible: false};
  let audio = null, lastSave = 0;

  const bar = document.createElement("div");
  bar.className = "bp-bar";
  bar.id = "briefPlayer";
  bar.hidden = true;
  bar.innerHTML = `
    <div class="bp-top">
      <div class="bp-info">
        <span class="chat-orb sm"></span>
        <div class="bp-txt">
          <b id="bpTitle">Morning Market Brief</b>
          <span id="bpTime">0:00 / 0:00</span>
        </div>
      </div>
      <div class="bp-ctrls">
        <button type="button" class="bp-btn" id="bpRew" title="Rewind 10s">↺10</button>
        <button type="button" class="bp-play" id="bpPlay" title="Play / Pause">▶</button>
        <button type="button" class="bp-btn" id="bpFwd" title="Forward 10s">10↻</button>
        <button type="button" class="bp-btn" id="bpRate" title="Playback speed">1×</button>
        <button type="button" class="bp-btn bp-x" id="bpClose" title="Close player">✕</button>
      </div>
    </div>
    <div class="bp-prog" id="bpProg"><i id="bpFill"></i></div>`;
  document.body.appendChild(bar);

  const fmtT = s => {
    if (!isFinite(s) || s < 0) return "0:00";
    const m = Math.floor(s / 60), sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  };

  function persist(force = false) {
    const now = Date.now();
    if (!force && now - lastSave < 350) return;
    lastSave = now;
    if (!ST.visible || !ST.key) { sessionStorage.removeItem(STORE_KEY); return; }
    sessionStorage.setItem(STORE_KEY, JSON.stringify({
      key: ST.key, title: ST.title, time: audio ? audio.currentTime : ST.time,
      duration: audio && isFinite(audio.duration) ? audio.duration : ST.duration,
      playing: ST.playing, rate: ST.rate,
    }));
  }

  function notify() {
    $("bpTitle").textContent = ST.title || "Morning Market Brief";
    $("bpTime").textContent = ST.loading ? "Generating voice…" : `${fmtT(ST.time)} / ${fmtT(ST.duration)}`;
    const pb = $("bpPlay");
    pb.textContent = ST.loading ? "…" : (ST.playing ? "⏸" : "▶");
    pb.classList.toggle("playing", ST.playing);
    pb.disabled = ST.loading;
    $("bpRate").textContent = ST.rate + "×";
    const pctDone = ST.duration > 0 ? Math.min(100, (ST.time / ST.duration) * 100) : 0;
    $("bpFill").style.width = pctDone.toFixed(1) + "%";
    if (ST.visible) {
      if (bar.hidden) { bar.hidden = false; requestAnimationFrame(() => bar.classList.add("show")); }
    } else {
      bar.classList.remove("show");
      setTimeout(() => { if (!ST.visible) bar.hidden = true; }, REDUCED ? 0 : 240);
    }
    listeners.forEach(fn => { try { fn({...ST}); } catch {} });
  }

  function attachAudio(url, startTime = 0, autoPlay = true) {
    if (audio) { audio.pause(); audio.src = ""; }
    const au = new Audio(url);
    au.preload = "auto";
    au.playbackRate = ST.rate;
    audio = au;

    let seeked = false;
    const trySeek = () => {
      if (seeked || startTime <= 0) return;
      if (isFinite(au.duration) && au.duration > 0) {
        au.currentTime = Math.min(startTime, Math.max(0, au.duration - 0.3));
        seeked = true;
      }
    };
    au.addEventListener("loadedmetadata", () => {
      ST.duration = isFinite(au.duration) ? au.duration : 0;
      trySeek();
      notify();
    });
    au.addEventListener("canplay", () => {
      trySeek();
      if (autoPlay && au.paused && !ST._userPaused) {
        au.play().then(() => { ST.playing = true; persist(true); notify(); }).catch(() => { ST.playing = false; notify(); });
      }
    }, {once: true});
    au.addEventListener("timeupdate", () => {
      ST.time = au.currentTime || 0;
      if (isFinite(au.duration)) ST.duration = au.duration;
      persist(false);
      notify();
    });
    au.addEventListener("play", () => { ST.playing = true; ST._userPaused = false; persist(true); notify(); });
    au.addEventListener("pause", () => { ST.playing = false; persist(true); notify(); });
    au.addEventListener("ended", () => { ST.playing = false; ST.time = ST.duration; persist(true); notify(); });
    au.addEventListener("error", () => { ST.playing = false; ST.loading = false; notify(); });

    if (autoPlay) {
      au.play().then(() => { trySeek(); ST.playing = true; persist(true); notify(); }).catch(() => { ST.playing = false; notify(); });
    }
  }

  async function start({key, title, script, voice = "Kore", rate = null}) {
    if (rate != null) ST.rate = rate;
    if (ST.key === key && audio && audio.src) {
      ST.visible = true;
      if (audio.ended) audio.currentTime = 0;
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
      notify();
      return;
    }
    ST.key = key;
    ST.title = title || "Morning Market Brief";
    ST.visible = true;
    ST.loading = true;
    ST.playing = false;
    ST.time = 0;
    ST.duration = 0;
    ST._userPaused = false;
    notify();

    // Ensure audio is generated & cached on disk, then stream via seekable /api/chat/tts/cached/{key}
    const res = await fetch("/api/chat/tts", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({text: script, voice, cacheKey: key}),
    });
    if (!res.ok) {
      ST.loading = false;
      notify();
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `TTS HTTP ${res.status}`);
    }
    ST.loading = false;
    attachAudio(`/api/chat/tts/cached/${encodeURIComponent(key)}`, 0, true);
    persist(true);
    notify();
  }

  function seek(delta) {
    if (!audio) return;
    audio.currentTime = Math.max(0, Math.min(isFinite(audio.duration) ? audio.duration : 9999, (audio.currentTime || 0) + delta));
    ST.time = audio.currentTime;
    persist(true);
    notify();
  }

  function seekTo(ratio) {
    if (!audio || !isFinite(audio.duration) || !audio.duration) return;
    audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration;
    ST.time = audio.currentTime;
    persist(true);
    notify();
  }

  function setRate(r) {
    ST.rate = r;
    if (audio) audio.playbackRate = r;
    persist(true);
    notify();
  }

  function toggle() {
    if (!audio) return;
    if (audio.ended) audio.currentTime = 0;
    if (audio.paused) { ST._userPaused = false; audio.play().catch(() => {}); }
    else { ST._userPaused = true; audio.pause(); }
  }

  function close() {
    if (audio) { audio.pause(); audio.src = ""; audio = null; }
    ST.playing = false; ST.loading = false; ST.visible = false; ST.key = null; ST.time = 0; ST.duration = 0;
    sessionStorage.removeItem(STORE_KEY);
    notify();
  }

  $("bpPlay").onclick = toggle;
  $("bpRew").onclick = () => seek(-10);
  $("bpFwd").onclick = () => seek(10);
  $("bpRate").onclick = () => {
    const idx = (SPEEDS.indexOf(ST.rate) + 1) % SPEEDS.length;
    setRate(SPEEDS[idx]);
  };
  $("bpClose").onclick = close;
  $("bpProg").onclick = e => {
    const r = $("bpProg").getBoundingClientRect();
    seekTo((e.clientX - r.left) / r.width);
  };
  addEventListener("pagehide", () => persist(true));
  addEventListener("beforeunload", () => persist(true));

  // Restore seamlessly across page navigations!
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null");
    if (saved && saved.key) {
      ST.key = saved.key;
      ST.title = saved.title || "Morning Market Brief";
      ST.time = Number(saved.time) || 0;
      ST.duration = Number(saved.duration) || 0;
      ST.rate = SPEEDS.includes(saved.rate) ? saved.rate : 1;
      ST.visible = true;
      ST._userPaused = !saved.playing;
      notify();
      attachAudio(`/api/chat/tts/cached/${encodeURIComponent(saved.key)}`, ST.time, Boolean(saved.playing));
    }
  } catch {}

  window.BriefPlayer = {
    start, toggle, seek, seekTo, setRate, close,
    state: () => ({...ST}),
    subscribe: fn => { listeners.add(fn); fn({...ST}); return () => listeners.delete(fn); },
  };
}