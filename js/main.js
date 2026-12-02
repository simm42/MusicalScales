// Page wiring: settings form, exercise display, practice runs, list, tuner tab, theme.

import { INSTRUMENTS, instrumentInfo, VOICE_TYPES, voiceSetup, classifyVoice, isBowed } from './instruments.js';
import {
  EXERCISE_TYPES, DEFAULT_SETTINGS, RANGE_LABELS, EXERCISE_FIELDS, GLOBAL_FIELDS, normalise, buildExercise, isPlayable,
  typesForInstrument, rangesFor, keyListFor, pickFields, slurGroup, SOLFEGE_SYSTEMS, typeLabel,
} from './exercises.js';
import { getProfile, setProfile, getProfiles, OTHER_LIMITS } from './profiles.js';
import { syllablesFor } from './solfege.js';
import { buildSequence, RHYTHMS, isCrotchetRhythm } from './sequence.js';
import { loadResults, saveResults, recordRun, makeRun, migrateHistory, cardStats, compactAll, normaliseRecord } from './results.js';
import { ResultsPage } from './ui/resultsPage.js';
import { pcName, parsePc, noteName, spellMidi } from './theory.js';
import { renderScore, renderKeySignature, markNote } from './notation.js';
import { describeOptions, shortOptions } from './settingsText.js';
import { precisionAt, linearScore, scoreClass } from './precision.js';
import { AudioEngine, MicError } from './audio/mic.js';
import { PracticeSession, liveTarget } from './practice.js';
import { Player } from './playback.js';
import { encodeWav } from './audio/wav.js';
import { APP_VERSION } from './version.js';
import { SEG } from './segmenter.js';
import { RUN } from './practice.js';
import { scoresAtLevels } from './scoring.js';
import { Meter, fmtCents, readPalette } from './ui/meter.js';
import { chartPalette, pieceRunCharts } from './ui/charts.js';
import { renderSummary } from './ui/summary.js';
import { TunerPage } from './ui/tunerPage.js';
import { CalibrationWizard } from './ui/calibrationWizard.js';
import { MetronomeCard } from './ui/metronomeCard.js';
import { noteIcon, RHYTHM_ICONS } from './ui/noteIcons.js';
import { startAnalytics, ANALYTICS_ON } from './analytics.js';
import { setupPwa } from './pwa.js';
import { GamesPage } from './ui/gamesPage.js';
import { PiecesPage } from './ui/piecesPage.js';
import { pieceExercise, loadPieces, savePieces, readPieceShare, addSharedPiece, sectionSequence, clampSection, pieceNoteLabels, setFingering, setShift } from './pieces.js';
import { hold as holdAwake, release as releaseAwake } from './wakelock.js';
import { makeBackup, readBackup, restoreBackup, backupFilename } from './backup.js';
import { storageState, askToKeep } from './persist.js';
import { loadCalibration, describeCalibration } from './calibration.js';
import {
  loadList, saveList, makeItem, expandSettings, compactSettings, sameSettings,
  encodeShare, decodeShare, exportJson, importJson,
} from './practiceList.js';

const $ = (id) => document.getElementById(id);
const PREFS_KEY = 'scales.prefs.v1';

// ---------------------------------------------------------------- state
function loadPrefs() { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; } }
const prefs = { a4: 440, view: null, tab: 'practice', ...loadPrefs() };
function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* private mode */ } }

// Global (practice, display, listening) options live in prefs.global; the
// exercise itself comes from the selected syllabus item or the Config form.
if (!prefs.global) {
  prefs.global = pickFields(normalise({ ...DEFAULT_SETTINGS, ...(prefs.settings || {}) }), GLOBAL_FIELDS);
  if ((prefs.settings || {}).slur > 1) prefs.global.slurred = true; // earlier versions: slurring was part of the exercise
}
let settings = normalise({ ...DEFAULT_SETTINGS, ...(prefs.settings || {}), ...prefs.global });
// the other instrument as set for the current exercise
if (settings.instrument === 'other') setProfile('other', settings.otherSetup);
let list = loadList();
// syllabus items for the other instrument made before its setup was kept in the item: take this device's
if (list.some((x) => x.settings.instrument === 'other' && !x.settings.otherSetup)) {
  list.forEach((x) => { if (x.settings.instrument === 'other') x.settings = compactSettings(expandSettings(x.settings)); });
  saveList(list);
}
let results = loadResults();
{
  // pieces not practised for 6 months drop their note-by-note detail: save the smaller store
  const before = JSON.stringify(results).length;
  compactAll(results);
  if (JSON.stringify(results).length !== before) saveResults(results);
}
// scores kept inside items by earlier versions move to the results store
if (list.some((x) => migrateHistory(results, x))) { saveList(list); saveResults(results); }
let activeId = prefs.activeId && list.some((x) => x.id === prefs.activeId) ? prefs.activeId : null;
let editingId = null;
let exercise = null;
let seq = null;
let rendered = { arrowTargets: [] };
let session = null;
let lastResult = null;
let arrowIndex = 0;
// what is played and listened for: the whole exercise, or (a piece) just the chosen bars.
// Its notes keep `full`, their number in the whole score, for the arrow and the colours.
let runSeq = null;
let section = null; // { from, to } bars counted from 0, or null for the whole piece
let choosing = null; // choosing bars: null, or { first: bar tapped first, dragFrom, dragTo }
const toFull = (k) => { const e = runSeq && runSeq.events[k]; return e && e.full != null ? e.full : k; };
let syllables = null; // sol-fa syllable per note when singing
// a saved piece (Pieces tab) being practised instead of a scale
let currentPiece = prefs.pieceId ? loadPieces().find((p) => p.id === prefs.pieceId) || null : null;
/** Is the full score on the page? (A piece is always shown as a score.) */
const scoreShown = () => !!(exercise && exercise.isPiece) || settings.display === 'score';

const engine = new AudioEngine();
const player = new Player();
const meter = new Meter($('liveTuner'));
// ?debug=synth | capture in the address, or "Test mode" in Config (the installed app has no address bar)
const DEBUG_MODE = new URLSearchParams(location.search).get('debug') ?? (prefs.testMode ? 'capture' : null);
const DEBUG = DEBUG_MODE != null;

const a4 = () => Math.min(446, Math.max(415, Number(prefs.a4) || 440));
const prec = () => precisionAt(settings.precision, settings.instrument);
const isVoice = () => settings.instrument === 'voice';
const verb = () => (isVoice() ? 'sing' : 'play');
const idleStatus = () => (isVoice() ? 'Press Start, wait for “Sing now”, then sing.' : 'Press Start, wait for “Play now”, then play.');
const instName = (id) => instrumentInfo(id).name;

// ---------------------------------------------------------------- form
const form = $('optionsView');
const sel = (id) => $('o-' + id);

function fillSelect(el, options, value) {
  el.innerHTML = '';
  for (const o of options) {
    const opt = new Option(o.label, o.value);
    if (o.disabled) opt.disabled = true;
    el.add(opt);
  }
  el.value = String(value);
}

function syncForm() {
  const s = settings;
  const t = EXERCISE_TYPES[s.type];
  fillSelect(sel('instrument'), Object.keys(INSTRUMENTS).map((v) => ({ value: v, label: instName(v) })), s.instrument);
  syncInstrumentFields();
  fillSelect(sel('type'), typesForInstrument(s.instrument).map((v) => ({ value: v, label: typeLabel(v, s.instrument) })), s.type);
  $('f-mode').hidden = !t.tonality;
  sel('mode').value = s.mode;
  $('l-key').textContent = t.keyKind === 'start' ? 'Starting on' : t.keyKind === 'majorKey' ? 'In the key of' : 'Key';
  const keyField = t.keyKind === 'start' ? 'start' : 'key';
  fillSelect(sel('key'), keyListFor(s).map((k) => ({ value: k, label: pcName(parsePc(k)) })), s[keyField]);
  $('f-form').hidden = !(t.forms && s.mode === 'minor');
  sel('form').value = s.form;
  $('f-interval').hidden = !t.intervals;
  sel('interval').value = s.interval;
  fillSelect(sel('range'), rangesFor(s.instrument, s.type).map((r) => ({ value: r, label: RANGE_LABELS[r] + (isPlayable(s, { range: r }) ? '' : ' (too high)'), disabled: !isPlayable(s, { range: r }) && r !== s.range })), s.range);
  sel('octaveUp').checked = s.octaveUp;
  sel('octaveUp').disabled = !s.octaveUp && !isPlayable(s, { octaveUp: true });
  for (const k of ['repeatTop', 'hint', 'vibrato', 'metronome']) sel(k).checked = !!s[k];
  // singers always get vibrato-tolerant listening, and sing every note to its own syllable
  sel('vibrato').closest('label').hidden = isVoice();
  sel('slur').closest('.field').hidden = isVoice();
  $('slurNote').hidden = isVoice();
  $('f-solfege').hidden = !isVoice();
  $('f-solfegeLetters').hidden = !isVoice();
  sel('solfegeLetters').checked = !!s.solfegeLetters;
  fillSelect(sel('solfege'), Object.entries(SOLFEGE_SYSTEMS).map(([value, label]) => ({ value, label })), s.solfege);
  // notes per bow when the Practice page's "Slurred" switch is on
  const per = isBowed(s.instrument) ? 'to a bow' : 'to a slur';
  const slurOpts = t.slurs.length
    ? t.slurs.map((n, k) => ({ value: k === 0 ? 0 : n, label: `${n} notes ${per}${k === 0 ? ' (usual)' : ''}` }))
    : [{ value: 0, label: t.doubleStop ? 'Separate bows only' : 'Not slurred' }];
  fillSelect(sel('slur'), slurOpts, t.slurs.length && s.slur === t.slurs[0] ? 0 : s.slur);
  sel('slur').disabled = !t.slurs.length;
  sel('display').value = s.display;
  sel('clefMode').value = s.clefMode;
  sel('bpm').value = s.bpm;
  sel('precision').value = s.precision;
  $('precisionName').textContent = prec().name;
  sel('a4').value = a4();
  $('calInfo').textContent = describeCalibration(loadCalibration(s.instrument), instName(s.instrument));
  $('saveItemBtn').hidden = !editingId;
  $('addBtn').textContent = editingId ? 'Add as new' : 'Add to syllabus';
  renderRhythmBar();
  // name field: empty means "use the automatic name", shown as the placeholder
  const editing = editingId && list.find((x) => x.id === editingId);
  $('o-itemName').placeholder = autoName(s);
  if (document.activeElement !== $('o-itemName')) $('o-itemName').value = editing && !editing.autoName ? editing.name : '';
}

form.addEventListener('change', (e) => {
  const el = e.target;
  if (!el.name && el.id !== 'o-a4') return;
  if (el.id === 'o-a4') { prefs.a4 = Math.min(446, Math.max(415, Number(el.value) || 440)); savePrefs(); syncForm(); return; }
  let v = el.type === 'checkbox' ? el.checked : el.value;
  if (['slur', 'bpm', 'precision'].includes(el.name)) v = Number(v);
  if (GLOBAL_FIELDS.includes(el.name)) { setGlobal({ [el.name]: v }); return; }
  const next = { ...settings };
  if (el.name === 'key') next[EXERCISE_TYPES[settings.type].keyKind === 'start' ? 'start' : 'key'] = v;
  else next[el.name] = v;
  if (el.name === 'instrument') Object.assign(next, playableRange(next));
  setSettings(next);
});

/** After a change of instrument or range, keep a range that fits (a voice may not manage two octaves). */
function playableRange(s) {
  const n = normalise(s);
  if (isPlayable(n, {})) return {};
  for (const r of ['1', '6th', '2', '12th', '3']) {
    if (rangesFor(n.instrument, n.type).includes(r) && isPlayable(n, { range: r })) return { range: r };
    if (rangesFor(n.instrument, n.type).includes(r) && n.octaveUp && isPlayable(n, { range: r, octaveUp: false })) return { range: r, octaveUp: false };
  }
  return {};
}

// ---------------------------------------------------------------- voice and other instrument (device profiles)
const NOTE_OPTIONS = (() => {
  const out = [];
  for (let m = 21; m <= 108; m++) {
    const sh = spellMidi(m, 'sharp'), fl = spellMidi(m, 'flat');
    let label = noteName(sh, { octave: true });
    if (sh.a) label += ' / ' + noteName(fl, { octave: true });
    if (m === 60) label += ' (middle C)';
    out.push({ value: m, label });
  }
  return out;
})();

