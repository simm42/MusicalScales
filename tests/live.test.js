// The live tuning bar: measured from the note that should be played, and the metronome's
// own tuner (the nearest note, as there is no music to follow there).
import { test, eq, near } from './harness.js';
import { liveTarget } from '../js/practice.js';
import { nearestNote } from '../js/ui/metronomeCard.js';
import { instrumentInfo } from '../js/instruments.js';

test('live bar: a C played closer to C♯ is C, far too sharp – not C♯ flat', () => {
  const c = liveTarget(60.6, [60]);
  eq([c.midi, c.expected], [60, true]);
  near(c.cents, 60, 1e-6);
  const flat = liveTarget(59.45, [60]); // closer to B than to C
  eq(flat.midi, 60);
  near(flat.cents, -55, 1e-6);
  // a semitone or more away from what should be played: a wrong note, named as itself
  const wrong = liveTarget(62.1, [60]);
  eq([wrong.midi, wrong.expected], [62, false]);
  near(wrong.cents, 10, 1e-6);
  eq(liveTarget(61, [60]).midi, 61, 'exactly a semitone out is the other note');
  // the arrow already on the next note (D) while the C, 80 cents sharp, still sounds: still C
  const late = liveTarget(60.8, [62], [60, 64]);
  eq([late.midi, late.expected], [60, true]);
  near(late.cents, 80, 1e-6);
  eq(liveTarget(61.8, [62], [60, 64]).midi, 62, 'the note due comes first when it fits');
  // a chord: from the nearest of its notes
  eq(liveTarget(64.7, [60, 64, 67]).midi, 64);
  // nothing expected (nothing to follow): the nearest note
  const none = liveTarget(60.6, []);
  eq(none.midi, 61);
  near(none.cents, -40, 1e-6);
});

test('metronome tuner: the nearest note, as written for a transposing instrument', () => {
  const n = nearestNote(57.2, instrumentInfo('cello'));
  eq(n.name, 'A3');
  near(n.cents, 20, 1e-6);
  const m = nearestNote(60.6, instrumentInfo('violin'));
  eq(m.name, 'C♯4');
  near(m.cents, -40, 1e-6);
  eq(nearestNote(43, instrumentInfo('bass')).name, 'G3', 'a double bass is named as written, an octave above');
});
