import { composeSidSong } from "./sid-music.js";

const WORKER = "/voice/sid-worker.js";
const SESSION = "tm.sid.launchTrack";
const PLAYBACK = "tm.sid.launchPlayback";
const TRANSFER = "tm.sid.navigationTransfer";
const PREFS = "tm.sid.music";
const MAX_UPLOAD = 2 * 1024 * 1024;
const MAX_IMPORTED_SECONDS = 600;

function freshSeed() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

function readSeed() {
  const saved = sessionStorage.getItem(SESSION);
  return saved !== null && /^\d{1,10}$/.test(saved) ? Number(saved) : undefined;
}

function launchSeed() {
  const saved = readSeed();
  return saved !== undefined && performance.getEntriesByType("navigation")[0]?.type !== "reload" ? saved : storeSeed(freshSeed());
}

function storeSeed(seed) {
  try { sessionStorage.setItem(SESSION, String(seed)); } catch { /* storage may be disabled */ }
  return seed;
}

function savedPlayback(seed) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(PLAYBACK));
    if (saved?.seed === seed) return saved;
  } catch { /* storage may be disabled */ }
  return {};
}

function musicPreferences() {
  try { return JSON.parse(localStorage.getItem(PREFS)) ?? {}; } catch { return {}; }
}

function transferredTrack() {
  try {
    const saved = sessionStorage.getItem(TRANSFER);
    if (!saved) return null;
    sessionStorage.removeItem(TRANSFER);
    const state = JSON.parse(saved);
    if (state.imported) {
      const bytes = Uint8Array.from(atob(state.imported.encoded), (char) => char.charCodeAt(0)).buffer;
      state.imported.bytes = () => bytes;
    }
    return state;
  } catch { return null; }
}

function encodeSid(bytes) {
  const input = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < input.length; i += 16_384) binary += String.fromCharCode(...input.subarray(i, i + 16_384));
  return btoa(binary);
}

function sidWorker(action, options, progress = () => {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER);
    const finish = (error, value) => {
      clearTimeout(timeout);
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    };
    const timeout = setTimeout(() => finish(new Error("SID conversion timed out.")), action === "render" ? 90_000 : 8000);
    worker.onerror = () => finish(new Error("The SID renderer could not load."));
    worker.onmessage = ({ data }) => {
      if (data.error) finish(new Error(data.error));
      else if (typeof data.progress === "number") progress(data.progress);
      else finish(null, data);
    };
    try { worker.postMessage({ action, ...options }); } catch (error) { finish(error); }
  });
}

