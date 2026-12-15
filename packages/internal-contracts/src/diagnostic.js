'use strict';
// Three diagonal bands keep the previous two rows available for adjacent transpositions.
const damerauLevenshtein = (left, right, limit = Math.max(left.length, right.length)) => {
  if (left === right) return 0;
  const width = Math.min(Math.floor(limit), Math.max(left.length, right.length));
  const outside = width + 1;
  if (Math.abs(left.length - right.length) > width) return outside;
  if (right.length > left.length) return damerauLevenshtein(right, left, width);
  const size = Math.min(right.length + 1, 2 * width + 1);
  const rows = Array.from({ length: 3 }, () => new Uint32Array(size));
  const start = (i) => Math.max(0, i - width);
  const get = (i, j) => (Math.abs(i - j) > width ? outside : rows[i % 3][j - start(i)]);
  for (let j = 0; j <= Math.min(width, right.length); j++) rows[0][j] = j;
  for (let i = 1; i <= left.length; i++) {
    const row = rows[i % 3];
    if (i <= width) row[0] = i;
    const end = Math.min(right.length, i + width);
    for (let j = Math.max(1, start(i)); j <= end; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let best = Math.min(get(i - 1, j) + 1, get(i, j - 1) + 1, get(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1])
        best = Math.min(best, get(i - 2, j - 2) + 1);
      row[j - start(i)] = best;
    }
  }
  return get(left.length, right.length);
};