const TRANSPOSE_HINTS = {
  12: 'piccolo, glockenspiel, xylophone', 3: 'E♭ clarinet', 2: 'D trumpet', 0: 'concert pitch: flute, oboe, piano…',
  '-2': 'B♭: clarinet, trumpet, soprano sax', '-3': 'A: clarinet', '-5': 'G: alto flute', '-7': 'F: horn, cor anglais',
  '-9': 'E♭: alto sax, tenor horn', '-12': 'guitar, bass guitar, contrabassoon', '-14': 'B♭: tenor sax, bass clarinet, euphonium (treble clef)', '-21': 'E♭: baritone sax',
};
function tonesText(semis) {
  const t = Math.abs(semis) / 2;
  const whole = Math.floor(t), half = t - whole > 0;
  const num = whole ? `${whole}${half ? '½' : ''}` : '½';
  return `${num} tone${t > 1 ? 's' : ''}`;
}
const TRANSPOSE_OPTIONS = (() => {
  const out = [];
  for (let k = 12; k >= -24; k--) {
    const hint = TRANSPOSE_HINTS[k];
    const label = k === 0 ? 'None – sounds as written' : `Sounds ${tonesText(k)} ${k > 0 ? 'higher' : 'lower'} (${k > 0 ? '+' : '−'}${Math.abs(k)} semitone${Math.abs(k) === 1 ? '' : 's'})`;
    out.push({ value: k, label: hint ? `${label} – ${hint}` : label });
  }
  return out;
})();

function syncInstrumentFields() {
  const inst = settings.instrument;
  $('f-voice').hidden = inst !== 'voice';
  $('f-other').hidden = inst !== 'other';
  if (inst === 'voice') {
    const v = voiceSetup();
    const info = instrumentInfo('voice');
    const p = getProfile('voice');
    const range = `${noteName(spellMidi(v.low, 'sharp'), { octave: true })}–${noteName(spellMidi(v.high, 'sharp'), { octave: true })}`;
    const clef = `${v.type.clef} clef${info.clefAnnotation ? ', sung an octave lower than written' : ''}`;
    $('voiceInfo').textContent = v.measured
      ? `Your range: ${range} (measured ${new Date(v.date || Date.now()).toLocaleDateString()}). ${v.type.name} – ${clef}.`
      : `Range not measured yet – using a typical ${v.type.name.toLowerCase()} range (${range}), ${clef}. Measure your own range on the Tuner tab.`;
    const auto = v.measured ? `From my range (${classifyVoice(p.low, p.high).name})` : 'Mezzo-soprano (typical range, until measured)';
    fillSelect($('o-voiceType'), [{ value: '', label: auto }, ...VOICE_TYPES.map((t) => ({
      value: t.id, label: `${t.name} (${noteName(spellMidi(t.low, 'sharp'), { octave: true })}–${noteName(spellMidi(t.high, 'sharp'), { octave: true })})`,
    }))], p.override || '');
    $('measureVoiceBtn').textContent = v.measured ? 'Measure my range again' : 'Measure my range';
  }
  if (inst === 'other') {
    const p = getProfile('other');
    if (document.activeElement !== $('o-otherName')) $('o-otherName').value = p.name || '';
    // the highest note is always at least an octave above the lowest
    fillSelect($('o-otherLow'), NOTE_OPTIONS.filter((o) => o.value <= OTHER_LIMITS.highest - OTHER_LIMITS.minSpan), p.low);
    fillSelect($('o-otherHigh'), NOTE_OPTIONS.filter((o) => o.value >= p.low + OTHER_LIMITS.minSpan), p.high);
    fillSelect($('o-otherTranspose'), TRANSPOSE_OPTIONS, p.transpose);
    const autoClef = instrumentInfo('other').clef;
    fillSelect($('o-otherClef'), [
      { value: 'auto', label: `Automatic (${p.clef === 'auto' ? autoClef : 'from the range'})` },
      { value: 'treble', label: 'Treble' }, { value: 'alto', label: 'Alto' }, { value: 'tenor', label: 'Tenor' }, { value: 'bass', label: 'Bass' },
    ], p.clef || 'auto');
  }
}

/** A device profile changed: everything that depends on the instrument's range is rebuilt. */
function profileChanged() {
  // the other instrument's setup is part of the exercise: a syllabus item made for
  // a different setup is no longer the one being practised (its results stay apart)
  const other = settings.instrument === 'other';
  const next = other ? { ...settings, otherSetup: getProfile('other') } : settings;
  setSettings({ ...next, ...playableRange(next) }, { keepActive: !other });
  if (tunerPage) tunerPage.refresh(true);
  if (calWizard) calWizard.refresh();
  if (resultsPage) resultsPage.invalidate();
}

$('o-voiceType').addEventListener('change', () => { setProfile('voice', { override: $('o-voiceType').value }); profileChanged(); });
$('measureVoiceBtn').addEventListener('click', () => { setTab('tuner'); $('calCard').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
$('o-otherName').addEventListener('change', () => { setProfile('other', { name: $('o-otherName').value.trim().slice(0, 40) }); profileChanged(); });
$('o-otherLow').addEventListener('change', () => {
  const before = getProfile('other').high;
  const p = setProfile('other', { low: Number($('o-otherLow').value) }); // raises the highest note if needed
  $('otherMsg').textContent = p.high !== before ? 'The highest note was raised to keep it at least an octave above the lowest.' : '';
  profileChanged();
});
$('o-otherHigh').addEventListener('change', () => {
  $('otherMsg').textContent = '';
  setProfile('other', { high: Number($('o-otherHigh').value) });
  profileChanged();
});
$('o-otherTranspose').addEventListener('change', () => { setProfile('other', { transpose: Number($('o-otherTranspose').value) }); profileChanged(); });
$('o-otherClef').addEventListener('change', () => { setProfile('other', { clef: $('o-otherClef').value }); profileChanged(); });
sel('precision').addEventListener('input', () => { $('precisionName').textContent = precisionAt(sel('precision').value).name; });

/** Change global (practice/display/listening) options – they apply to every exercise. */
function setGlobal(patch) {
  if ('precision' in patch && resultsPage) resultsPage.invalidate();
  prefs.global = pickFields(normalise({ ...settings, ...patch }), GLOBAL_FIELDS);
  setSettings({ ...settings, ...prefs.global }, { keepActive: true });
}

function setSettings(next, { keepActive = false } = {}) {
  const before = settings;
  settings = normalise(next);
  // choosing a different scale (not just the instrument) ends practising a piece
  if (currentPiece && !keepActive && EXERCISE_FIELDS.some((f) => f !== 'instrument' && f !== 'otherSetup' && JSON.stringify(before[f]) !== JSON.stringify(settings[f]))) setPiece(null);
  // everything that reads the device's other instrument follows the exercise's setup
  if (settings.instrument === 'other') setProfile('other', settings.otherSetup);
  prefs.global = pickFields(settings, GLOBAL_FIELDS);
  if (!keepActive && activeId) {
    const item = list.find((x) => x.id === activeId);
    if (!item || !sameSettings(expandSettings(item.settings), settings)) { if (!editingId) activeId = null; }
  }
  prefs.settings = compactSettings(settings);
  prefs.activeId = activeId;
  savePrefs();
  syncForm();
  updateExercise();
  renderList();
}

// ---------------------------------------------------------------- exercise display
function updateExercise() {
  stopSession(true);
  stopPlayback();
  if (currentPiece) {
    const pe = pieceExercise(currentPiece, instrumentInfo(settings.instrument), pieceSettings());
    exercise = pe.exercise;
    seq = pe.seq;
    $('exTitle').textContent = `${instName(settings.instrument)}: ${exercise.title}`;
    syllables = syllablesFor(exercise);
    $('exOptions').textContent = ['Piece', exercise.keyName && `key ${exercise.keyName.replace(/#/, '♯').replace(/(^[A-G])b/, '$1♭')}`, exercise.meterText, `${exercise.bars} bar${exercise.bars === 1 ? '' : 's'}`, exercise.outside ? `${exercise.outside} note${exercise.outside === 1 ? '' : 's'} out of range` : ''].filter(Boolean).join(' · ');
    $('exOptions').hidden = false;
  } else {
    exercise = buildExercise(settings);
    seq = buildSequence(exercise);
    $('exTitle').textContent = `${instName(settings.instrument)}: ${exercise.title}`;
    syllables = syllablesFor(exercise);
    $('exOptions').textContent = describeOptions(settings);
    // the full score already shows the rhythm, long notes and slurs
    $('exOptions').hidden = settings.display === 'score';
  }
  section = currentPiece && exercise.ok ? clampSection((prefs.pieceSections || {})[currentPiece.id], seq.bars) : null;
  runSeq = currentPiece && exercise.ok ? sectionSequence(seq, section) : seq;
  choosing = null;
  showSection();
  $('pieceBar').hidden = !currentPiece;
  showPieceTempo();
  $('rhythmBar').hidden = !!currentPiece;
  $('exInvalid').hidden = exercise.ok;
  if (!exercise.ok) $('exInvalid').textContent = exercise.isPiece ? `This piece needs fixing before it can be practised – ${exercise.reason} (Edit piece).` : exercise.reason + ' Choose fewer octaves or a lower starting octave.';
  $('startBtn').disabled = !exercise.ok;
  $('playBtn').disabled = !exercise.ok;
  lastResult = null;
  $('summary').innerHTML = '';
  setStatus(idleStatus());
  meter.setCount(exercise.type.doubleStop ? 2 : 1);
  meter.clear();
  drawScore();
}

function drawScore() {
  const scoreEl = $('score');
  $('arrow').hidden = true;
  rendered = { arrowTargets: [] };
  if (!window.Vex) { scoreEl.textContent = ''; return; }
  try {
    // TV mode: drawn smaller, with tighter lines, so much more fits on the screen
    const look = { compact: isPhoneLandscape() || !!prefs.cast, scale: castScale(), syllables };
    if (exercise.isPiece) rendered = seq.events.length ? renderScore(scoreEl, exercise, seq, { clefMode: 'home', ...look }) : (scoreEl.innerHTML = '', { arrowTargets: [] });
    else if (settings.display === 'score') rendered = renderScore(scoreEl, exercise, seq, { clefMode: settings.clefMode, ...look });
    else if (settings.display === 'keysig') rendered = renderKeySignature(scoreEl, exercise);
    else scoreEl.innerHTML = '';
  } catch (err) {
    console.error(err);
    scoreEl.innerHTML = '<p class="notice error">Sorry – the score could not be drawn for this exercise.</p>';
  }
  if (lastResult) colourAll(lastResult);
  drawSectionMarks();
}

// ---------------------------------------------------------------- TV mode (the phone's screen cast to a TV)
// The music is drawn smaller so much more of it fits; Start and Play stay big (styles.css).
// the size is a percentage of the normal size, set with the slider next to 📺 TV
const CAST = { min: 25, max: 100, normal: 50 };
const castPct = () => Math.round(Math.min(CAST.max, Math.max(CAST.min, Number(prefs.castPct) || CAST.normal)));
const castScale = () => (prefs.cast ? castPct() / 100 : 1);
function applyCast() {
  document.body.classList.toggle('cast', !!prefs.cast);
  $('castBtn').setAttribute('aria-pressed', String(!!prefs.cast));
  $('castSizeBox').hidden = !prefs.cast;
  $('castSize').value = castPct();
  $('castSizeOut').textContent = `${castPct()}%`;
}
$('castBtn').addEventListener('click', () => {
  prefs.cast = !prefs.cast;
  savePrefs();
  applyCast();
  // TV mode always shows the music (it is the point of it)
  if (prefs.cast && !scoreShown()) { setGlobal({ display: 'score' }); return; }
  redrawKeepingColours();
});
// redrawn as the slider moves (a moment after it stops, so dragging stays smooth)
let castTimer = null;
$('castSize').addEventListener('input', () => {
  prefs.castPct = Number($('castSize').value);
  $('castSizeOut').textContent = `${castPct()}%`;
  clearTimeout(castTimer);
  castTimer = setTimeout(() => { savePrefs(); redrawKeepingColours(); }, 120);
});

function placeArrow(k) {
  arrowIndex = k;
  const a = $('arrow');
  const t = rendered.arrowTargets && rendered.arrowTargets[k];
  if (!t || !scoreShown()) { a.hidden = true; return; }
  a.hidden = false;
  a.style.left = `${t.x}px`;
  a.style.top = `${t.y}px`;
  followScroll(t);
}

/** Keep the current note visible: scroll the score box down (and across) as it is played. */
function followScroll(t) {
  const box = $('scoreWrap');
  if (box.scrollHeight <= box.clientHeight + 4 && box.scrollWidth <= box.clientWidth + 4) return;
  const wantTop = Math.max(0, t.y - 40 - box.clientHeight * 0.15);
  const visibleTop = box.scrollTop, visibleBottom = box.scrollTop + box.clientHeight;
  const top = (t.y - 40 < visibleTop || t.y + 120 > visibleBottom) ? wantTop : box.scrollTop;
  const left = (t.x < box.scrollLeft + 20 || t.x > box.scrollLeft + box.clientWidth - 20) ? Math.max(0, t.x - box.clientWidth / 3) : box.scrollLeft;
  if (top === box.scrollTop && left === box.scrollLeft) return;
  box.scrollTo({ top, left, behavior: 'smooth' });
  // some browsers/power-saving modes don't animate: make sure it gets there
  clearTimeout(followScroll.timer);
  followScroll.timer = setTimeout(() => {
    if (Math.abs(box.scrollTop - Math.min(top, box.scrollHeight - box.clientHeight)) > 2) box.scrollTop = top;
    if (Math.abs(box.scrollLeft - Math.min(left, box.scrollWidth - box.clientWidth)) > 2) box.scrollLeft = left;
  }, 400);
}

// Redraw only when the width changes: phone address bars collapsing fire
// height-only resizes, and a redraw would wipe the live note colours.
// Watching the score box itself also catches rotation and iPhone safe-area changes.
let resizeTimer = null;
let lastWidth = $('scoreWrap').clientWidth;
const onScoreBoxResize = () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const w = $('scoreWrap').clientWidth;
    if (!w || w === lastWidth || !scoreShown()) return;
    lastWidth = w;
    redrawKeepingColours();
  }, 200);
};
if (window.ResizeObserver) new ResizeObserver(onScoreBoxResize).observe($('scoreWrap'));
else window.addEventListener('resize', onScoreBoxResize);

