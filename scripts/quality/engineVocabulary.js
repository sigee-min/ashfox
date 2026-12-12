'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { getSourceAst } = require('./astCache');

const BASELINE = path.join(__dirname, 'engine-vocabulary-baseline.json');
const ROOT = path.resolve(__dirname, '../..');
const CONTENT = ['packages/library/std', 'docs/showcase'];
const SOURCE = ['packages/engine-core/src', 'packages/library/sdk/spec'];

const MECHANISMS = {
  box: 'Geometry primitive.',
  arc: 'Curve primitive.',
  wall: 'Vertical mounting surface.',
  floor: 'Horizontal support surface.',
  palette: 'Shared color table field in the asset schema.',
  roof: 'Upper envelope of a structure.',
};

// Audit terms include content which has not yet moved to exported records.
const SEEDS = `gargoyle_lamp lamp lantern bookshelf bookcase bed chair table bench stool
sofa wardrobe washstand cupboard cabinet fireplace hearth chandelier pendant nightstand
desk shelf shelving rug tapestry cushion curtains low_table work_desk wall_shelf barrel_rack
pot_rack tool_rack spice_shelf display_case swivel_chair holo_screen console_terminal
loom cauldron anvil candle laptop planter herb_pots linen_basket quench_trough counter
oak spruce birch willow pine maple acacia blossom savanna orchard snag palm cypress
fern grass moss ivy weeds wheat poppy clover cactus reeds mushroom dandelion flower
blacksmith smith innkeeper guard farmer merchant villager soldier cleric scholar
shopkeeper commuter carpenter baker fisherman mason alchemist
bedroom bedroom_suite kitchen dining dining_set living storage library study study_nook
hearth_lounge hearth_prep modern_workspace scholar_study tavern_bar workshop barracks
farm barn cottage forge smithy tavern inn shop dwelling market market_stall chapel
shrine stable mill gatehouse watchtower station row_house shopfront keep castle house
modern_urban medieval fantasy rural_homestead artisan_residential village_plaza
market_ward outskirts_farmland civic_plaza harbor_quay citadel_acropolis gothic cyber_neon
zen_daylight warm_hearth arcane_dusk minimal_bright sunbaked_ochre
tundra taiga forest desert plains swamp jungle tropical tropical_rainforest arid
temperate_forest temperate_grass alpine alpine_cliff volcanic snow_peak ocean_floor
desert_sand beach_sand volcanic_basalt riverbed meadow grassland
street_lamp traffic_signal bus_shelter vending_machine cart parked_vehicle fountain
wheelbarrow well woodpile signpost bollard neon_sign notice_board lantern_post`.split(/\s+/u);

const canonical = (name) => name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();

function files(root, directory, extension) {
  return fs
    .readdirSync(path.join(root, directory), { recursive: true })
    .map((name) => directory + '/' + name.replaceAll(path.sep, '/'))
    .filter(
      (file) =>
        extension.test(file) && !/(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\./u.test(file),
    )
    .sort();
}

function vocabulary(root) {
  const names = new Set(SEEDS);
  // Strip comments and quoted text before reading declarations, including nested exports.
  const ignored = /\/\/[^\n]*|\/\*[^]*?\*\/|"(?:\\.|[^"\\])*"/gu;
  const declaration =
    /\b(?:export\s+\w+\s+(?:contract\s+)?|(?:model|structure|sprite|vfx|sound|world|character|asset|preset|palette)\s+)([A-Za-z_]\w*)/gu;
  for (const dir of CONTENT) {
    for (const file of files(root, dir, /\.ashfox$/u)) {
      const source = fs
        .readFileSync(path.join(root, file), 'utf8')
        .replace(ignored, (text) => (text.startsWith('"') ? '""' : ' '));
      for (const match of source.matchAll(declaration)) names.add(canonical(match[1]));
    }
  }
  for (const word of Object.keys(MECHANISMS)) names.delete(word);
  return names;
}

const REGEX_METHODS = new Set(['match', 'matchAll', 'search']);

function staticMethod(callee) {
  if (ts.isPropertyAccessExpression(callee))
    return { receiver: callee.expression, method: callee.name.text };
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression))
    return { receiver: callee.expression, method: callee.argumentExpression.text };
}

function identity(expr) {
  if (!expr) return false;
  if (ts.isPropertyAccessExpression(expr)) return identity(expr.name);
  if (ts.isElementAccessExpression(expr))
    return (
      (ts.isStringLiteralLike(expr.argumentExpression) &&
        /^(id|name|role|tags?)$/u.test(expr.argumentExpression.text)) ||
      identity(expr.expression)
    );
  if (ts.isCallExpression(expr)) return identity(staticMethod(expr.expression)?.receiver);
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isAsExpression(expr))
    return identity(expr.expression);
  if (!ts.isIdentifier(expr)) return false;
  return /(?:^|_)(?:id|name|role|tags?)$/u.test(canonical(expr.text));
}