const toSnakeCaseTrap = (raw) => {
  if (!raw || (!raw.includes('-') && !/[A-Z]/.test(raw))) return null;
  const converted = raw
    .replace(/-/g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return converted && converted !== raw ? converted : null;
};

const orderedCandidates = (unique) => [...unique].filter(Boolean).sort();
const suggestClosest = (input, candidates, maxDistance = 2) =>
  input ? closestOrdered(input, orderedCandidates(new Set(candidates)), maxDistance) : null;
const closestOrdered = (input, list, maxDistance) => {
  if (!input || list.length === 0) return null;
  const trapped = toSnakeCaseTrap(input);
  if (trapped !== null) {
    const exactTrap = list.find((candidate) => candidate.toLowerCase() === trapped);
    if (exactTrap !== undefined) return exactTrap;
  }
  const probe = (trapped ?? input).toLowerCase();
  const rawLower = input.toLowerCase();
  let best = null;
  let bestDistance = maxDistance + 1;
  for (const candidate of list) {
    const candLower = candidate.toLowerCase();
    const limit = Math.min(Math.floor(maxDistance), bestDistance - 1);
    const distanceTo = (word) =>
      Math.abs(word.length - candLower.length) > limit
        ? Infinity
        : damerauLevenshtein(word, candLower, limit);
    const distance =
      probe === rawLower ? distanceTo(probe) : Math.min(distanceTo(probe), distanceTo(rawLower));
    if (distance === 0) return candidate;
    if (distance <= maxDistance && distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
};

// Removed spellings are only consulted on a rejected input.
const RETIRED_SYNTAX = Object.freeze({
  placement: Object.freeze({
    origin: 'at',
    position: 'at',
    rotation: 'rotate',
    rotation_deg: 'rotate',
    angle: 'rotate',
    x: 'at',
    y: 'at',
    z: 'at',
    cx: 'at',
    cy: 'at',
    width: 'size',
    height: 'size',
    depth: 'size',
    center: 'at',
    x1: 'from',
    y1: 'from',
    x2: 'to',
    y2: 'to',
    start: 'from',
    end: 'to',
    'frame.x': 'x_axis',
    'frame.y': 'y_axis',
    'frame.z': 'z_axis',
    'flora.width': 'card_width',
    'texture_layer.depth': 'joint_depth',
    'element.at': 'time',
    'emitter.at': 'time',
    'cube.position': 'offset',
    'taper.position': 'offset',
    'wedge.position': 'offset',
    'cylinder.position': 'offset',
    'expression_slot.position': 'offset',
  }),
  declaration: Object.freeze({
    'rig contract': 'resource $name : rig_contract',
    'socket contract': 'resource $name : socket_contract',
    'surface contract': 'resource $name : surface_contract',
    'chart box': 'chart $name$base { layout = box;',
    'chart flat': 'chart $name$base { layout = flat;',
    'motion for': 'motion $name :',
    'skeleton implements': 'skeleton $name :',
    'secondary chain': 'secondary $name : chain',
    'secondary joint': 'secondary $name : joint',
    'component()': 'component $name { $args',
    'layer()': 'layer $name { $args',
    'stamp()': 'resource $name : stamp { params { $args }',
    'use as': 'use $name : $type { $args',
    'use()': 'use $type { $args',
    'building as': 'use $name : $type {',
    mask: 'resource $name : mask',
    material: 'resource $name : material',
    tile: 'resource $name : tile',
    palette: 'resource $name : palette',
    stamp: 'resource $name : stamp',
  }),
  sound: Object.freeze({
    voices: 'voice',
    sequences: 'seq',
    sequence: 'seq',
    output: 'master',
    timeline: 'seq',
    oneshot: 'playback',
    sampleRate: 'sample_rate',
  }),
  fov: 'camera { fov = … }',
  palette: 'material',
  exciter: 'exciter { amount = …; }',
  source: 'voice name : type { … }',
});
const choiceDetails = (actual, expected, best) => ({
  actual,
  expected,
  ...(best && best !== actual && { suggestions: Object.freeze([best]) }),
});
const choices = (actual, candidates, type = 'field', maxDistance = 2) => {
  const fields = [...candidates];
  return choiceDetails(actual, { type, fields }, suggestClosest(actual, fields, maxDistance));
};

// One resolver per linking scope. Preserve declaration order for diagnostics and
// prepare a second, lexically ordered view only when a reference misses.
const choiceVocabulary = (names, type, maxDistance) => {
  const known = new Set(names);
  let expected;
  let ordered;
  const misses = new Map();
  return (actual) => {
    if (known.has(actual)) return undefined;
    const cached = misses.get(actual);
    if (cached) return cached;
    expected ??= Object.freeze({ type, fields: Object.freeze([...names]) });
    ordered ??= orderedCandidates(known);
    const details = Object.freeze(
      choiceDetails(actual, expected, closestOrdered(actual, ordered, maxDistance)),
    );
    misses.set(actual, details);
    return details;
  };
};
const renderSuggestion = ({ suggestions }) =>
  suggestions?.length ? ' Did you mean "' + suggestions[0] + '"?' : '';
const diagnosticDetails = ({ expected, actual, suggestions, fix, docs }) => ({
  ...(expected && { expected }),
  ...(actual !== undefined && { actual }),
  ...(suggestions?.length && { suggestions }),
  ...(fix && { fix }),
  ...(docs && { docs }),
});
const declFailure = (code, summary, span, details = {}) => {
  const payload = diagnosticDetails(details);
  const { expected, actual } = payload;
  const message = summary ?? 'Expected ' + expected.type + ', got ' + actual + '.';
  return Object.freeze({
    code,
    severity: 'error',
    span,
    ...payload,
    message: message + renderSuggestion(payload),
  });
};

const rootDiagnostics = (diagnostics) => {
  const files = new Map();
  const roots = [];
  const owner = (issue) => issue.file ?? issue.path;
  const isHole = (issue) => issue.code.endsWith('.expected-expression');
  // A missing expression leaves a placeholder for the parser. Discard
  // downstream errors at that token only within its owning source.
  for (const issue of diagnostics) {
    const file = owner(issue);
    if (!files.has(file)) files.set(file, { holes: new Set(), seen: new Set() });
    if (isHole(issue)) files.get(file).holes.add(issue.span.start.offset);
  }
  for (const issue of diagnostics) {
    const { holes, seen } = files.get(owner(issue));
    const offset = issue.span.start.offset;
    if (seen.size >= 20 || (holes.has(offset) && !isHole(issue))) continue;
    const key = offset + ':' + issue.code + ':' + (issue.actual ?? '');
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(issue);
  }
  return roots;
};

const suggestionText = (actual, names, limit) =>
  renderSuggestion(choices(actual, names, 'name', limit));
module.exports = {
  suggestionText,
  declFailure,
  diagnosticDetails,
  choices,
  choiceVocabulary,
  RETIRED_SYNTAX,
  rootDiagnostics,
  damerauLevenshtein,
  suggestClosest,
  toSnakeCaseTrap,
};