/** Redraw the score but keep live note colours and the arrow (theme change, resize). */
function redrawKeepingColours() {
  const coloured = rendered.arrowTargets.map((t) => (t && t.el ? [...t.el.classList].find((c) => c.startsWith('n-')) : null));
  drawScore();
  coloured.forEach((c, k) => { if (c) markNote(rendered.arrowTargets, k, c); });
  if (session || player.playing) placeArrow(arrowIndex);
}

// ---------------------------------------------------------------- practice runs
function setStatus(text, strong = false) {
  const st = $('status');
  st.textContent = text;
  st.style.fontWeight = strong ? '700' : '';
  st.style.color = strong ? 'var(--accent)' : '';
}

/** Note name, with its sol-fa syllable when singing ("G4 · Sol"). */
function labelNote(n, octave = true) {
  const name = noteName(n, { octave });
  return syllables ? `${name} · ${syllables(n)}` : name;
}

/** Name on the tuner gauge: when singing, the syllable – with the letter name if that option is on. */
function gaugeNote(n) {
  if (!syllables) return noteName(n, { octave: true });
  return settings.solfegeLetters ? `${syllables(n)} · ${noteName(n, { octave: true })}` : syllables(n);
}

/** The name of the note being played; `k` is the note it was matched to (in the run), for its spelling. */
function liveNoteName(midiSounding, k = null) {
  const written = Math.round(midiSounding) - exercise.info.transpose;
  const ev = (k != null && runSeq && runSeq.events[k]) || seq.events[arrowIndex];
  if (ev) {
    const k = ev.writtenMidis.indexOf(written);
    if (k >= 0) return gaugeNote(ev.notes[k]);
  }
  return gaugeNote(spellMidi(written, exercise.fifths < 0 ? 'flat' : 'sharp'));
}

function hintText() {
  if (!settings.hint || scoreShown()) return '';
  const ev = seq.events[arrowIndex];
  if (!ev) return '';
  if (syllables) return `Next: ${syllables(ev.notes[0])}${settings.solfegeLetters ? ` (${noteName(ev.notes[0])})` : ''}`;
  return `Next: ${ev.notes.map((n) => noteName(n)).join(' + ')}`;
}

function colourNote(k, cents) {
  const p = prec();
  const score = cents.some((c) => c == null) ? 0 : Math.min(...cents.map((c) => linearScore(c, p.fullCents, p.zeroCents)));
  markNote(rendered.arrowTargets, k, scoreClass(score));
}

/** After the analysis: every note coloured by its final result (replacing the live colours). */
function colourAll(result) {
  rendered.arrowTargets.forEach((_, k) => markNote(rendered.arrowTargets, k, null));
  for (const r of result.perNote) markNote(rendered.arrowTargets, toFull(r.event), r.status === 'missing' ? 'n-missing' : scoreClass(r.intonation));
}

function synthOptions() {
  const v = (id) => $(id) && $(id).value;
  const list2 = (s) => String(s || '').split(',').map((x) => parseInt(x, 10)).filter((x) => !isNaN(x));
  const extraAfter = list2(v('d-extra'));
  const sd = Number(v('d-detune')) || 0;
  return {
    bpm: Number(v('d-bpm')) || 72,
    detuneSd: sd,
    jitter: (Number(v('d-jitter')) || 0) / 100,
    missing: list2(v('d-missing')),
    extras: extraAfter.map((i) => ({ after: i, midi: (seq.events[i] ? seq.events[i].midis[0] : 60) + 1 })),
    seed: Math.floor(Math.random() * 1e6),
    monitor: !!($('d-monitor') && $('d-monitor').checked),
    // a sung performance: a consonant before each note and a scoop up into it
    sung: isVoice() ? true : null,
    vibratoCents: isVoice() ? Math.max(Number(v('d-vibrato')) || 0, 30) : Number(v('d-vibrato')) || 0,
  };
}

async function startSession() {
  if (!exercise.ok) return;
  stopPlayback();
  stopSession(true);
  $('micError').hidden = true;
  $('summary').innerHTML = '';
  lastResult = null;
  rendered.arrowTargets.forEach((_, k) => markNote(rendered.arrowTargets, k, null));
  const useSynth = DEBUG && $('d-use') && $('d-use').checked;
  const p = prec();
  const s = new PracticeSession({
    engine, exercise, seq: runSeq, settings: runSettings(), a4: a4(), prec: p,
    targetBpm: currentPiece ? pieceTarget() : null,
    synth: useSynth ? synthOptions() : null,
    capture: DEBUG && $('d-capture') && $('d-capture').checked,
    calibration: loadCalibration(settings.instrument),
    on: {
      state: (st, extra) => {
        if (st === 'starting') setStatus('Starting the microphone…');
        if (st === 'calibrating') setStatus('Listening to the room – stay quiet for a moment…');
        if (st === 'countin') setStatus(`Count-in… ${extra}`, true);
        if (st === 'listening') setStatus(isVoice() ? 'Sing now' : 'Play now', true);
      },
      pitch: (pv) => {
        if (!pv) { meter.clear(hintText()); return; }
        if (pv.pair) {
          pv.pair.forEach((c, i) => meter.setBar(i, c, p));
          meter.setReadout(pv.event.notes.map((n) => noteName(n)).join(' + '), pv.pair.map((c) => (c == null ? '–' : fmtCents(c).replace(' cents', ''))).join(' / ') + ' cents', hintText());
          return;
        }
        // measured from the note that should be played (unless it is a semitone or more away: a wrong note)
        const evs = runSeq ? runSeq.events : [];
        const at = (i) => (evs[i] ? evs[i].midis : []);
        const tg = liveTarget(pv.midi, at(pv.event), [...at(pv.event - 1), ...at(pv.event + 1)]);
        // its spelling from the note it belongs to (this one, or the one either side)
        const k = [pv.event, pv.event - 1, pv.event + 1].find((i) => at(i).includes(tg.midi));
        meter.setBar(0, tg.cents, p);
        meter.setReadout(liveNoteName(tg.midi, k ?? pv.event), fmtCents(tg.cents), hintText());
      },
      arrow: (k) => placeArrow(toFull(k)),
      rest: (beat) => restArrow(beat), // between notes: along the rest, in time
      noteDone: (k, cents) => colourNote(toFull(k), cents),
      done: (result) => finishSession(result),
    },
  });
  session = s;
  $('startBtn').textContent = 'Stop';
  try {
    await s.start();
  } catch (e) {
    session = null;
    $('startBtn').textContent = 'Start';
    setStatus('');
    $('micError').textContent = e instanceof MicError ? e.message : 'Could not start listening: ' + (e && e.message);
    $('micError').hidden = false;
  }
}

// ---------------------------------------------------------------- keeping the data (browser storage)
// Browsers may clear a site's data (Safari: after 7 days without opening it); asking
// them to keep it for good is up to the browser, so Config says what it decided.
const KEEP_TEXT = {
  kept: '✓ This browser has agreed to keep your syllabus, results and pieces until you delete them yourself. Exporting a copy now and then is still a good idea.',
  'may-clear': 'This browser may delete your syllabus, results and pieces if the device runs short of space – and Safari deletes them after 7 days without opening the app. Installing the app (⬇ at the top) makes them safer. Export everything now and then to keep a copy.',
  unknown: 'Export everything now and then to keep a copy: this browser does not say whether it will keep your data.',
};
async function showKeep(state) {
  const s = state || await storageState();
  $('keepInfo').textContent = KEEP_TEXT[s];
  $('keepBtn').hidden = s !== 'may-clear';
}
let keepAsked = false;
/** Ask (once a session) for the data to be kept – after something worth keeping was saved. */
function askKeepOnce() {
  if (keepAsked) return;
  keepAsked = true;
  askToKeep().then(showKeep);
}
$('keepBtn').addEventListener('click', async () => {
  const s = await askToKeep();
  showKeep(s);
  if (s !== 'kept') $('keepInfo').textContent += ' The browser said no for now – browsers decide this themselves, often once the app is installed or used regularly.';
});

function finishSession(result) {
  const finished = session;
  session = null;
  $('startBtn').textContent = 'Start';
  // a run that ended by itself: ignore a late tap on Stop (it would start a new run)
  const auto = finished && finished.log && finished.log.endReason && finished.log.endReason !== 'Stop pressed';
  if (auto) {
    const b = $('startBtn');
    b.disabled = true;
    clearTimeout(finishSession.timer);
    finishSession.timer = setTimeout(() => { b.disabled = !exercise || !exercise.ok; }, 1000);
  }
  $('arrow').hidden = true;
  meter.clear();
  offerCapture(finished, result);
  if (!result) { setStatus('Stopped.'); return; }
  const played = result.perNote.some((r) => r.status !== 'missing');
  if (!played) { setStatus(`No notes were heard. Check the microphone and ${verb()} a little louder, or move closer.`); return; }
  setStatus(`Finished – score ${Math.round(result.total)} / 100.`);
  lastResult = result;
  if (currentPiece && pieceBeat().unit !== 1) result.beat = { unit: pieceBeat().unit, sign: pieceBeat().sign }; // the tempo note counts dotted crotchets
  renderSummary($('summary'), { result, seq: runSeq, prec: prec(), settings: runSettings(), details: DEBUG, labels: syllables ? runSeq.events.map((ev) => ev.notes.map((n) => labelNote(n)).join(' + ')) : null });
  colourAll(result);
  showSummary();
  const item = activeId && list.find((x) => x.id === activeId);
  if (item && !exercise.isPiece && sameSettings(expandSettings(item.settings), settings)) {
    const run = makeRun(result, seq, settings.rhythm, Date.now(), (n) => labelNote(n), scoresAtLevels(result, undefined, (lv) => precisionAt(lv, settings.instrument)));
    run.level = settings.precision;
    // notes per bow, 0 = separate bows; the voice and other instruments say it in a word
    run.slurred = isVoice() ? 'sung' : slurGroup(settings) || (isBowed(settings.instrument) ? 0 : 'detached');
    run.vib = !!settings.vibrato;
    run.met = !!settings.metronome;
    recordRun(results, item.id, run);
    const saved = saveResults(results);
    renderList();
    if (resultsPage) resultsPage.invalidate();
    setStatus(`Finished – score ${Math.round(result.total)} / 100. ${saved ? `Saved to the results for “${item.name}”.` : NOT_SAVED}`);
    if (saved) askKeepOnce();
  }
  // a piece: every run is kept (with the bars played), note by note across the whole piece
  if (exercise.isPiece && currentPiece) {
    const run = makeRun(result, runSeq, null, Date.now(), (n) => labelNote(n), scoresAtLevels(result, undefined, (lv) => precisionAt(lv, settings.instrument)));
    run.labels = pieceNoteLabels(seq);
    run.pc = 1;
    run.sec = section ? [section.from + 1, section.to + 1] : null;
    // the tempo practised at, the written tempo, the tempo played and what playing slower cost
    run.tempo = pieceTempo();
    if (pieceTarget()) {
      run.tbpm = pieceTarget();
      if (result.playedBpm) run.pbpm = Math.round(result.playedBpm);
      if (result.tempoFactor < 1) run.tf = Math.round(result.tempoFactor * 1000) / 1000;
    }
    run.level = settings.precision;
    run.vib = !!settings.vibrato;
    run.met = !!settings.metronome;
    showRunBars(run);
    recordRun(results, 'piece:' + currentPiece.id, run);
    const saved = saveResults(results);
    if (resultsPage) resultsPage.invalidate();
    setStatus(`Finished – score ${Math.round(result.total)} / 100${section ? ` for bars ${section.from + 1}–${section.to + 1}` : ''}. ${saved ? `Saved to the results for “${currentPiece.name}”.` : NOT_SAVED}`);
    if (saved) askKeepOnce();
  }
}