function download(data, type, name) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function toClock(seconds) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function mountAudioPanel(panel, { persistent = false, voiceSettings = () => window.TradingAlerts } = {}) {
  panel.innerHTML = `
    <h2>Audio</h2>
    <div class="tmc-track"><strong data-title></strong><span data-track-info></span></div>
    <div class="tmc-transport" role="group" aria-label="Playback">
      <button type="button" data-back aria-label="Back 10 seconds">−10s</button>
      <button type="button" data-play>Play</button>
      <button type="button" data-forward aria-label="Forward 10 seconds">+10s</button>
      <span data-time aria-label="Playback time"></span>
    </div>
    <input data-position aria-label="Playback position" type="range" min="0" max="1" step="0.1" value="0">
    <div class="tmc-audio-settings">
      <label>Music chip <select data-music-chip><option>8580</option><option>10582</option></select></label>
      <label>Voice chip <select data-voice-chip><option>10582</option><option>8580</option></select></label>
      <label>Music volume <input data-volume type="range" min="0" max="1" step="0.05"></label>
    </div>
    <div class="tmc-audio-import" data-import-settings hidden>
      <label>Subtune <select data-subtune></select></label>
      <label>Length (seconds) <input data-duration type="number" min="1" max="${MAX_IMPORTED_SECONDS}" step="1"></label>
    </div>
    <div class="tmc-audio-actions">
      <button type="button" data-new>New tune</button>
      <button type="button" data-open>Open SID…</button>
      <button type="button" data-sid>Download SID</button>
      <button type="button" data-wav>Download WAV</button>
      <button type="button" data-continuous>${persistent ? "Turn off continuous playback" : "Keep playing across pages"}</button>
      <input data-file type="file" accept=".sid,.sidvoice" hidden>
    </div>
    <p data-audio-status role="status"></p>`;
  const q = (name) => panel.querySelector(`[data-${name}]`);
  const play = q("play"), position = q("position"), musicChip = q("music-chip"), voiceChip = q("voice-chip"), volume = q("volume");
  const duration = q("duration"), subtune = q("subtune"), status = q("audio-status"), file = q("file");
  const prefs = musicPreferences();
  const transfer = transferredTrack();
  musicChip.value = prefs.chip === "10582" ? "10582" : "8580";
  volume.value = Number.isFinite(prefs.volume) ? prefs.volume : 0.25;

  let seed;
  try { seed = Number.isInteger(transfer?.seed) ? storeSeed(transfer.seed) : launchSeed(); } catch { seed = freshSeed(); }
  let track = transfer?.imported ?? composeSidSong(seed), context, player, version = 0, opening = false, importing = false;
  const saved = transfer ?? savedPlayback(seed);
  let offset = Number.isFinite(saved.offset) ? Math.max(0, Math.min(saved.offset, track.seconds - 0.01)) : 0;
  let wantsPlayback = saved.enabled !== false;
  const chip = () => track.voice ? voiceChip.value : musicChip.value;
  const seconds = () => track.imported ? Math.min(MAX_IMPORTED_SECONDS, Math.max(1, Number(duration.value) || track.seconds)) : track.seconds;
  const current = () => Math.min(seconds(), player?.currentTime ?? offset);
  const playing = () => Boolean(player && !player.paused && !player.disposed);
  const settings = () => ({ bytes: track.bytes(chip()), seconds: seconds(), subtune: Number(subtune.value) || 1, model: chip() });

  function saveMusicPreferences() {
    try { localStorage.setItem(PREFS, JSON.stringify({ chip: musicChip.value, volume: Number(volume.value) })); } catch { /* private mode */ }
  }

  function rememberPlayback() {
    if (track.imported) return;
    const saved = { seed: track.seed, offset: current(), enabled: wantsPlayback };
    try { sessionStorage.setItem(PLAYBACK, JSON.stringify(saved)); } catch { /* storage may be disabled */ }
  }

  function showTime() {
    const time = current();
    if (!position.matches(":active")) position.value = time;
    q("time").textContent = `${toClock(time)} / ${toClock(seconds())}`;
    const movement = track.movements?.findLast((item) => item.start <= time);
    if (movement) {
      const detail = `${movement.title} · ${movement.bpm} BPM`;
      if (q("track-info").textContent !== detail) q("track-info").textContent = detail;
    }
  }

  function syncTransport() {
    const active = playing();
    play.textContent = active ? "Pause" : "Play";
    play.disabled = opening;
    showTime();
  }

  function showTrack() {
    q("title").textContent = track.title;
    q("track-info").textContent = track.imported ? "Imported SID" : "";
    q("import-settings").hidden = !track.imported;
    q("sid").textContent = track.voice ? "Download SID voice" : "Download SID";
    position.max = seconds();
    syncTransport();
  }

  function disposePlayer() {
    version++;
    clearAutoplayPrompt();
    player?.dispose();
    player = undefined;
    opening = false;
    syncTransport();
  }

  function reportError(error) {
    status.textContent = error?.message || "Audio is unavailable.";
  }

  function clearAutoplayPrompt() {
    window.removeEventListener("click", resumeAfterGesture, true);
    window.removeEventListener("keydown", resumeAfterGesture, true);
  }

  function resumeAfterGesture(event) {
    if (!event.isTrusted || (event.type === "keydown" && !["Enter", " "].includes(event.key)) ||
        event.target.closest?.("[data-play]")) return;
    clearAutoplayPrompt();
    if (!wantsPlayback || (playing() && context?.state === "running")) return;
    if (opening && context) void context.resume().catch(reportError);
    else void startPlayback().catch(reportError);
  }

  function listenForGesture() {
    window.addEventListener("click", resumeAfterGesture, true);
    window.addEventListener("keydown", resumeAfterGesture, true);
  }

  async function startPlayback() {
    if (opening || !wantsPlayback) return;
    clearAutoplayPrompt();
    if (player && !player.disposed) {
      await player.play();
      syncTransport();
      return;
    }
    const ticket = ++version;
    opening = true;
    status.textContent = "Opening SID player…";
    syncTransport();
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) throw new Error("This browser does not support live SID audio.");
      context ??= new AudioContext();
      // A browser may leave resume pending until the page receives a trusted gesture.
      if (context.state !== "running") {
        listenForGesture();
        let resumeTimer;
        try {
          await Promise.race([context.resume(), new Promise((resolve) => { resumeTimer = setTimeout(resolve, 300); })]);
        } catch (error) {
          if (error.name !== "NotAllowedError") throw error;
        } finally { clearTimeout(resumeTimer); }
      }
      if (ticket !== version) return;
      if (context.state !== "running") {
        listenForGesture();
        status.textContent = "Music will start after your first click.";
        return;
      }
      clearAutoplayPrompt();
      const assets = window.TradingSidPlayer ? Promise.resolve() : import("./sidPlayer.js");
      await assets;
      if (ticket !== version) return;
      const selected = settings();
      const instance = await window.TradingSidPlayer.open(selected.bytes, {
        ...selected, context, workerUrl: WORKER,
        workletUrl: "/voice/sidPlayer.js", loop: !track.imported, time: offset, bufferChunks: 48,
        onError(error) {
          if (ticket !== version) return;
          disposePlayer();
          reportError(error);
        },
      });
      if (ticket !== version) { instance.dispose(); return; }
      player = instance;
      player.volume = Number(volume.value);
      player.onended = () => { offset = 0; wantsPlayback = false; disposePlayer(); };
      await player.play();
      status.textContent = "";
    } catch (error) {
      if (ticket === version) { disposePlayer(); reportError(error); }
    } finally {
      if (ticket === version) { opening = false; syncTransport(); }
    }
  }

  async function seek(value) {
    offset = Math.max(0, Math.min(value, seconds() - 0.01));
    try { if (player) await player.seek(offset); }
    catch (error) { if (error.name !== "AbortError") reportError(error); }
    syncTransport();
  }

  function switchSettings() {
    offset = Math.max(0, Math.min(current(), seconds() - 0.01));
    disposePlayer();
    showTrack();
    if (wantsPlayback) void startPlayback();
  }

  function setTrack(next) {
    rememberPlayback();
    offset = 0;
    disposePlayer();
    track = next;
    subtune.replaceChildren(...Array.from({ length: next.songs || 1 }, (_, index) => new Option(String(index + 1))));
    duration.value = Math.ceil(next.seconds);
    status.textContent = "";
    showTrack();
    if (wantsPlayback) void startPlayback();
  }

  function filename(extension, source = track, model = chip()) {
    const title = source.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "track";
    const suffix = source.imported ? "" : `-${source.seed.toString(16)}`;
    return `${title}${suffix}-${model}.${extension}`;
  }

  play.addEventListener("click", () => {
    wantsPlayback = !playing();
    if (wantsPlayback) void startPlayback().catch(reportError);
    else { player.pause(); syncTransport(); }
    rememberPlayback();
  });
  q("back").addEventListener("click", () => void seek(current() - 10));
  q("forward").addEventListener("click", () => void seek(current() + 10));
  position.addEventListener("change", () => void seek(Number(position.value)));
  musicChip.addEventListener("change", () => { saveMusicPreferences(); if (!track.voice) switchSettings(); });
  volume.addEventListener("input", () => { saveMusicPreferences(); if (player) player.volume = Number(volume.value); });
  voiceChip.addEventListener("change", () => {
    voiceSettings()?.setVoiceChip?.(voiceChip.value);
    if (track.voice) switchSettings();
  });
  let subscribedAlerts, unsubscribe;
  const syncVoiceChip = () => { voiceChip.value = (voiceSettings()?.settings().voiceChip ?? transfer?.voiceChip) === "8580" ? "8580" : "10582"; };
  function syncVoice() {
    const current = voiceSettings();
    if (current !== subscribedAlerts) {
      unsubscribe?.();
      subscribedAlerts = current;
      unsubscribe = current?.onChange(syncVoiceChip);
    }
    syncVoiceChip();
  }
  syncVoice();
  subtune.addEventListener("change", () => { offset = 0; disposePlayer(); showTrack(); });
  duration.addEventListener("change", switchSettings);
  q("new").addEventListener("click", () => setTrack(composeSidSong(storeSeed(freshSeed()))));
  q("open").addEventListener("click", () => file.click());
  q("continuous").addEventListener("click", () => {
    const next = new URL(location.href);
    if (persistent) next.searchParams.delete("audio");
    else next.searchParams.set("audio", "continuous");
    try {
      const imported = track.imported ? { title: track.title, imported: true, voice: track.voice, songs: track.songs,
        seconds: seconds(), encoded: encodeSid(track.bytes(chip())) } : undefined;
      sessionStorage.setItem(TRANSFER, JSON.stringify({ seed: track.seed, offset: current(), enabled: wantsPlayback,
        voiceChip: voiceChip.value, subtune: Number(subtune.value) || 1, imported }));
      rememberPlayback();
      location.replace(next.href);
    } catch {
      status.textContent = "The browser could not carry this track into the other playback mode.";
    }
  });
  file.addEventListener("change", async () => {
    const upload = file.files[0];
    file.value = "";
    if (importing || !upload) return;
    if (upload.size > MAX_UPLOAD) { status.textContent = "Choose a SID file smaller than 2 MB."; return; }
    importing = q("open").disabled = q("new").disabled = true;
    status.textContent = "Reading SID file…";
    try {
      const bytes = await upload.arrayBuffer();
      const { info } = await sidWorker("inspect", { bytes });
      setTrack({ title: info.title || upload.name, imported: true, voice: info.kind === "sid-voice",
        seconds: Math.min(MAX_IMPORTED_SECONDS, Math.max(1, info.seconds || 30)), songs: info.songs, bytes: () => bytes });
    } catch (error) { reportError(error); }
    finally { importing = q("open").disabled = q("new").disabled = false; }
  });
  q("sid").addEventListener("click", () => download(track.bytes(chip()), "application/octet-stream", filename(track.voice ? "sidvoice" : "sid")));
  const wav = q("wav");
  wav.addEventListener("click", async () => {
    const source = track, selected = settings();
    wav.disabled = true;
    status.textContent = "Rendering WAV…";
    try {
      const result = await sidWorker("render", { ...selected, sampleRate: 44100 }, (fraction) => {
        status.textContent = `Rendering WAV ${Math.round(fraction * 100)}%`;
      });
      download(result.wav, "audio/wav", filename("wav", source, selected.model));
      status.textContent = "WAV downloaded.";
    } catch (error) { reportError(error); }
    finally { wav.disabled = false; }
  });

  let timer;
  function watchTime() { timer ??= setInterval(() => { if (!panel.hidden) showTime(); }, 300); }
  window.addEventListener("pagehide", () => {
    offset = current();
    rememberPlayback();
    clearInterval(timer);
    timer = undefined;
    disposePlayer();
  });
  window.addEventListener("pageshow", (event) => {
    watchTime();
    if (!event.persisted) return;
    if (!track.imported) {
      try {
        const latest = readSeed();
        if (latest !== undefined && latest !== track.seed) { track = composeSidSong(latest); offset = 0; }
      } catch { /* storage may be disabled */ }
      const saved = savedPlayback(track.seed);
      if (Number.isFinite(saved.offset)) offset = saved.offset;
      if (typeof saved.enabled === "boolean") wantsPlayback = saved.enabled;
      showTrack();
    }
    if (wantsPlayback) void startPlayback();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && wantsPlayback && context?.state === "suspended") {
      if (player) void context.resume().catch(reportError);
      else void startPlayback();
    }
  });
  if (track.imported) {
    subtune.replaceChildren(...Array.from({ length: track.songs || 1 }, (_, index) => new Option(String(index + 1))));
    subtune.value = String(transfer.subtune ?? 1);
    duration.value = Math.ceil(track.seconds);
  }
  watchTime();
  showTrack();
  if (wantsPlayback) void startPlayback();
  return { gesture: resumeAfterGesture, syncVoice };
}