function inspection(node) {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
  const callee = node.expression;
  const arg = node.arguments?.[0];
  if (ts.isIdentifier(callee) && callee.text === 'RegExp' && identity(arg)) return 'RegExp';
  const access = staticMethod(callee);
  if (!access) return;
  const { method, receiver } = access;
  if (['test', 'exec', 'includes'].includes(method) && identity(arg)) return method;
  if (!identity(receiver)) return;
  if (REGEX_METHODS.has(method) || ['includes', 'startsWith', 'endsWith'].includes(method))
    return method;
  if (['replace', 'replaceAll', 'split'].includes(method) && arg && !ts.isStringLiteralLike(arg))
    return method;
}

function patternTokens(text, check) {
  for (const token of text.replace(/\\[bBdDsSwW]/gu, ' ').matchAll(/\w+/gu)) check(token[0]);
}

function regexArgument(node) {
  const parent = node.parent;
  if (!ts.isNewExpression(parent) && !ts.isCallExpression(parent)) return false;
  if (parent.arguments?.[0] !== node) return false;
  const callee = parent.expression;
  if (ts.isIdentifier(callee)) return callee.text === 'RegExp';
  return ts.isCallExpression(parent) && REGEX_METHODS.has(staticMethod(callee)?.method);
}

function isKey(node) {
  if (!ts.isIdentifier(node)) return false;
  const parent = node.parent;
  return (
    (ts.isObjectLiteralElementLike(parent) || ts.isPropertySignature(parent)) &&
    parent.name === node
  );
}

function inspectNode(node, names, report) {
  const check = (text) => {
    if (names.has(canonical(text))) report(1, text);
  };
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
    if (node.text.startsWith('std/') && (node.text !== 'std/core/index' || ts.isTemplateHead(node)))
      report(2, node.text);
    if (regexArgument(node)) patternTokens(node.text, check);
    else if (!ts.isTemplateHead(node)) check(node.text);
  } else if (isKey(node)) {
    check(node.text);
  } else if (ts.isRegularExpressionLiteral(node)) {
    patternTokens(node.text.slice(1, node.text.lastIndexOf('/')), check);
  }
  const method = inspection(node);
  if (method) report(3, method);
}

// The world wire stage shares its spelling with a content design. Only its
// declaration in the SDK tuple defines the mechanism.
function isStageDeclaration(file, node) {
  if (file !== 'packages/library/sdk/spec/timeStages.ts' || !ts.isStringLiteral(node)) return false;
  if (node.text !== 'golden_hour' || !ts.isArrayLiteralExpression(node.parent)) return false;
  const assertion = node.parent.parent;
  if (!ts.isAsExpression(assertion)) return false;
  const declaration = assertion.parent;
  return (
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    declaration.name.text === 'WORLD_TIME_STAGES'
  );
}

function scan(root) {
  const names = vocabulary(root);
  const hits = new Map();
  for (const dir of SOURCE) {
    for (const file of files(root, dir, /\.[cm]?[jt]sx?$/u)) {
      const target = path.join(root, file);
      const source = getSourceAst(target, fs.readFileSync(target, 'utf8'));
      const visit = (node) => {
        inspectNode(node, names, (rule, token) => {
          if (rule === 1 && isStageDeclaration(file, node)) return;
          if (!hits.has(file)) hits.set(file, new Map());
          const tokens = hits.get(file);
          const key = 'rule ' + rule + ' ' + token;
          if (!tokens.has(key)) tokens.set(key, []);
          tokens
            .get(key)
            .push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
        });
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return hits;
}

function compare(hits, baseline) {
  const growth = [];
  const counts = {};
  for (const [file, tokens] of hits) {
    counts[file] = {};
    for (const [key, lines] of tokens) {
      counts[file][key] = lines.length;
      const limit = baseline[file]?.[key] ?? 0;
      for (const line of lines.slice(limit)) growth.push(file + ':' + line + ': ' + key);
    }
  }
  return { growth, stale: staleEntries(counts, baseline), counts };
}

function staleEntries(counts, baseline) {
  const stale = [];
  for (const [file, entries] of Object.entries(baseline)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries))
      throw Error('Invalid baseline: ' + file);
    if (!Object.keys(entries).length) stale.push(file + ': empty baseline entry');
    for (const [key, count] of Object.entries(entries)) {
      if (!Number.isSafeInteger(count) || count < 1)
        throw Error('Invalid count: ' + file + ' ' + key);
      const actual = counts[file]?.[key] ?? 0;
      if (actual < count)
        stale.push(file + ': ' + key + ' stale (' + count + ' -> ' + actual + ')');
    }
  }
  return stale;
}

function formatBaseline(counts) {
  const rows = Object.entries(counts).map(
    ([file, tokens]) => '  ' + JSON.stringify(file) + ': ' + JSON.stringify(tokens),
  );
  return rows.length ? '{\n' + rows.join(',\n') + '\n}\n' : '{}\n';
}

function check(root = ROOT, baselineFile = BASELINE, update = false) {
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline))
    throw Error('Invalid baseline');
  const { growth, stale, counts } = compare(scan(root), baseline);
  if (growth.length) return growth;
  if (!update) return stale;
  if (stale.length) fs.writeFileSync(baselineFile, formatBaseline(counts));
  return [];
}

if (require.main === module) {
  const errors = check(ROOT, BASELINE, process.argv.includes('--update'));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}

module.exports = { check };