/** A piece: this run's overall, intonation and timing, bar by bar, under the scores. */
function showRunBars(run) {
  try {
    const html = pieceRunCharts({ run, prec: precisionAt(settings.precision, settings.instrument), palette: chartPalette(), scale: readPalette(), width: Math.max(320, Math.min(900, $('summary').clientWidth || 760)) });
    const totals = $('summary').querySelector('.totals');
    if (html) (totals || $('summary')).insertAdjacentHTML(totals ? 'afterend' : 'beforeend', html);
  } catch (e) { console.error(e); }
}

const NOT_SAVED = 'It could not be saved: this browser’s storage is full or blocked. Export everything (Config) to keep a copy.';

function stopSession(silent = false) {
  if (!session) return;
  const s = session;
  session = null;
  if (silent) { s.abort(); $('startBtn').textContent = 'Start'; setStatus(idleStatus()); meter.clear(); }
  else s.stop();
}

// ---------------------------------------------------------------- play the exercise
function stopPlayback() {
  if (!player.playing) return;
  player.stop();
  releaseAwake('play');
  $('playBtn').textContent = '▶ Play';
  $('arrow').hidden = true;
  meter.clear();
  setStatus(idleStatus());
}

$('playBtn').addEventListener('click', async () => {
  setMore(false);
  if (player.playing) { stopPlayback(); return; }
  if (!exercise.ok) return;
  stopSession(true);
  player.prime(); // must happen inside the tap (iOS)
  holdAwake('play'); // keep the screen on while it plays
  hideTabBar();
  $('playBtn').textContent = '■ Stop';
  setStatus('Preparing the sound…');
  await new Promise((r) => setTimeout(r, 30)); // let the message show before the sound is rendered
  try {
    const playing = player.play(runSeq, {
      bpm: runSettings().bpm,
      a4: a4(),
      instrument: settings.instrument,
      onEvent: (k) => {
        placeArrow(toFull(k));
        const ev = runSeq.events[k];
        meter.setReadout(ev.notes.map((n) => gaugeNote(n)).join(' + '), '', '');
      },
      onBeat: (b) => restArrow(b),
      onEnd: () => { releaseAwake('play'); $('playBtn').textContent = '▶ Play'; $('arrow').hidden = true; meter.clear(); setStatus('Now you try: press Start.'); },
    });
    await playing;
    const bpm = tempoText(runSettings().bpm);
    if (player.playing) setStatus(isVoice() ? `Playing the exercise at ${bpm}…` : `Playing the exercise at ${bpm} on the ${/^[A-Z][a-z ]*$/.test(instName(settings.instrument)) ? instName(settings.instrument).toLowerCase() : instName(settings.instrument)}…`);
  } catch (e) {
    releaseAwake('play');
    $('playBtn').textContent = '▶ Play';
    setStatus('Could not play: ' + (e && e.message));
  }
});

$('startBtn').addEventListener('click', () => {
  setMore(false);
  if (session) { const s = session; s.stop(); }
  else { engine.unlock(DEBUG && $('d-use') && $('d-use').checked ? 'playback' : 'play-and-record'); startSession(); hideTabBar(); }
});

