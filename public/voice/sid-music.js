const PAL_CLOCK = 985248;
const LOAD = 0x1000;
const VOICES = [0xd400, 0xd407, 0xd40e];
const SECONDS_PER_MOVEMENT = 100;
const FRAMES_PER_SECOND = 50;
const SCALES = [[0, 2, 4, 5, 7, 9, 11], [0, 2, 3, 5, 7, 8, 10], [0, 2, 3, 5, 7, 9, 10]];
const PROGRESSIONS = [[0, 5, 3, 4], [0, 3, 5, 4], [0, 4, 5, 3], [0, 1, 3, 4]];
const MOVEMENTS = [
  { title: "Opening", pace: 9, transpose: 0, rhythms: [[0, 4, 7, 10, 13], [0, 3, 6, 8, 12]] },
  { title: "Development", pace: 8, transpose: 0, rhythms: [[0, 2, 5, 7, 8, 10, 13, 14], [0, 3, 4, 6, 9, 11, 12, 15]] },
  { title: "Breakout", pace: 6, transpose: 5, rhythms: [[0, 2, 3, 6, 8, 10, 11, 14], [0, 1, 4, 6, 8, 9, 12, 14]] },
  { title: "Interlude", pace: 10, transpose: 3, rhythms: [[0, 5, 8, 13], [0, 4, 10, 14]] },
  { title: "Reprise", pace: 8, transpose: 0, rhythms: [[0, 4, 7, 10, 13], [0, 2, 6, 8, 11, 14]] },
  { title: "Finale", pace: 7, transpose: 0, rhythms: [[0, 2, 4, 7, 8, 10, 12, 15], [0, 3, 5, 6, 8, 11, 13, 14]] },
];

function randomFrom(seed) {
  let value = seed >>> 0;
  return (limit) => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return Math.floor(value / 0x100000000 * limit);
  };
}

function psid({ title, events, waveforms, seconds }, extended) {
  const program = [];
  const emit = (...bytes) => program.push(...bytes);
  const word = (address) => [address & 255, address >> 8];
  const set = (address, value) => emit(0xa9, value, 0x8d, ...word(address));
  const nextEvent = 0xfb, countdown = 0xfd;
  const streamRefs = [], frequencyRefs = [[], []];
  const branch = (opcode) => { emit(opcode, 0); return program.length - 1; };
  const here = (ref) => { program[ref] = program.length - ref - 1; };
  function resetStream() {
    const at = program.length;
    emit(0xa9, 0, 0x85, nextEvent, 0xa9, 0, 0x85, nextEvent + 1);
    streamRefs.push([at + 1, at + 5]);
  }

  // PSID init initializes the instrument registers and the first event address.
  resetStream();
  emit(0xa9, 0, 0x85, countdown);
  for (const [voice, base] of VOICES.entries()) {
    set(base + 2, [0x40, 0x00, 0x80][voice]);
    set(base + 3, [0x06, 0x08, 0x09][voice]);
    set(base + 4, waveforms[voice]);
    set(base + 5, [0x04, 0x06, 0x02][voice]);
    set(base + 6, [0x83, 0xb4, 0x42][voice]);
  }
  set(0xd418, 15);
  if (extended) [220, 245, 150].forEach((gain, voice) => set(0xd419 + voice, gain));
  emit(0x60);

  // Play runs at 50 Hz. Each event has a frame count followed by one MIDI note per voice.
  const play = LOAD + program.length;
  emit(0xa5, countdown);
  const readEvent = branch(0xf0);
  emit(0xc6, countdown);
  const wait = branch(0xd0);
  for (const [voice, base] of VOICES.entries()) set(base + 4, waveforms[voice]);
  here(wait);
  emit(0x60);
  here(readEvent);
  emit(0xa0, 0, 0xb1, nextEvent);
  const hasEvent = branch(0xd0);
  resetStream(); // A zero duration ends the composition and returns to its opening.
  emit(0xb1, nextEvent);
  here(hasEvent);
  emit(0x38, 0xe9, 1, 0x85, countdown);
  for (const [voice, base] of VOICES.entries()) {
    emit(0xc8, 0xb1, nextEvent, 0xaa);
    for (let part = 0; part < 2; part++) {
      emit(0xbd, 0, 0, 0x8d, ...word(base + part));
      frequencyRefs[part].push(program.length - 5);
    }
    emit(0xa9, waveforms[voice], 0xe0, 0);
    const rest = branch(0xf0);
    emit(0x09, 1);
    here(rest);
    emit(0x8d, ...word(base + 4));
  }
  emit(0x18, 0xa5, nextEvent, 0x69, 4, 0x85, nextEvent);
  const samePage = branch(0x90);
  emit(0xe6, nextEvent + 1);
  here(samePage);
  emit(0x60);

  const frequencies = Array.from({ length: 128 }, (_, note) => note === 0 ? 0 :
    Math.min(65535, Math.round(440 * 2 ** ((note - 69) / 12) * 2 ** 24 / PAL_CLOCK)));
  for (const [part, refs] of frequencyRefs.entries()) {
    const [lo, hi] = word(LOAD + program.length);
    for (const ref of refs) { program[ref] = lo; program[ref + 1] = hi; }
    emit(...frequencies.map((value) => (value >> (part * 8)) & 255));
  }
  const [lo, hi] = word(LOAD + program.length);
  for (const [loRef, hiRef] of streamRefs) { program[loRef] = lo; program[hiRef] = hi; }
  for (const event of events) emit(...event);
  emit(0);

  const bytes = new Uint8Array(124 + program.length);
  const header = new DataView(bytes.buffer);
  const ascii = (offset, value) => bytes.set(new TextEncoder().encode(value).subarray(0, 31), offset);
  ascii(0, "PSID");
  header.setUint16(4, 2);
  header.setUint16(6, 124);
  header.setUint16(8, LOAD);
  header.setUint16(10, LOAD);
  header.setUint16(12, play);
  header.setUint16(14, 1);
  header.setUint16(16, 1);
  ascii(22, title);
  ascii(54, "TradingModel SID");
  ascii(86, `${extended ? "HDK10582N" : "TradingModel"};sec=${seconds}`);
  header.setUint16(118, 0x24); // PAL, MOS 8580-compatible three-voice core.
  bytes.set(program, 124);
  return bytes;
}

