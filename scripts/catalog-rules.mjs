// Catalog rules: structure, safety and source traceability. Presentation
// choices such as description length or illustration style are review rules,
// not checked here.
//
// `validateCatalog` reports every problem it finds instead of stopping at the
// first one, so a contributor can fix a record in one pass.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { SaxesParser } from 'saxes';
import { LineCounter, parseDocument } from 'yaml';

const allowedRootFiles = [
  '.githooks/pre-commit',
  '.github/ISSUE_TEMPLATE/product-feedback.md',
  '.github/dependabot.yaml',
  '.github/pull_request_template.md',
  '.github/workflows/validate.yaml',
  '.gitignore',
  '.gitleaks.toml',
  'AGENTS.md',
  'CODING_STANDARDS.md',
  '.github/CODEOWNERS',
  'LICENSE',
  'README.md',
  'categories.yaml',
  'manufacturers.yaml',
  'mise.toml',
  'orca.yaml',
  'package-lock.json',
  'package.json',
  'readings.yaml',
  'schema/categories.schema.json',
  'schema/manufacturers.schema.json',
  'schema/product.schema.json',
  'schema/readings.schema.json',
  'schema/simulation-presets.schema.json',
  'schema/verification.schema.json',
  'scripts/catalog-rules.mjs',
  'scripts/check-commit-messages.mjs',
  'scripts/check-thing-models.py',
  'scripts/check-thing-models.py.lock',
  'scripts/check-wot.mjs',
  'scripts/setup.mjs',
  'scripts/simulation.py',
  'scripts/test.mjs',
  'scripts/validate-catalog.mjs',
  'simulation-presets.yaml',
  'test/check-commit-messages.test.mjs',
  'test/check-thing-models.test.py',
  'test/check-thing-models.test.py.lock',
  'test/setup.test.mjs',
  'test/validate-catalog.test.mjs',
];
// The categories that are electricity meters and may hold `attributes`.
const meterCategories = ['single-phase-meter', 'three-phase-meter'];
const slug = '[a-z0-9]+(?:-[a-z0-9]+)*';
const productPath = new RegExp(`^products/(${slug})/(${slug})/product\\.yaml$`);
// `model[.<name>].tm.json` and `.data.json`; a further Thing Model has a name.
const modelFile = /^model(?:\.(.*?))?\.(tm|data)\.json$/;
const modelName = new RegExp(`^${slug}$`);
const svgTags = new Set(['svg', 'title', 'desc', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan']);
const svgAttributes = new Set('xmlns width height viewBox role aria-labelledby id fill stroke stroke-width stroke-linejoin stroke-linecap transform d x y rx ry cx cy r x1 x2 y1 y2 points font-family text-anchor font-size font-weight letter-spacing'.split(' '));
const maxPhotoBytes = 512 * 1024;
const webpChunks = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH']);
const imagePath = /^images\/(0[1-9]|[1-9][0-9])\.(svg|webp)$/;
const colour = /^(none|#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6})$/;
const readingTag = 'modpoll:reading/';
const ignoredDirectories = new Set(['.git', 'node_modules', '__pycache__']);

/** Whether a catalog file is a Thing Model of a product, the default or a further one. */
export function isThingModel(path) {
  const match = /^products\/[^/]+\/[^/]+\/([^/]+)$/.exec(path);
  const [, name, kind] = (match && modelFile.exec(match[1])) ?? [];
  return kind === 'tm' && (name === undefined || modelName.test(name));
}

/** The files of the catalog: Git's view in a checkout, a directory walk otherwise. */
export function listFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.toString().split('\0').filter(Boolean));
  } catch {
    const files = new Set();
    const walk = directory => {
      for (const entry of readdirSync(new URL(directory, root), { withFileTypes: true })) {
        if (ignoredDirectories.has(entry.name)) continue;
        const path = directory + entry.name;
        if (entry.isDirectory()) walk(`${path}/`);
        else files.add(path);
      }
    };
    walk('');
    return files;
  }
}

// The dictionary key of a reading name: the name itself, or the `<n>` key for a
// channel or tariff number.
function readingKey(name, readings) {
  const key = name.replace(/-(0|[1-9][0-9]{0,5})$/, '-<n>');
  return !name.includes('<') && Object.hasOwn(readings, key) ? key : undefined;
}