// ---------------------------------------------------------------- practising a piece (Pieces tab)
/** Settings for a piece: the global options, with the piece's key for sol-fa. */
function pieceSettings() {
  const P = currentPiece && /^([A-G][#b]?)(m?)/.exec((pieceKeyName(currentPiece) || 'C'));
  return { ...settings, key: P ? P[1] : 'C', mode: P && P[2] ? 'minor' : 'major' };
}
function pieceKeyName(p) {
  const m = /^\s*K:\s*([A-G][#b]?)(m(?:in(?:or)?)?)?(?![a-z])/im.exec(p.text || '');
  return m ? m[1] + (m[2] ? 'm' : '') : null;
}

function setPiece(p) {
  currentPiece = p;
  prefs.pieceId = p ? p.id : null;
  savePrefs();
}

/** Open a piece on the Practice page, at the tempo written in it. */
function practisePiece(p) {
  if (fingering) { fingering = false; showFingering(); }
  setPiece(p);
  activeId = null;
  editingId = null;
  prefs.activeId = null;
  // its own tempo (kept per piece) – the scales' tempo in Config stays as it is
  setSettings({ ...settings }, { keepActive: true });
  setTab('practice');
}

$('pieceExitBtn').addEventListener('click', () => {
  if (fingering) { fingering = false; showFingering(); }
  setPiece(null);
  updateExercise();
  renderList();
});
$('pieceEditBtn').addEventListener('click', () => {
  const p = currentPiece && loadPieces().find((x) => x.id === currentPiece.id);
  setTab('pieces');
  if (p) piecesPage.edit(p);
});

// ---------------------------------------------------------------- a piece's tempo
// The tempo written in the piece (its Q: line) is how fast it should go. The tempo it is
// practised at is set on the Practice page and kept for each piece; the tempo in Config
// is for scales. Playing slower than written costs a little of the score (scoring.js).
const PIECE_BPM = { min: 20, max: 300, none: 80 };
const clampBpm = (v) => Math.round(Math.min(PIECE_BPM.max, Math.max(PIECE_BPM.min, Number(v) || PIECE_BPM.none)));
/** The piece's written tempo, or null if none is written. */
function pieceTarget() { return exercise && exercise.isPiece && exercise.tempo ? exercise.tempo : null; }
/** The tempo the piece is practised at: as set for it, else its written tempo. */
function pieceTempo() {
  if (!currentPiece) return settings.bpm;
  return clampBpm((prefs.pieceTempos || {})[currentPiece.id] || pieceTarget() || PIECE_BPM.none);
}
/** The beat a piece's tempo is shown in (dotted crotchets in 6/8); tempos are kept in crotchets. */
function pieceBeat() { return exercise && exercise.isPiece && exercise.beat ? exercise.beat : { unit: 1, sign: '♩' }; }
/** A tempo in crotchets, as the beat of the piece: "♩. = 100". */
function tempoText(bpm) { const b = currentPiece ? pieceBeat() : { unit: 1, sign: '♩' }; return `${b.sign} = ${Math.round(bpm / b.unit)}`; }
/** What a run or Play uses: a piece goes at its own practice tempo. */
function runSettings() { return currentPiece ? { ...settings, bpm: pieceTempo() } : settings; }

function setPieceTempo(bpm) {
  if (!currentPiece) return;
  const v = clampBpm(bpm);
  prefs.pieceTempos = prefs.pieceTempos || {};
  // at the written tempo nothing is kept, so it follows the piece if its tempo is edited
  if (v === pieceTarget()) delete prefs.pieceTempos[currentPiece.id]; else prefs.pieceTempos[currentPiece.id] = v;
  savePrefs();
  stopSession(true);
  stopPlayback();
  showPieceTempo();
}

/** − and +: to the next 5% of the written tempo (or 4 beats a minute when none is written). */
function stepPieceTempo(dir) {
  const t = pieceTarget(), bpm = pieceTempo(), u = pieceBeat().unit;
  if (!t) { setPieceTempo((Math.round(bpm / u) + 4 * dir) * u); return; }
  // the steps are whole beats a minute, as shown
  const shown = Math.round(bpm / u);
  const marks = Array.from({ length: 60 }, (_, k) => Math.round((t / u) * (k + 1) * 0.05)).filter((v) => v * u >= PIECE_BPM.min && v * u <= PIECE_BPM.max);
  const next = dir > 0 ? marks.find((v) => v > shown) : marks.slice().reverse().find((v) => v < shown);
  setPieceTempo(next != null ? next * u : bpm + dir * u);
}

function showPieceTempo() {
  const box = $('pieceTempo');
  box.hidden = !(currentPiece && exercise && exercise.ok);
  if (box.hidden) return;
  const bpm = pieceTempo(), t = pieceTarget(), b = pieceBeat();
  $('pieceBeatSign').textContent = b.sign;
  $('pieceBpm').title = `The tempo for practising this piece (Play, the metronome and listening), in ${b.unit === 1 ? 'crotchets' : 'dotted crotchets – the beat in this time signature –'} a minute`;
  if (document.activeElement !== $('pieceBpm')) $('pieceBpm').value = Math.round(bpm / b.unit);
  $('pieceTempoPct').textContent = t ? `${Math.round((bpm / t) * 100)}% of ${tempoText(t)}` : 'no tempo written – add one in Edit piece';
  $('pieceTempoReset').hidden = !t || bpm === t;
}
$('pieceSlower').addEventListener('click', () => stepPieceTempo(-1));
$('pieceFaster').addEventListener('click', () => stepPieceTempo(1));
$('pieceBpm').addEventListener('change', () => setPieceTempo((Number($('pieceBpm').value) || 0) * pieceBeat().unit));
$('pieceTempoReset').addEventListener('click', () => setPieceTempo(pieceTarget()));

/** Pieces on the Results page and in the PDF, next to the syllabus exercises. */
function pieceItems() {
  return loadPieces().map((p) => ({ id: 'piece:' + p.id, name: `Piece: ${p.name}`, piece: true, pieceText: p.text, settings: { instrument: settings.instrument } }));
}
/** A piece was deleted on the Pieces tab: its results and chosen bars go too. */
function pieceDeleted(id) {
  if (results['piece:' + id]) { delete results['piece:' + id]; saveResults(results); if (resultsPage) resultsPage.invalidate(); }
  if (prefs.pieceSections) { delete prefs.pieceSections[id]; savePrefs(); }
  if (prefs.pieceTempos) { delete prefs.pieceTempos[id]; savePrefs(); }
  if (currentPiece && currentPiece.id === id) { setPiece(null); updateExercise(); }
}

// ---------------------------------------------------------------- a section of a piece (some bars)
// "✂ Choose bars", then drag across bars on the score, or tap the first bar and then the last.
// Play, the run and its score are then for those bars only; the results keep which bars were played.

function setSection(sec) {
  const want = currentPiece ? clampSection(sec, seq.bars) : null;
  if (want && !sectionSequence(seq, want).events.length) {
    // only rests: nothing to play or listen for
    showSection();
    drawSectionMarks();
    $('sectionLabel').textContent = `Bars ${want.from + 1}–${want.to + 1} are only rests – choose bars with notes`;
    return;
  }
  section = want;
  prefs.pieceSections = prefs.pieceSections || {};
  if (currentPiece) { if (section) prefs.pieceSections[currentPiece.id] = section; else delete prefs.pieceSections[currentPiece.id]; }
  savePrefs();
  stopSession(true);
  stopPlayback();
  runSeq = currentPiece ? sectionSequence(seq, section) : seq;
  lastResult = null;
  $('summary').innerHTML = '';
  rendered.arrowTargets.forEach((_, k) => markNote(rendered.arrowTargets, k, null));
  showSection();
  drawSectionMarks();
  setStatus(idleStatus());
}

function showSection() {
  const on = !!choosing;
  $('sectionBtn').setAttribute('aria-pressed', String(on));
  $('sectionBtn').textContent = on ? '✓ Done' : '✂ Choose bars';
  $('sectionAllBtn').hidden = !section || on;
  $('sectionLabel').textContent = on
    ? (choosing.first != null ? `From bar ${choosing.first + 1} – now tap the last bar (scroll to it if needed)` : 'Drag across the bars, or tap the first bar')
    : section ? `Bars ${section.from + 1}–${section.to + 1}` : '';
  $('score').classList.toggle('choosing', on);
  // landscape phones: the piece's buttons are in the closed drop-down, so say what to do in the bar
  if (on && isPhoneLandscape()) setStatus($('sectionLabel').textContent, true);
}

/** Shade the chosen bars (or, while choosing, the bars being picked). */
function drawSectionMarks() {
  const el = $('sectionMarks');
  el.innerHTML = '';
  const boxes = rendered.barBoxes || [];
  let from = null, to = null, pending = false;
  if (choosing && choosing.dragFrom != null) { from = Math.min(choosing.dragFrom, choosing.dragTo); to = Math.max(choosing.dragFrom, choosing.dragTo); }
  else if (choosing && choosing.first != null) { from = to = choosing.first; pending = true; }
  else if (section) { from = section.from; to = section.to; }
  if (from == null || !exercise || !exercise.isPiece) return;
  // one shaded strip per line of music
  const rows = new Map();
  for (let b = from; b <= to; b++) {
    const bx = boxes[b];
    if (!bx) continue;
    const r = rows.get(bx.line);
    if (!r) rows.set(bx.line, { ...bx }); else { r.x0 = Math.min(r.x0, bx.x0); r.x1 = Math.max(r.x1, bx.x1); }
  }
  for (const r of rows.values()) {
    const d = document.createElement('div');
    if (pending) d.className = 'pending';
    Object.assign(d.style, { left: `${r.x0}px`, top: `${r.y0}px`, width: `${r.x1 - r.x0}px`, height: `${r.y1 - r.y0}px` });
    el.appendChild(d);
  }
}

/** The bar under a point on the score (the nearest bar on the nearest line). */
function barAt(clientX, clientY) {
  const rect = $('score').getBoundingClientRect();
  const x = clientX - rect.left, y = clientY - rect.top;
  const boxes = (rendered.barBoxes || []).map((b, i) => (b ? { ...b, i } : null)).filter(Boolean);
  if (!boxes.length) return null;
  const dy = (b) => (y < b.y0 ? b.y0 - y : y > b.y1 ? y - b.y1 : 0);
  const best = Math.min(...boxes.map(dy));
  const row = boxes.filter((b) => dy(b) === best);
  const dx = (b) => (x < b.x0 ? b.x0 - x : x > b.x1 ? x - b.x1 : 0);
  return row.reduce((a, b) => (dx(b) < dx(a) ? b : a)).i;
}

$('sectionBtn').addEventListener('click', () => {
  if (choosing) { choosing = null; showSection(); drawSectionMarks(); setStatus(idleStatus()); return; }
  if (!exercise.ok || !exercise.isPiece || seq.bars < 2) return;
  stopSession(true);
  stopPlayback();
  setMore(false); // the music must be free to drag across
  if (fingering) { fingering = false; showFingering(); }
  choosing = { first: null, dragFrom: null, dragTo: null };
  showSection();
  drawSectionMarks();
});
$('sectionAllBtn').addEventListener('click', () => setSection(null));

{
  const score = $('score');
  let down = null; // { bar, moved }
  score.addEventListener('pointerdown', (e) => {
    if (!choosing) return;
    const b = barAt(e.clientX, e.clientY);
    if (b == null) return;
    e.preventDefault();
    down = { bar: b, moved: false };
    try { score.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  score.addEventListener('pointermove', (e) => {
    if (!choosing || !down) return;
    // dragging near the top or bottom of the score box scrolls it, to reach bars further on
    const wrap = $('scoreWrap'), wr = wrap.getBoundingClientRect();
    if (e.clientY > wr.bottom - 30) wrap.scrollTop += 14; else if (e.clientY < wr.top + 30) wrap.scrollTop -= 14;
    const b = barAt(e.clientX, e.clientY);
    if (b == null || (b === down.bar && !down.moved)) return;
    down.moved = true;
    choosing.dragFrom = down.bar;
    choosing.dragTo = b;
    $('sectionLabel').textContent = `Bars ${Math.min(down.bar, b) + 1}–${Math.max(down.bar, b) + 1}`;
    drawSectionMarks();
  });
  score.addEventListener('pointerup', () => {
    if (!choosing || !down) return;
    const d = down;
    down = null;
    if (d.moved) { const a = choosing.dragFrom, b = choosing.dragTo; choosing = null; setSection({ from: a, to: b }); return; }
    // a tap: the first bar, then the last (tapping the same bar twice practises just that bar)
    if (choosing.first == null) { choosing.first = d.bar; showSection(); drawSectionMarks(); return; }
    const a = choosing.first;
    choosing = null;
    setSection({ from: a, to: d.bar });
  });
  score.addEventListener('pointercancel', () => { down = null; });
}

// ---------------------------------------------------------------- fingering and position changes (tap a note)
// "✏ Fingering", then tap a note: choose its finger (0–4), remove it, or add/remove a position-change
// line before it. The change is written into the piece's text (!2!, !shift!) and saved straight away.
let fingering = false;
const FINGER_HINT = 'Tap a note to set its fingering or a position change – then ✓ Done';

function showFingering() {
  $('fingerBtn').setAttribute('aria-pressed', String(fingering));
  $('fingerBtn').textContent = fingering ? '✓ Done' : '✏ Fingering';
  $('score').classList.toggle('fingering', fingering);
  if (!fingering) closeFingerPop();
}
$('fingerBtn').addEventListener('click', () => {
  if (fingering) { fingering = false; showFingering(); setStatus(idleStatus()); return; }
  if (!exercise.ok || !exercise.isPiece) return;
  stopSession(true);
  stopPlayback();
  if (choosing) { choosing = null; showSection(); drawSectionMarks(); }
  fingering = true;
  showFingering();
  setMore(false); // the music must be free to tap
  setStatus(FINGER_HINT, true);
});

/** The note under a tap: the nearest note head (in a double stop, the nearer of its two notes). */
function noteAtPoint(clientX, clientY) {
  const rect = $('score').getBoundingClientRect();
  const x = clientX - rect.left, y = clientY - rect.top;
  let best = null;
  (rendered.glyphTargets || []).forEach((t, gi) => {
    const g = seq.glyphs[gi];
    if (!t || !t.ys || !g || g.kind !== 'note') return;
    t.ys.forEach((ny, k) => {
      const d = Math.hypot(x - t.x, (y - ny) * 0.8);
      if (!best || d < best.d) best = { d, gi, k };
    });
  });
  return best && best.d < 44 ? best : null;
}

function closeFingerPop() { $('fingerPop').hidden = true; }

function openFingerPop({ gi, k }) {
  const g = seq.glyphs[gi], t = rendered.glyphTargets[gi];
  const n = g.notes[k];
  const pop = $('fingerPop');
  const cur = n.f ?? null;
  pop.innerHTML = `<div class="fp-title">${esc(noteName(n, { octave: true }))}${g.notes.length > 1 ? ` <span class="muted small">(${k === g.notes.length - 1 ? 'upper' : 'lower'} note of the double stop)</span>` : ''}</div>
    <div class="fp-row" role="group" aria-label="Finger">${[0, 1, 2, 3, 4].map((f) => `<button type="button" class="btn${cur === f ? ' on' : ''}" data-f="${f}" aria-pressed="${cur === f}" title="${f === 0 ? 'Open string' : `Finger ${f}`}">${f}</button>`).join('')}
      <button type="button" class="btn" data-f="none" ${cur == null ? 'disabled' : ''} title="Remove the fingering" aria-label="Remove the fingering">✕</button></div>
    <div class="fp-row"><button type="button" class="btn${g.shift ? ' on' : ''}" data-shift="1" aria-pressed="${!!g.shift}">／ Position change before this note</button></div>`;
  pop.hidden = false;
  // placed on the screen (not inside the scrolling score box, which may be short): above the
  // note if there's room, otherwise below it, kept within the window
  const rect = $('score').getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  const x = rect.left + t.x, top = rect.top + t.y, bottom = rect.top + Math.max(...t.ys) + 22;
  pop.style.left = `${Math.max(8, Math.min(x - w / 2, innerWidth - w - 8))}px`;
  pop.style.top = `${top - h - 4 >= 8 ? top - h - 4 : Math.min(bottom, innerHeight - h - 8)}px`;
  pop.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const where = { line: g.srcLine, col: g.srcCol };
    const text = b.dataset.shift ? setShift(currentPiece.text, where, !g.shift)
      : setFingering(currentPiece.text, where, n, b.dataset.f === 'none' ? null : Number(b.dataset.f));
    closeFingerPop();
    if (text !== currentPiece.text) savePieceText(text);
  };
  const first = pop.querySelector('button.on') || pop.querySelector('button');
  if (first) first.focus({ preventScroll: true });
}

/** Save the open piece's new text and redraw it (fingering mode stays on). */
function savePieceText(text) {
  const pieces = loadPieces();
  const i = pieces.findIndex((p) => p.id === currentPiece.id);
  if (i < 0) return;
  pieces[i] = { ...pieces[i], text, updated: Date.now() };
  if (!savePieces(pieces)) { setStatus(NOT_SAVED); return; }
  setPiece(pieces[i]);
  updateExercise();
  renderNav();
  showFingering();
  setStatus('Saved. Tap another note, or ✓ Done.', true);
}

$('score').addEventListener('click', (e) => {
  if (!fingering || choosing) return;
  const hit = noteAtPoint(e.clientX, e.clientY);
  if (hit) openFingerPop(hit); else closeFingerPop();
});
document.addEventListener('pointerdown', (e) => {
  if ($('fingerPop').hidden) return;
  if (!$('fingerPop').contains(e.target) && !$('score').contains(e.target)) closeFingerPop();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('fingerPop').hidden) closeFingerPop(); });
// it's fixed to the screen, so scrolling the music (or the page) would leave it behind
$('scoreWrap').addEventListener('scroll', () => { if (!$('fingerPop').hidden) closeFingerPop(); }, { passive: true });
window.addEventListener('scroll', () => { if (!$('fingerPop').hidden) closeFingerPop(); }, { passive: true });

/** During Play: over a rest the arrow moves along it in time (a rest has no note of its own to point at). */
function restArrow(beat) {
  const tl = runSeq && runSeq.timeline;
  if (!tl || !tl.length || !scoreShown()) return;
  let k = -1;
  for (let i = 0; i < tl.length && tl[i].beat <= beat + 1e-6; i++) k = i;
  if (k < 0 || tl[k].kind !== 'rest') return;
  const r = tl[k];
  const t = rendered.glyphTargets && rendered.glyphTargets[r.gi];
  if (!t) return;
  const frac = Math.max(0, Math.min(1, (beat - r.beat) / (r.beats || 1)));
  const next = tl[k + 1] && rendered.glyphTargets[tl[k + 1].gi];
  // towards the next note or rest on the same line, else towards the end of the line
  const toX = next && next.line === t.line ? t.x + (next.x - t.x) * 0.8 : t.x + Math.max(0, t.staveEnd - t.x) * 0.5;
  const a = $('arrow');
  a.hidden = false;
  a.style.left = `${t.x + (toX - t.x) * frac}px`;
  a.style.top = `${t.y}px`;
  followScroll(t);
}


// ---------------------------------------------------------------- practice list
function sparkline(hist) {
  if (!hist || hist.length < 2) return '';
  const w = 60, h = 16;
  const pts = hist.map((x, i) => `${(i / (hist.length - 1)) * w},${h - (x.t / 100) * h}`).join(' ');
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function autoName(s) {
  const ex = buildExercise(s);
  const extra = shortOptions(s);
  return `${ex.info.name}: ${ex.title}${extra ? ' – ' + extra : ''}`;
}

function renderList() {
  renderNav();
  const ul = $('listItems');
  ul.innerHTML = '';
  $('listEmpty').hidden = list.length > 0;
  list.forEach((item, idx) => {
    const li = document.createElement('li');
    li.className = 'item' + (item.id === activeId ? ' active' : '');
    li.tabIndex = 0;
    const st = cardStats(results, item.id, settings.precision);
    const h = st.trend.map((t) => ({ t }));
    const last = st.last;
    const best = st.best;
    li.innerHTML = `<div class="name">${esc(item.name)}</div>
      <div class="actions">
        <button data-act="edit" title="Change options" aria-label="Change options">⚙</button>
        <button data-act="rename" title="Rename" aria-label="Rename">✎</button>
        <button data-act="up" title="Move up" aria-label="Move up" ${idx === 0 ? 'disabled' : ''}>↑</button>
        <button data-act="down" title="Move down" aria-label="Move down" ${idx === list.length - 1 ? 'disabled' : ''}>↓</button>
        <button data-act="del" title="Remove" aria-label="Remove">✕</button>
      </div>
      <div class="meta">${last == null ? 'Not played yet' : `Last ${last} · Best ${best} · ${st.count} run${st.count === 1 ? '' : 's'}`} ${sparkline(h)}</div>`;
    li.addEventListener('click', (e) => {
      const act = e.target.closest('button') && e.target.closest('button').dataset.act;
      if (act) { listAction(act, item, idx); return; }
      selectItem(item);
    });
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === li) selectItem(item); });
    ul.appendChild(li);
  });
}

function selectItem(item, goPractise = true) {
  setPiece(null);
  activeId = item.id;
  editingId = null;
  setSettings({ ...expandSettings(item.settings), ...prefs.global }, { keepActive: true });
  if (goPractise && !isWide()) setTab('practice');
}

// Back / Next through the list (wraps around) – or, while a piece is open, through the pieces
/** Pieces in the order the Pieces tab shows them (most recently edited first). */
const piecesInOrder = () => loadPieces().sort((a, b) => (b.updated || 0) - (a.updated || 0));
function renderNav() {
  const pieces = currentPiece ? piecesInOrder() : null;
  $('listNav').setAttribute('aria-label', pieces ? 'Pieces' : 'Syllabus');
  $('prevBtn').title = pieces ? 'Previous piece' : 'Previous in syllabus';
  $('nextBtn').title = pieces ? 'Next piece' : 'Next in syllabus';
  $('prevBtn').setAttribute('aria-label', pieces ? 'Previous piece' : 'Previous exercise in the syllabus');
  $('nextBtn').setAttribute('aria-label', pieces ? 'Next piece' : 'Next exercise in the syllabus');
  if (pieces) {
    const i = pieces.findIndex((p) => p.id === currentPiece.id);
    $('listNav').hidden = pieces.length < 2;
    $('navPos').textContent = i >= 0 ? `${i + 1} of ${pieces.length}` : `${pieces.length} pieces`;
    return;
  }
  $('listNav').hidden = list.length === 0;
  const i = list.findIndex((x) => x.id === activeId);
  $('navPos').textContent = i >= 0 ? `${i + 1} of ${list.length}` : `${list.length} saved`;
}
function stepList(dir) {
  if (currentPiece) {
    const pieces = piecesInOrder();
    if (pieces.length < 2) return;
    const i = pieces.findIndex((p) => p.id === currentPiece.id);
    practisePiece(pieces[i < 0 ? 0 : (i + dir + pieces.length) % pieces.length]);
    return;
  }
  if (!list.length) return;
  const i = list.findIndex((x) => x.id === activeId);
  const j = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
  selectItem(list[j], false);
}
$('prevBtn').addEventListener('click', () => stepList(-1));
$('nextBtn').addEventListener('click', () => stepList(1));

function listAction(act, item, idx) {
  if (act === 'del') {
    if (!confirm(`Remove “${item.name}” from the syllabus? Its results will be deleted too.`)) return;
    list.splice(idx, 1);
    delete results[item.id];
    saveResults(results);
    if (resultsPage) resultsPage.invalidate();
    if (activeId === item.id) activeId = null;
    if (editingId === item.id) editingId = null;
  } else if (act === 'up' && idx > 0) { [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]]; }
  else if (act === 'down' && idx < list.length - 1) { [list[idx + 1], list[idx]] = [list[idx], list[idx + 1]]; }
  else if (act === 'rename') {
    const n = prompt('Name for this exercise:', item.name);
    if (n && n.trim()) { item.name = n.trim().slice(0, 120); item.autoName = false; }
  } else if (act === 'edit') {
    activeId = item.id;
    editingId = item.id;
    setSettings({ ...expandSettings(item.settings), ...prefs.global }, { keepActive: true });
    $('optionsView').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('addMsg').textContent = `Editing “${item.name}”. Change options, then press Save changes.`;
  }
  saveList(list);
  renderList();
}

$('addBtn').addEventListener('click', () => {
  const typed = $('o-itemName').value.trim().slice(0, 120);
  const item = makeItem(settings, typed || autoName(settings), !typed);
  $('o-itemName').value = '';
  list.push(item);
  activeId = item.id;
  editingId = null;
  saveList(list);
  prefs.activeId = activeId; savePrefs();
  syncForm();
  renderList();
  $('addMsg').textContent = `Added “${item.name}”. Your syllabus has ${list.length} exercise${list.length === 1 ? '' : 's'}.`;
  if (resultsPage) resultsPage.invalidate();
});

$('saveItemBtn').addEventListener('click', () => {
  const item = list.find((x) => x.id === editingId);
  if (!item) return;
  item.settings = compactSettings(settings);
  const typed = $('o-itemName').value.trim().slice(0, 120);
  if (typed) { item.name = typed; item.autoName = false; }
  else { item.name = autoName(settings); item.autoName = true; }
  $('o-itemName').value = '';
  editingId = null;
  activeId = item.id;
  saveList(list);
  syncForm();
  renderList();
  $('addMsg').textContent = `Saved “${item.name}”.`;
});

$('shareBtn').addEventListener('click', async () => {
  if (!list.length) { $('shareMsg').textContent = 'Add some exercises first.'; return; }
  const url = `${location.origin}${location.pathname}#list=${encodeShare(list)}`;
  let copied = false;
  try { await navigator.clipboard.writeText(url); copied = true; } catch { /* not allowed */ }
  $('shareMsg').innerHTML = `${copied ? 'Link copied. ' : ''}Send this link to share your syllabus (scores are not included):<br><input type="text" readonly style="width:100%" value="${esc(url)}" onclick="this.select()">`;
});

$('exportBtn').addEventListener('click', () => {
  const blob = new Blob([exportJson(list, results)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'scale-practice-syllabus.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
});

// ---------------------------------------------------------------- move to another device (everything in one file)
/** Save a file (text or Blob): the share sheet on phones (Save to Files, AirDrop, email…), else a download. */
async function saveFile(data, name, type) {
  const file = typeof File === 'function' ? new File([data], name, { type }) : null;
  const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  if (touch && file && navigator.canShare && navigator.canShare({ files: [file] })) {
    // the file only: a title or text would be saved as an extra .txt file by "Save to Files"
    try { await navigator.share({ files: [file] }); return 'shared'; }
    catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; /* else fall back to a download */ }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  return 'downloaded';
}

$('backupBtn').addEventListener('click', async () => {
  const name = backupFilename(prefs.studentName);
  const how = await saveFile(makeBackup(localStorage, { appVersion: APP_VERSION }), name, 'application/json');
  $('backupMsg').textContent = how === 'cancelled' ? '' : how === 'shared'
    ? `Backup ready: ${name}. Open it with Import everything on the new device.`
    : `Saved ${name} (usually in Downloads). Open it with Import everything on the new device.`;
});

$('restoreBtn').addEventListener('click', () => $('restoreFile').click());
$('restoreFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let read;
  try { read = readBackup(await file.text()); } catch (err) { $('backupMsg').textContent = err.message; return; }
  const s = read.summary;
  const when = s.exported && !isNaN(s.exported) ? s.exported.toLocaleString() : 'an unknown date';
  const ok = confirm(`Replace everything on this device with the backup${s.student ? ` for ${s.student}` : ''} from ${when}?\n\n`
    + `It has ${s.exercises} exercise${s.exercises === 1 ? '' : 's'} in the syllabus and ${s.runs} run${s.runs === 1 ? '' : 's'} of results.\n\n`
    + 'The syllabus, results and settings on this device now will be replaced. This device\'s microphone calibrations are kept.');
  if (!ok) return;
  stopSession(true);
  stopPlayback();
  try { restoreBackup(read.backup, localStorage); } catch { $('backupMsg').textContent = 'Sorry – the backup could not be saved on this device (storage full or blocked).'; return; }
  // start afresh from the restored data (without any #list= link, which would be imported again)
  location.replace(location.pathname + location.search);
});

$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const items = importJson(await file.text());
    addImported(items, 'file');
  } catch (err) {
    $('shareMsg').textContent = 'That file is not a syllabus.';
  }
});