function arrange(seed) {
  const random = randomFrom(seed);
  const tonic = 48 + random(9);
  const scaleIndex = random(SCALES.length);
  const home = PROGRESSIONS[random(PROGRESSIONS.length)];
  const motif = [0, 2 + random(2), 4, 1 + random(2), 0, 4 + random(2), 2, 0];
  const events = [], movements = [];
  const span = SECONDS_PER_MOVEMENT * FRAMES_PER_SECOND;

  for (const [movement, form] of MOVEMENTS.entries()) {
    const response = movement === 2 || movement === 3;
    const scale = SCALES[response ? (scaleIndex + 1) % SCALES.length : scaleIndex];
    const chords = response ? PROGRESSIONS[random(PROGRESSIONS.length)] : home;
    const bars = Math.max(24, Math.round(span / (16 * (form.pace + random(2)))));
    const steps = bars * 16;
    movements.push({ title: form.title, start: movement * SECONDS_PER_MOVEMENT, bpm: Math.round(bars * 240 / SECONDS_PER_MOVEMENT) });
    const note = (degree, octave) => tonic + form.transpose + scale[degree % 7] + 12 * (octave + Math.floor(degree / 7));
    const contour = movement === 2 ? [...motif].reverse() : movement === 3 ? motif.map((d) => Math.floor(d / 2)) : motif;

    for (let bar = 0; bar < bars; bar++) {
      const ending = bar === bars - 1;
      const chord = ending ? 0 : bar === bars - 2 ? 4 : chords[bar % chords.length];
      const rhythm = form.rhythms[bar % 4 === 3 ? 1 : 0];
      const variant = random(8);
      const answer = Math.floor(bar / 4) % 2;
      const highBass = movement === 2 || movement === 5;
      const bassRhythm = movement === 3 ? [0, 5, 8, 13] : highBass ? [0, 2, 4, 7, 8, 10, 12, 14] : [0, 4, 7, 8, 12, 14];
      const arpeggio = variant % 2 ? [0, 2, 4, 2] : [0, 4, 2, 4];

      for (let step = 0; step < 16; step++) {
        const index = bar * 16 + step;
        const frames = Math.floor((index + 1) * span / steps) - Math.floor(index * span / steps);
        const beat = rhythm.indexOf(step);
        const alteration = answer && variant < 4 && (beat === 2 || beat === 5) ? 2 : 0;
        const degree = ending && step >= 8 ? 0 : contour[(beat + answer * 2) % contour.length] + alteration;
        const lead = beat >= 0 ? note(chord + degree, movement === 2 && answer ? 2 : 1) : 0;
        const bass = bassRhythm.includes(step) ? note(chord + (step === 7 || step === 14 ? 4 : 0), -1) : 0;
        const harmony = movement === 3 ? (step % 4 === 2 ? note(chord + arpeggio[(step >> 2) % 4], 0) : 0) :
          (step % 4 === 0 || (movement === 0 && step % 2 === 1) ? 0 : note(chord + arpeggio[step % 4], 0));
        events.push([frames, lead, bass, harmony]);
      }
    }
  }

  const adjectives = ["Copper", "Silver", "Quiet", "Midnight", "Amber", "Pacific", "Neon", "Early", "Winter"];
  const names = ["Signal", "Relay", "Bell", "Current", "Ticker", "Circuit", "Horizon", "Pulse", "Session"];
  const title = `${adjectives[random(adjectives.length)]} ${names[random(names.length)]}`;
  const waveforms = [random(2) ? 0x40 : 0x10, 0x10, 0x40];
  return { title, movements, events, waveforms, seconds: SECONDS_PER_MOVEMENT * MOVEMENTS.length };
}

export function composeSidSong(seed) {
  const score = arrange(seed);
  const variants = new Map();
  return { seed: seed >>> 0, title: score.title, movements: score.movements, seconds: score.seconds,
    bytes(chip) {
      const extended = chip === "10582";
      if (!variants.has(extended)) variants.set(extended, psid(score, extended));
      return variants.get(extended);
    },
  };
}