/** Checks the catalog under `root` (a directory URL) and returns every problem. */
export function validateCatalog(root, files = listFiles(root)) {
  const errors = [];
  const fail = (path, message, line) => errors.push(`${path}${line ? `:${line}` : ''}: ${message}`);
  const guard = (path, action) => {
    try {
      action();
    } catch (error) {
      fail(path, error.message);
    }
  };
  const fileUrl = path => new URL(path.split('/').map(encodeURIComponent).join('/'), root);
  const read = path => readFileSync(fileUrl(path), 'utf8');
  const ajv = new Ajv2020({ allErrors: true });
  const validator = name => ajv.compile(JSON.parse(readFileSync(new URL(`schema/${name}.schema.json`, root), 'utf8')));
  const allowedFiles = new Set(allowedRootFiles);

  // The first rule that matches a point gives its value, so a rule whose
  // conditions an earlier rule of the same list already covers is never used.
  function checkPresets(presets) {
    const covers = (earlier, later) =>
      (earlier.unit === undefined || earlier.unit === later.unit) &&
      (earlier.type === undefined || earlier.type === later.type) &&
      (earlier.name === undefined || (later.name !== undefined && later.name.toLowerCase().includes(earlier.name.toLowerCase())));
    for (const [list, rules] of Object.entries(presets)) {
      rules.forEach((rule, index) => {
        const first = rules.slice(0, index).findIndex(earlier => covers(earlier, rule));
        if (first >= 0) fail('simulation-presets.yaml', `${list}: rule ${index + 1} is never used, rule ${first + 1} matches first`);
      });
    }
  }
  // A category lists readings of the dictionary, and a variant names one.
  function checkReadings(categories, readings) {
    for (const [key, { variantOf }] of Object.entries(readings)) {
      if (variantOf !== undefined && !Object.hasOwn(readings, variantOf)) {
        fail('readings.yaml', `${key}.variantOf: ${variantOf} is not a reading`);
      }
    }
    for (const [category, { readings: list }] of Object.entries(categories)) {
      for (const key of list) {
        if (!Object.hasOwn(readings, key)) fail('categories.yaml', `${category}.readings: ${key} is not in readings.yaml`);
      }
    }
  }
  let count = 0;

  // Schema errors name the line of the offending YAML node.
  function readYaml(path, validate) {
    const lines = new LineCounter();
    const document = parseDocument(read(path), { lineCounter: lines });
    for (const error of document.errors) fail(path, error.message.split('\n')[0], error.linePos?.[0].line);
    if (document.errors.length) return null;
    const value = document.toJS();
    if (!validate(value)) {
      for (const { instancePath, message, params } of validate.errors) {
        const keys = instancePath.split('/').slice(1).map(key => (/^\d+$/.test(key) ? Number(key) : key.replace(/~1/g, '/').replace(/~0/g, '~')));
        const offset = (document.getIn(keys, true)?.range ?? document.contents?.range)?.[0];
        const where = instancePath ? ` ${instancePath}` : '';
        const property = params?.additionalProperty ?? params?.unevaluatedProperty;
        const extra = property ? ` (${property})` : '';
        fail(path, `${where.trim()} ${message}${extra}`.trim(), offset === undefined ? undefined : lines.linePos(offset).line);
      }
      return null;
    }
    return value;
  }

  // Illustrations must stay passive: a single SVG root of drawing elements, no
  // scripts, links, styles, external references or entities.
  function checkIllustration(path) {
    const reject = () => { throw new Error('expected a passive SVG illustration'); };
    const parser = new SaxesParser();
    parser.on('doctype', reject);
    parser.on('processinginstruction', reject);
    let first = true;
    parser.on('opentag', ({ name, attributes }) => {
      if (!svgTags.has(name) || Object.keys(attributes).some(key => !svgAttributes.has(key))) reject();
      if (['fill', 'stroke'].some(key => attributes[key] && !colour.test(attributes[key]))) reject();
      if (first) {
        if (name !== 'svg' || attributes.xmlns !== 'http://www.w3.org/2000/svg' || !attributes.viewBox) reject();
        first = false;
      } else if (name === 'svg' || attributes.xmlns) reject();
    });
    parser.write(read(path)).close();
  }

  // A photograph is a still WebP of bounded size whose chunks hold picture data
  // only, so it carries no EXIF, XMP or colour profile.
  function checkPhoto(path) {
    const data = readFileSync(fileUrl(path));
    if (data.length > maxPhotoBytes) throw new Error(`photo larger than ${maxPhotoBytes / 1024} KiB`);
    if (data.length < 20 || data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WEBP' || data.readUInt32LE(4) + 8 !== data.length) {
      throw new Error('expected a WebP photo');
    }
    for (let offset = 12; offset < data.length;) {
      const id = data.toString('latin1', offset, offset + 4);
      if (offset + 8 > data.length || !webpChunks.has(id)) throw new Error(`photo has a ${id.trim()} chunk; expected a still picture without metadata`);
      offset += 8 + data.readUInt32LE(offset + 4) + (data.readUInt32LE(offset + 4) & 1);
    }
  }

  // Every string a record carries is trimmed NFC, so equal text compares equal.
  function checkText(value, path, where = '') {
    if (typeof value === 'string') {
      if (value !== value.normalize('NFC').trim()) fail(path, `${where || 'text'} must be trimmed NFC`);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => checkText(item, path, `${where}/${index}`));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) checkText(item, path, `${where}/${key}`);
    }
  }

  function checkDefaults({ protocols, defaults }, path) {
    if (defaults?.tcp && !protocols.includes('modbus-tcp')) fail(path, 'TCP defaults need the modbus-tcp protocol');
    if (defaults?.serial && !protocols.some(protocol => protocol !== 'modbus-tcp')) {
      fail(path, 'serial defaults need the modbus-rtu or modbus-ascii protocol');
    }
  }

  // The structure of `attributes` is in the schema; these are the rules that
  // compare one part of a field with another or with the listed documents.
  function checkAttributes({ category, attributes, documents }, path) {
    if (!attributes) return;
    if (!meterCategories.includes(category)) fail(path, `attributes are only for ${meterCategories.join(' and ')}`);
    for (const [name, field] of Object.entries(attributes)) {
      const where = `attributes/${name}`;
      const { value, unknown, sources = [], choice, condition, note } = field;
      if ((value === undefined) === (unknown === undefined)) fail(path, `${where}: needs either value or unknown`);
      if (choice !== undefined && condition !== undefined) fail(path, `${where}: has choice and condition; record one of the two`);
      // Monitoring functions always hold together.
      if (name !== 'monitoring' && Array.isArray(value) && value.length > 1 && [choice, condition, note].every(part => part === undefined)) {
        fail(path, `${where}: several values need choice, condition or note`);
      }
      if (name === 'dimensions' && value && note === undefined && ['width', 'height', 'depth'].some(part => value[part] === undefined)) {
        fail(path, `${where}: a missing part needs a note`);
      }
      checkRanges(value, path, `${where}/value`);
      // A source names a document by its type, or by its title when several share that type.
      sources.forEach(({ document }, index) => {
        let matches = documents.filter(({ type }) => type === document);
        if (!matches.length) {
          matches = documents.filter(({ type, title }) => title === document && documents.filter(other => other.type === type).length > 1);
        }
        if (matches.length !== 1) {
          fail(path, `${where}/sources/${index}/document: ${document} matches ${matches.length ? `${matches.length} documents` : 'no document'}; name a type, or a title when several documents have that type`);
        }
      });
    }
  }

  function checkRanges(value, path, where) {
    if (!value || typeof value !== 'object') return;
    if (value.min >= value.max) fail(path, `${where}: min must be below max`);
    if (value.reference > value.max) fail(path, `${where}: reference must not be above max`);
    for (const [key, item] of Object.entries(value)) checkRanges(item, path, `${where}/${key}`);
  }

  // A tag in `@type` marks the point that holds a common reading. Tags of other
  // vocabularies may stand next to it.
  function checkTags(properties, path, category, { categories, readings }) {
    const list = categories[category].readings;
    const used = new Map(); // reading name -> point
    for (const [point, property] of Object.entries(properties)) {
      const where = `properties/${point}`;
      const tags = [property?.['@type'] ?? []].flat().filter(type => typeof type === 'string' && type.startsWith('modpoll:'));
      if (tags.length > 1) fail(path, `${where}/@type: more than one reading tag`);
      if (!tags.length && path.endsWith('/model.tm.json') && property?.const === undefined) {
        fail(path, `${where}: a default Thing Model holds only tagged common readings and identity points`);
      }
      for (const tag of tags) {
        const name = tag.slice(readingTag.length);
        const key = tag.startsWith(readingTag) ? readingKey(name, readings) : undefined;
        if (!key) {
          fail(path, `${where}/@type: ${tag} is not a reading tag of readings.yaml`);
          continue;
        }
        const { units, variantOf } = readings[key];
        if (!list.includes(key) && !list.includes(variantOf)) fail(path, `${where}/@type: ${name} is not on the list of ${category}`);
        const { unit } = property;
        if (units.length ? !units.includes(unit) : unit !== undefined) {
          fail(path, `${where}/unit: ${name} allows ${units.join(', ') || 'no unit'}, not ${unit ?? 'no unit'}`);
        }
        if (used.has(name)) fail(path, `${where}/@type: ${name} is already on ${used.get(name)}`);
        else used.set(name, point);
      }
    }
    // Readings that must not stand together in one Thing Model.
    const places = new Map(); // listed reading -> the variant that takes its place
    for (const [name, point] of used) {
      const where = `properties/${point}/@type`;
      const { variantOf } = readings[readingKey(name, readings)];
      if (used.has(variantOf)) fail(path, `${where}: ${name} is a variant next to its listed reading ${variantOf} (${used.get(variantOf)})`);
      if (variantOf) {
        // The tariffs of one reading take its place together.
        const variant = readingKey(name, readings);
        const other = places.get(variantOf);
        if (other && other !== variant) fail(path, `${where}: ${name} takes the place of ${variantOf}, as ${other} does`);
        else places.set(variantOf, variant);
      }
      const [quantity, direction] = name.split('/');
      if (direction !== 'sum' && direction !== 'unstated') continue;
      const single = [...used.keys()].find(other => other.startsWith(`${quantity}/import/`) || other.startsWith(`${quantity}/export/`));
      if (single) fail(path, `${where}: ${name} stands next to ${single} (${used.get(single)})`);
    }
  }

  function checkUrl(url, path) {
    const source = URL.parse(url);
    if (!source || source.protocol !== 'https:' || source.username || source.password) {
      fail(path, `expected a valid HTTPS URL without credentials: ${url}`);
    }
  }

  function readJsonObject(path) {
    let value;
    try {
      value = JSON.parse(read(path));
    } catch (error) {
      fail(path, `invalid JSON: ${error.message}`);
      return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(path, 'expected a JSON object');
      return null;
    }
    return value;
  }

  // Thing Models and their simulation data live next to product.yaml: the
  // default one and any further `model.<name>`. The static checks validate the
  // data against modpoll-wot.
  function checkModels(directory, category, lists) {
    const found = [];
    for (const path of files) {
      const match = path.startsWith(directory) && modelFile.exec(path.slice(directory.length));
      if (match) found.push({ path, name: match[1], kind: match[2] });
    }
    for (const { path, name, kind } of found) {
      allowedFiles.add(path);
      if (name !== undefined && !modelName.test(name)) {
        fail(path, 'expected model.<name>.tm.json or model.<name>.data.json with a lower-case kebab-case name');
        continue;
      }
      const stem = `${directory}model${name === undefined ? '' : `.${name}`}`;
      if (kind === 'data') {
        if (!files.has(`${stem}.tm.json`)) fail(path, `simulation data needs ${stem.slice(directory.length)}.tm.json`);
        continue;
      }
      if (name !== undefined && !files.has(`${directory}model.tm.json`)) fail(path, 'a further Thing Model needs model.tm.json');
      guard(path, () => checkModel(path, `${stem}.data.json`, category, lists));
    }
  }

  function checkModel(modelPath, dataPath, category, lists) {
    const model = readJsonObject(modelPath);
    if (!model) return;
    if (model['@type'] !== 'tm:ThingModel' || !model.properties || typeof model.properties !== 'object') {
      fail(modelPath, 'expected a Thing Model with properties');
      return;
    }
    if (lists.readings && Object.hasOwn(lists.categories, category)) checkTags(model.properties, modelPath, category, lists);
    if (!files.has(dataPath)) return;
    const data = readJsonObject(dataPath);
    if (!data) return;
    if (data.version !== '1') fail(dataPath, 'expected simulation data version "1"');
    const names = [
      ...['initial', 'generators', 'bindings'].flatMap(section => Object.keys(data[section] ?? {})),
      ...Object.values(data.bindings ?? {}),
    ];
    const unknown = names.filter(name => !Object.hasOwn(model.properties, name));
    if (unknown.length) fail(dataPath, `unknown properties ${unknown.join(', ')}`);
  }

  // The form of verification records; the static checks mention lapsed entries.
  function checkRecords(directory, validate) {
    const path = `${directory}verification.yaml`;
    if (!files.has(path)) return;
    allowedFiles.add(path);
    const records = readYaml(path, validate);
    if (!records) return;
    checkText(records, path);
    for (const { evidence } of records) checkUrl(evidence, path);
  }

  function checkProduct(path, directory, manufacturer, product, lists, seen) {
    const { categories, manufacturers } = lists;
    if (!Object.hasOwn(manufacturers, manufacturer)) fail(path, `manufacturer ${manufacturer} is not listed in manufacturers.yaml`);
    if (!Object.hasOwn(categories, product.category)) fail(path, `category ${product.category} is not listed in categories.yaml`);
    // A model number and its aliases are search keys: none may name another product.
    for (const name of [product.modelNumber, ...(product.aliases ?? [])]) {
      const key = `${manufacturer}\0${name.toLowerCase()}`;
      const owner = seen.get(key);
      if (owner && owner !== path) fail(path, `${name} is already used by ${owner}`);
      else seen.set(key, path);
    }
    checkText(product, path);
    checkDefaults(product.communication, path);
    checkAttributes(product, path);
    const documentUrls = new Set();
    for (const document of product.documents) {
      if (document.url) {
        documentUrls.add(document.url);
        checkUrl(document.url, path);
        continue;
      }
      // A document that is no longer published is cited by its hash alone.
      if (!document.path) continue;
      const asset = directory + document.path;
      if (!files.has(asset) || allowedFiles.has(asset) ||
          !readFileSync(fileUrl(asset)).subarray(0, 5).equals(Buffer.from('%PDF-'))) {
        fail(path, `invalid, missing or duplicate document ${document.path}`);
      } else {
        allowedFiles.add(asset);
      }
    }
    for (const [index, image] of (product.images ?? []).entries()) {
      const asset = directory + image.path;
      const number = String(index + 1).padStart(2, '0');
      const kind = imagePath.exec(image.path);
      if (!kind || kind[1] !== number || !files.has(asset)) {
        fail(path, `expected image images/${number}.svg or images/${number}.webp`);
        continue;
      }
      allowedFiles.add(asset);
      checkUrl(image.source.url, path);
      if (kind[2] === 'webp') {
        // A photograph comes from a page or file of the manufacturer, named by its address.
        guard(asset, () => checkPhoto(asset));
        continue;
      }
      // An illustration is drawn from a listed document, so its source is traceable.
      if (!documentUrls.has(image.source.url)) fail(path, `image ${image.path} source is not one of the documents`);
      guard(asset, () => checkIllustration(asset));
    }
    checkModels(directory, product.category, lists);
    checkRecords(directory, lists.validateRecords);
    count++;
  }

  for (const path of files) {
    if (!lstatSync(fileUrl(path)).isFile()) fail(path, 'expected a regular file');
  }
  const lists = {};
  guard('catalog', () => {
    lists.categories = readYaml('categories.yaml', validator('categories'));
    lists.manufacturers = readYaml('manufacturers.yaml', validator('manufacturers'));
    lists.readings = readYaml('readings.yaml', validator('readings'));
    if (lists.readings && lists.categories) checkReadings(lists.categories, lists.readings);
    const presets = readYaml('simulation-presets.yaml', validator('simulation-presets'));
    if (presets) checkPresets(presets);
    if (presets && lists.categories) {
      const unknown = Object.keys(presets).filter(key => key !== 'default' && !Object.hasOwn(lists.categories, key));
      if (unknown.length) fail('simulation-presets.yaml', `unknown categories ${unknown.join(', ')}`);
    }
  });
  if (lists.categories && lists.manufacturers) {
    const validateProduct = validator('product');
    lists.validateRecords = validator('verification');
    const seen = new Map();
    for (const path of [...files].sort()) {
      const match = path.match(productPath);
      if (!match) continue;
      allowedFiles.add(path);
      const product = readYaml(path, validateProduct);
      if (product) guard(path, () => checkProduct(path, path.slice(0, -'product.yaml'.length), match[1], product, lists, seen));
    }
    if (count === 0 && errors.length === 0) fail('products', 'No product records found');
  }
  for (const path of files) {
    if (!allowedFiles.has(path)) fail(path, 'Unexpected public file');
  }
  return { errors, count };
}