function addImported(items, source) {
  if (!items.length) { $('shareMsg').textContent = 'There were no exercises to import.'; return; }
  const ok = confirm(`Add ${items.length} exercise${items.length === 1 ? '' : 's'} from the ${source} to your syllabus?`);
  if (!ok) return;
  for (const it of items) {
    // checked first: a damaged record would otherwise stop the app from starting next time
    const rec = it.importedResults ? normaliseRecord(it.importedResults) : null;
    delete it.importedResults;
    if (rec) results[it.id] = rec;
    migrateHistory(results, it);
  }
  compactAll(results);
  saveResults(results);
  list.push(...items);
  saveList(list);
  renderList();
  if (resultsPage) resultsPage.invalidate();
  $('shareMsg').textContent = `Added ${items.length} exercise${items.length === 1 ? '' : 's'}.`;
}

/** A shared piece link (#piece=…): add the piece to this device's pieces and show it. */
function checkPieceLink() {
  const m = /[#&]piece=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  let result;
  try { result = { ok: true, ...addSharedPiece(readPieceShare(m[1])) }; } catch { result = { ok: false }; }
  setTab('pieces');
  piecesPage.sharedArrived(result);
}
window.addEventListener('hashchange', checkPieceLink);
window.addEventListener('hashchange', () => checkShareLink());

function checkShareLink() {
  const m = /[#&]list=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  try { addImported(decodeShare(m[1]), 'shared link'); }
  catch { $('shareMsg').textContent = 'The shared link could not be read.'; }
}

// ---------------------------------------------------------------- student name (Config; used for PDF results)
$('studentName').value = prefs.studentName || '';
$('studentName').addEventListener('change', () => { prefs.studentName = $('studentName').value.trim().slice(0, 80); savePrefs(); });

// ---------------------------------------------------------------- rhythm buttons (Practice page)
function renderRhythmBar() {
  const bar = $('rhythmBar');
  if (!bar.childElementCount) {
    for (const [id, r] of Object.entries(RHYTHMS)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.setAttribute('role', 'radio');
      b.dataset.rhythm = id;
      if (RHYTHM_ICONS[id]) { b.innerHTML = noteIcon(RHYTHM_ICONS[id]); b.setAttribute('aria-label', r.label); }
      else b.textContent = r.short;
      b.title = r.label;
      b.addEventListener('click', () => { if (settings.rhythm !== id) setGlobal({ rhythm: id }); });
      bar.appendChild(b);
    }
  }
  for (const b of bar.children) if (b.dataset.rhythm) b.setAttribute('aria-checked', String(b.dataset.rhythm === settings.rhythm));
  // Slurred / separate bows switch, to the right of the rhythms
  let sw = $('slurBtn');
  if (!sw) {
    sw = document.createElement('button');
    sw.type = 'button';
    sw.id = 'slurBtn';
    sw.className = 'chip toggle';
    sw.addEventListener('click', () => setGlobal({ slurred: !settings.slurred }));
    bar.appendChild(sw);
  }
  const t = EXERCISE_TYPES[settings.type];
  const can = t.slurs.length > 0 && isCrotchetRhythm(settings.rhythm);
  const per = slurGroup({ ...settings, slurred: true });
  sw.hidden = isVoice(); // every sung note has its own syllable
  sw.disabled = !can;
  sw.setAttribute('aria-pressed', String(!!settings.slurred && can));
  sw.textContent = settings.slurred && can ? `⌒ Slurred ${per}` : '⌒ Slurred';
  sw.title = !t.slurs.length ? 'This exercise is played with separate bows'
    : !isCrotchetRhythm(settings.rhythm) ? 'Slurs apply to the crotchet rhythms'
    : settings.slurred ? `Slurred, ${per} notes to a bow – tap for separate bows` : 'Separate bows – tap to slur';
}

// ---------------------------------------------------------------- landscape phones: let the tab bar scroll away
const phoneLandscapeQuery = window.matchMedia('(orientation: landscape) and (max-height: 500px)');
function isPhoneLandscape() { return phoneLandscapeQuery.matches; }
// The Practice page's slim top bar (landscape phones, styles.css): ⋯ drops the rest down over the
// music. It closes again on Play or Start, a tap anywhere else, Escape, or after a few seconds untouched.
const MORE_IDLE_MS = 6000;
let moreTimer = null;
const moreOpen = () => $('practiceTop').classList.contains('expanded');
function setMore(open) {
  clearTimeout(moreTimer);
  $('practiceTop').classList.toggle('expanded', !!open);
  $('moreBtn').setAttribute('aria-expanded', String(!!open));
  $('moreBtn').textContent = open ? '✕' : '⋯';
  $('moreBtn').setAttribute('aria-label', open ? 'Close the options' : 'More options');
  if (open) moreTimer = setTimeout(() => setMore(false), MORE_IDLE_MS);
}
$('moreBtn').addEventListener('click', () => setMore(!moreOpen()));
// using the options keeps them open a little longer
for (const ev of ['pointerdown', 'input', 'change', 'keydown', 'focusin']) {
  $('practiceTop').addEventListener(ev, () => { if (moreOpen()) { clearTimeout(moreTimer); moreTimer = setTimeout(() => setMore(false), MORE_IDLE_MS); } });
}
document.addEventListener('pointerdown', (e) => { if (moreOpen() && !$('practiceTop').contains(e.target)) setMore(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && moreOpen()) { setMore(false); $('moreBtn').focus(); } });

/** Scroll so the practice box starts at the top of the screen (the tab bar goes out of view). */
function hideTabBar() {
  if (!isPhoneLandscape() || $('tab-practice').hidden) return;
  const top = $('tab-practice').getBoundingClientRect().top + window.scrollY - 4;
  if (Math.abs(window.scrollY - top) > 2) window.scrollTo({ top, behavior: 'smooth' });
  setTimeout(() => { if (isPhoneLandscape() && Math.abs(window.scrollY - top) > 2) window.scrollTo(0, top); }, 450);
}
/** Landscape phones: the score fills the screen, so bring the summary into view after a run. */
function showSummary() {
  if (!isPhoneLandscape() || $('tab-practice').hidden) return;
  const top = $('summary').getBoundingClientRect().top + window.scrollY - 6;
  window.scrollTo({ top, behavior: 'smooth' });
  setTimeout(() => { if (isPhoneLandscape() && Math.abs(window.scrollY - top) > 40) window.scrollTo(0, top); }, 600);
}
phoneLandscapeQuery.addEventListener('change', () => {
  if (scoreShown()) redrawKeepingColours();
  setTimeout(hideTabBar, 300);
});

// ---------------------------------------------------------------- tabs (Practice | Config | Results | Tuner)
const wideQuery = window.matchMedia('(min-width: 1600px)');
const isWide = () => wideQuery.matches;
let resultsPage = null;

let tunerPage = null;
let gamesPage = null;
let piecesPage = null;
let calWizard = null;
let metroCard = null;
function setTab(tab) {
  setMore(false);
  if (tab !== 'practice' && fingering) { fingering = false; showFingering(); }
  // on very wide screens Practice and Config share one page
  if (tab === 'config' && isWide()) tab = 'practice';
  prefs.tab = tab; savePrefs();
  const wide = isWide();
  document.querySelector('.tabs [data-tab="config"]').classList.toggle('wide-hidden', wide);
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  // on a small phone the tab row scrolls sideways: keep the chosen tab in view
  const tabsRow = document.querySelector('.tabs'), chosen = tabsRow.querySelector('[aria-selected="true"]');
  if (chosen && tabsRow.scrollWidth > tabsRow.clientWidth) tabsRow.scrollLeft = Math.max(0, chosen.offsetLeft - tabsRow.offsetLeft - (tabsRow.clientWidth - chosen.offsetWidth) / 2);
  const pc = tab === 'practice' || tab === 'config';
  $('pcLayout').hidden = !pc;
  $('pcLayout').classList.toggle('both', wide);
  $('tab-practice').hidden = tab !== 'practice';
  $('tab-config').hidden = !(tab === 'config' || (wide && tab === 'practice'));
  $('tab-results').hidden = tab !== 'results';
  $('tab-tuner').hidden = tab !== 'tuner';
  $('tab-help').hidden = tab !== 'help';
  $('tab-games').hidden = tab !== 'games';
  $('tab-pieces').hidden = tab !== 'pieces';
  if (tab === 'pieces') {
    if (!piecesPage) piecesPage = new PiecesPage({ root: $('piecesRoot'), getInstrument: () => settings.instrument, onPractise: (p) => practisePiece(p), onDeleted: (id) => pieceDeleted(id), hasResults: (id) => !!results['piece:' + id] });
    piecesPage.show();
  }
  // back from the Pieces tab: practise the piece as it is saved now
  if (tab === 'practice' && currentPiece) {
    const fresh = loadPieces().find((x) => x.id === currentPiece.id) || null;
    if (!fresh || fresh.text !== currentPiece.text || fresh.name !== currentPiece.name) { setPiece(fresh); updateExercise(); }
  }
  if (tab === 'games') {
    if (!gamesPage) gamesPage = new GamesPage({ root: $('gamesRoot'), engine, player: new Player(), getInstrument: () => settings.instrument, getA4: a4 });
    gamesPage.show();
  } else if (gamesPage) gamesPage.stop();
  $('helpBtn').setAttribute('aria-pressed', String(tab === 'help'));
  if (tab === 'help') window.scrollTo(0, 0);
  if (tab !== 'practice') { stopSession(true); stopPlayback(); }
  else setTimeout(hideTabBar, 50);
  if (tab === 'results') {
    if (!resultsPage) {
      resultsPage = new ResultsPage({
        getList: () => [...list, ...pieceItems()],
        getResults: () => results,
        getStudentName: () => ($('studentName').value.trim() || prefs.studentName || ''),
        getPrecision: () => settings.precision,
        details: DEBUG, // sound-analysis notes in "Run in detail": Test mode only
        // note names for runs saved before they were stored: rebuild the exercise as it was played
        labelsFor: (item, run) => {
          const s = normalise({ ...expandSettings(item.settings), rhythm: run.rhythm });
          const ex = buildExercise(s);
          const sq = buildSequence(ex);
          const syl = syllablesFor(ex);
          return sq.events.map((ev) => ev.notes.map((n) => noteName(n, { octave: true }) + (syl ? ' · ' + syl(n) : '')).join(' + '));
        },
        setStudentName: (n) => { prefs.studentName = n; savePrefs(); $('studentName').value = n; },
      });
    }
    resultsPage.show(currentPiece ? 'piece:' + currentPiece.id : activeId); // open on what is being practised
  }
  if (tab === 'tuner') {
    stopSession(true);
    stopPlayback();
    if (!tunerPage) {
      tunerPage = new TunerPage({
        engine,
        getA4: a4,
        setA4: (v) => { prefs.a4 = Math.min(446, Math.max(415, Number(v) || 440)); savePrefs(); },
        getInstrument: () => settings.instrument,
        setInstrument: (inst) => { const next = { ...settings, instrument: inst }; setSettings({ ...next, ...playableRange(next) }); if (calWizard) calWizard.refresh(); },
        beforeStart: () => { if (calWizard) calWizard.cancel(''); if (metroCard) metroCard.stopListening(); },
      });
      metroCard = new MetronomeCard({
        engine,
        getBpm: () => settings.bpm,
        setBpm: (bpm) => setGlobal({ bpm }),
        getInstrument: () => settings.instrument,
        getA4: a4,
        getPrec: () => prec(),
        // the microphone is for one thing at a time: the tuner or calibrating stops
        beforeListen: () => { if (tunerPage && (tunerPage.running || tunerPage.starting)) tunerPage.stop(); if (calWizard) calWizard.cancel(''); },
      });
      calWizard = new CalibrationWizard({
        engine,
        getInstrument: () => settings.instrument,
        getA4: a4,
        beforeStart: () => { if (tunerPage.running) tunerPage.stop(); tunerPage.stopTones(); if (metroCard && metroCard.running) metroCard.stop(); },
        onChange: () => { syncForm(); updateExercise(); if (tunerPage) tunerPage.refresh(true); },
      });
    } else { tunerPage.refresh(true); calWizard.refresh(); metroCard.refresh(); }
  } else {
    if (calWizard) calWizard.cancel('');
    if (metroCard && metroCard.running) metroCard.stop();
    if (tunerPage) tunerPage.deactivate();
    if (pc) { syncForm(); if (tab === 'practice') redrawKeepingColours(); }
  }
}
wideQuery.addEventListener('change', () => setTab(prefs.tab || 'practice'));
document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
// Help: the ? button (and a link ending in #help, to send to students)
$('helpBtn').addEventListener('click', () => setTab('help'));
window.addEventListener('hashchange', () => { if (location.hash.startsWith('#help')) setTab('help'); });

const THEMES = ['auto', 'light', 'dark'];
function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  try { localStorage.setItem('scales.theme', t); } catch { /* ignore */ }
  $('themeBtn').innerHTML = { auto: '◐<span class="theme-label"> Auto</span>', light: '☀<span class="theme-label"> Light</span>', dark: '☾<span class="theme-label"> Dark</span>' }[t];
  $('themeBtn').setAttribute('aria-label', `Colour theme: ${t}. Click to change.`);
  meter.refreshPalette();
  if (tunerPage) tunerPage.meter.refreshPalette();
  if (metroCard && metroCard.meter) metroCard.meter.refreshPalette();
  if (exercise) redrawKeepingColours();
}
let theme = (() => { try { return localStorage.getItem('scales.theme') || 'auto'; } catch { return 'auto'; } })();
$('themeBtn').addEventListener('click', () => { theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]; applyTheme(theme); });
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (theme === 'auto') applyTheme('auto'); });

// ---------------------------------------------------------------- debug: capture what the microphone hears
let pendingCapture = null;
const r3 = (x, d = 3) => (x == null || !isFinite(x) ? null : +x.toFixed(d));

function captureMeta(sess, result, cap) {
  const ex = exercise;
  const segm = sess && sess.segmenter;
  return {
    app: 'scale-practice', kind: 'capture', version: 2, appVersion: APP_VERSION, created: new Date().toISOString(),
    settings: { ...compactSettings(settings), ...pickFields(runSettings(), GLOBAL_FIELDS) }, title: ex ? ex.title : null,
    pieceTempo: currentPiece ? { set: pieceTempo(), written: pieceTarget() } : null, a4: a4(), a4Effective: sess ? sess.a4 : a4(),
    // a piece: its whole text (slurs, ties, bars – everything needed to study the run again)
    piece: currentPiece ? { id: currentPiece.id, name: currentPiece.name, text: currentPiece.text } : null,
    sampleRate: cap.sampleRate, startTime: cap.startTime,
    metronomeT0: sess && sess.t0 != null ? sess.t0 : null,
    synthetic: !!(sess && sess.o.synth),
    noiseFloor: sess ? sess.noiseFloor : null,
    calibration: sess ? sess.o.calibration || null : null,
    // what the calibration changed: effective A and listening thresholds
    calibrationApplied: sess && sess.o.calibration ? { a4: sess.a4, ...sess.segOpts } : null,
    calibrationsStored: loadCalibrationsSafe(),
    profiles: getProfiles(), // voice range / other instrument as set on this device
    audio: engine.describe(),
    analysis: sess ? { minFreq: sess.minFreq, maxFreq: sess.maxFreq, seg: { ...SEG }, run: { ...RUN }, finalNoiseFloor: segm ? segm.noiseFloor : null, finalGate: segm ? segm.gate : null } : null,
    log: sess ? sess.log : null,
    expected: runSeq ? runSeq.events.map((e) => ({ midis: e.midis, onsetBeat: e.onsetBeat, beats: e.beats })) : null,
    section: section ? { from: section.from + 1, to: section.to + 1 } : null,
    live: result ? {
      total: result.total, intonation: result.intonation, timing: result.timing, missing: result.missing, wrong: result.wrong, extras: result.extras.length, bpm: result.bpm,
      notes: (segm ? segm.notes : []).map((n) => ({ onset: r3(n.onset), end: r3(n.end), midi: n.midi != null ? r3(n.midi) : null, wobble: r3(n.wobble, 1) })),
      perNote: result.perNote.map((p) => ({ e: p.event, n: p.note, s: p.status, c: p.cents ? p.cents.map((c) => r3(c, 1)) : null, i: r3(p.intonation, 1), td: r3(p.timingDev), ts: r3(p.timing, 1) })),
    } : null,
    // the run's results in full, as shown in the summary
    result: result ? {
      total: r3(result.total, 1), intonation: r3(result.intonation, 1), timing: r3(result.timing, 1), penalty: result.penalty,
      errors: r3(result.errors, 2), scrapes: (result.scrapes || []).map((x) => ({ onset: r3(x.onset, 3), dur: r3(x.dur, 3), relDb: r3(x.relDb, 1), size: r3(x.size, 2), weight: r3(x.weight, 2) })),
      missing: result.missing, wrong: result.wrong, bpm: r3(result.bpm, 1), globalOffset: result.globalOffset || null,
      precision: { level: settings.precision, ...precisionAt(settings.precision, settings.instrument) },
      notes: result.perNote.map((p) => {
        const ev = runSeq.events[p.event];
        const d = p.note != null && segm ? segm.notes[p.note] : null;
        return {
          n: p.event + 1,
          expected: ev.notes.map((x) => noteName(x, { octave: true, unicode: false })).join('+'),
          expectedMidi: ev.midis,
          heardMidi: d && d.midi != null ? r3(d.midi) : null,
          onset: d ? r3(d.onset) : null,
          duration: d ? r3(d.end - d.onset) : null,
          cents: p.cents ? p.cents.map((c) => r3(c, 1)) : null,
          intonationScore: r3(p.intonation, 1),
          timingDeviation: r3(p.timingDev),
          timingScore: r3(p.timing, 1),
          status: p.status,
          unsteady: !!p.unsteady,
        };
      }),
      extras: result.extras.map((x) => ({ onset: r3(x.onset), duration: r3(x.end - x.onset), heardMidi: x.midi != null ? r3(x.midi) : null })),
    } : null,
    selfTest: window.__selfTest || null,
    // compact live pitch track: [time, freq, clarity, rms, level]
    liveFrames: sess ? sess.frames.map((f) => [r3(f.t), r3(f.freq, 2), r3(f.clarity), +(f.rms || 0).toPrecision(3), +(f.level || 0).toPrecision(3)]) : null,
    screen: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    userAgent: navigator.userAgent,
  };
}

function loadCalibrationsSafe() {
  try { return JSON.parse(localStorage.getItem('scales.calibration.v1')) || null; } catch { return null; }
}

function offerCapture(sess, result) {
  const box = $('d-captureOut');
  if (!box) return;
  const cap = engine.takeCapture();
  if (!cap) return;
  pendingCapture = { cap, meta: captureMeta(sess, result, cap) };
  let peak = 0;
  for (let i = 0; i < cap.samples.length; i++) peak = Math.max(peak, Math.abs(cap.samples[i]));
  const clipped = cap.samples.reduce((n, v) => n + (Math.abs(v) >= 0.999 ? 1 : 0), 0);
  const tr = pendingCapture.meta.audio && pendingCapture.meta.audio.track;
  const st = tr && tr.settings;
  const processing = st ? ['echoCancellation', 'noiseSuppression', 'autoGainControl'].filter((k) => st[k] === true) : [];
  box.innerHTML = `<div class="field"><label for="d-notes">What did you do? (optional)</label><textarea id="d-notes" rows="2" style="width:100%" placeholder="e.g. iPhone playing the recording 1 m from the webcam, calibrated first"></textarea></div>
    <p><button type="button" class="btn primary" id="d-download">⬇ Save recording</button></p>
    <p class="small muted">${(cap.samples.length / cap.sampleRate).toFixed(1)} s at ${cap.sampleRate} Hz · loudest sample ${(20 * Math.log10(peak + 1e-9)).toFixed(1)} dBFS${clipped ? ` · ⚠ ${clipped} samples clipped – move a little further from the microphone` : ''}${tr ? ` · microphone: ${esc(tr.label || 'unnamed')}` : ''}${processing.length ? ` · ⚠ the browser left ${processing.join(', ')} switched on` : ''}.
    The file contains this recording, the exercise settings, the score and the app's listening details – nothing else.</p>`;
  $('d-download').addEventListener('click', () => {
    const { cap: c, meta } = pendingCapture;
    meta.userNotes = $('d-notes').value.trim();
    const { blob } = encodeWav(c.samples, c.sampleRate, meta);
    const stamp = meta.created.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const s = settings;
    // the app version in the name too (it is also stored inside the file, as appVersion)
    // a piece is named after the piece (a scale after its type and key)
    const what = currentPiece
      ? `piece-${(currentPiece.name || 'untitled').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'untitled'}`
      : `${s.type}-${(s.type === 'chromatic' || s.type === 'dim7' ? s.start : s.key).replace('#', 's')}`;
    const name = `scale-capture-${s.instrument}-${what}-${stamp}-v${APP_VERSION}.wav`;
    saveFile(blob, name, 'audio/wav'); // the share sheet on phones: works in the installed app too
  });
}

// ---------------------------------------------------------------- debug (synthetic performance)
async function runSelfTest() {
  const btn = $('d-selftest');
  const out = $('d-selftestOut');
  btn.disabled = true;
  out.textContent = 'Running…';
  const t0 = performance.now();
  try {
    const h = await import('../tests/harness.js');
    for (const m of ['theory', 'audio', 'scoring', 'list', 'voice']) await import(`../tests/${m}.test.js`);
    const box = document.createElement('div');
    const results = await h.run(box);
    const failed = results.filter((r) => !r.ok);
    window.__selfTest = {
      appVersion: APP_VERSION, when: new Date().toISOString(), seconds: r3((performance.now() - t0) / 1000, 1),
      total: results.length, passed: results.length - failed.length,
      failed: failed.map((f) => ({ name: f.name, error: f.error })),
      timings: results.map((r) => ({ name: r.name, ms: Math.round(r.ms), ok: r.ok })),
    };
    out.innerHTML = failed.length ? `<b style="color:var(--bad)">${failed.length} of ${results.length} failed</b>: ${failed.map((f) => esc(f.name)).join('; ')}` : `<b style="color:var(--good)">All ${results.length} passed</b> in ${window.__selfTest.seconds} s`;
  } catch (e) {
    window.__selfTest = { appVersion: APP_VERSION, when: new Date().toISOString(), error: String(e && e.message) };
    out.textContent = 'Self-test could not run: ' + (e && e.message);
  }
  btn.disabled = false;
}

function setupDebug() {
  if (!DEBUG) return;
  const p = $('debugPanel');
  p.hidden = false;
  p.innerHTML = `<b>Test mode – device self-test</b>
    <p class="small muted" style="margin:4px 0">Runs the app's automatic checks on this device (about a minute on a phone). The results are added to recordings you download.</p>
    <p><button type="button" class="btn" id="d-selftest">Run self-test</button> <span class="small" id="d-selftestOut"></span></p>
    <b>Test mode – record what the microphone hears</b>
    <label class="check"><input type="checkbox" id="d-capture" ${DEBUG_MODE === 'capture' ? 'checked' : ''}> Keep a recording of each run so it can be downloaded for fault-finding</label>
    <div id="d-captureOut"></div>
    <b>Test mode – synthetic performance</b>
    <label class="check"><input type="checkbox" id="d-use" ${DEBUG_MODE === 'synth' ? 'checked' : ''}> Use a synthetic performance instead of the microphone</label>
    <label class="check"><input type="checkbox" id="d-monitor" checked> Play it through the speakers</label>
    <div class="field"><label for="d-bpm">Tempo ♩ =</label><input type="number" id="d-bpm" value="80"></div>
    <div class="field"><label for="d-detune">Random detune (cents SD)</label><input type="number" id="d-detune" value="8"></div>
    <div class="field"><label for="d-jitter">Timing jitter %</label><input type="number" id="d-jitter" value="4"></div>
    <div class="field"><label for="d-vibrato">Vibrato ± cents</label><input type="number" id="d-vibrato" value="0"></div>
    <div class="field"><label for="d-missing">Missing notes (#, comma)</label><input type="text" id="d-missing" value=""></div>
    <div class="field"><label for="d-extra">Extra note after (#, comma)</label><input type="text" id="d-extra" value=""></div>`;
  $('d-selftest').addEventListener('click', runSelfTest);
}

// ---------------------------------------------------------------- start up
// ---------------------------------------------------------------- microphone held open while the app is open
const keepMic = () => prefs.keepMic !== false; // on unless switched off
function warmMic() {
  if (!keepMic() || document.hidden) return;
  engine.warmUp().then((err) => {
    // blocked: say so now, rather than when Start is pressed
    if (err && err.kind === 'denied') { $('micError').textContent = err.message; $('micError').hidden = false; }
  });
}
engine.setKeepMic(keepMic());

// test mode from Config: the page reloads so that the test tools are set up
$('o-testMode').checked = !!prefs.testMode;
$('appVersion').textContent = APP_VERSION;
$('o-testMode').addEventListener('change', () => {
  prefs.testMode = $('o-testMode').checked;
  savePrefs();
  location.replace(location.pathname + location.search);
});
$('o-keepMic').checked = keepMic();
$('o-keepMic').addEventListener('change', () => {
  prefs.keepMic = $('o-keepMic').checked;
  savePrefs();
  engine.setKeepMic(prefs.keepMic);
  warmMic();
});
// Into the background: stop listening and close the microphone (iOS silences it
// and pauses the app's audio). Back in view: open it again.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { warmMic(); return; }
  if (session) stopSession(true);
  if (tunerPage && tunerPage.running) tunerPage.stop();
  if (calWizard && calWizard.running) calWizard.cancel('Calibration stopped because the app went into the background. Start it again.');
  if (metroCard && metroCard.running) metroCard.stop();
  if (gamesPage) gamesPage.pause();
  engine.stop(); // also cancels a start still waiting for the microphone
  engine.sleep();
});

// The audio stopped arriving (seen on iPhones after switching apps): stop instead of hanging.
engine.onStall = () => {
  const msg = 'The microphone stopped sending sound (this can happen after switching apps). Tap Start again.';
  if (session) { stopSession(true); $('micError').textContent = msg; $('micError').hidden = false; }
  if (tunerPage && tunerPage.running) { tunerPage.stop(); tunerPage.el.error.textContent = msg; tunerPage.el.error.hidden = false; }
  if (calWizard && calWizard.running) calWizard.cancel(msg.replace('Tap Start', 'Start calibrating'));
  if (gamesPage) gamesPage.pause(msg.replace('Tap Start again', 'Press 🎤 Start again'));
  engine.sleep();
};

function init() {
  startAnalytics();
  setupPwa();
  applyCast();
  // the installed app with something to keep: ask straight away (browsers don't ask the person then)
  const installed = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  if (installed && (list.length || Object.keys(results).length || loadPieces().length)) askKeepOnce(); else showKeep();
  warmMic();
  if (ANALYTICS_ON) $('privacyNote').textContent = 'Your sound, scores and settings never leave your device. Anonymous page visits are counted (no cookies, no personal data) to see how the site is used.';
  setupDebug();
  applyTheme(theme);
  syncForm();
  updateExercise();
  renderList();
  setTab(['practice', 'config', 'results', 'tuner', 'games', 'pieces'].includes(prefs.tab) ? prefs.tab : (list.length ? 'practice' : 'config'));
  if (location.hash.startsWith('#help')) setTab('help');
  checkShareLink();
  checkPieceLink();
}

if (window.Vex) init();
else window.addEventListener('load', init);
