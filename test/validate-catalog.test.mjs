// The validator is the gate for safety and traceability, so each rule is shown
// to reject the bad data it exists for, not only to accept good data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse, stringify } from 'yaml';
import { listFiles, validateCatalog } from '../scripts/catalog-rules.mjs';

const repository = new URL('../', import.meta.url);
const documentUrl = 'https://example.com/datasheet.pdf';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8" fill="none" stroke="#000"/></svg>';
const directories = [];

/** A WebP container with the given chunks, enough for the structure rules. */
function webp(...chunks) {
  const body = Buffer.concat(chunks.map(([id, size]) => {
    const payload = Buffer.alloc(size + (size & 1));
    const head = Buffer.alloc(8);
    head.write(id, 0, 'latin1');
    head.writeUInt32LE(size, 4);
    return Buffer.concat([head, payload]);
  }));
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, body]);
}
const photo = webp(['VP8L', 11]);
const photoSource = { url: 'https://example.com/photo.jpg', reference: 'product page' };

function baseProduct() {
  return {
    modelNumber: 'TEST-1',
    category: 'analog-input-module',
    description: 'A test module.',
    communication: { protocols: ['modbus-tcp'] },
    documents: [{ type: 'datasheet', title: 'Datasheet', url: documentUrl, reference: 'page 1' }],
  };
}

function image(overrides = {}) {
  return {
    path: 'images/01.svg',
    alt: 'Front view',
    view: 'front-orthographic',
    source: { url: documentUrl, reference: 'figure 1' },
    rights: 'Independently drawn.',
    ...overrides,
  };
}

/** A catalog in a temporary directory: the real lists and schemas plus one product. */
function catalog(product = baseProduct(), extra = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'catalog-'));
  directories.push(directory);
  for (const name of ['schema', 'categories.yaml', 'readings.yaml', 'manufacturers.yaml', 'simulation-presets.yaml']) {
    cpSync(new URL(name, repository), join(directory, name), { recursive: true });
  }
  const write = (path, content) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  };
  write('products/advantech/test-1/product.yaml', typeof product === 'string' ? product : stringify(product));
  for (const [path, content] of Object.entries(extra)) write(path, content);
  const root = pathToFileURL(`${directory}/`);
  return { directory, root, write, run: () => validateCatalog(root, listFiles(root)) };
}

function problems(product, extra) {
  return catalog(product, extra).run().errors.join('\n');
}

after(() => directories.forEach(directory => rmSync(directory, { recursive: true, force: true })));

describe('accepts good data', () => {
  it('a minimal product', () => {
    const { errors, count } = catalog().run();
    assert.deepEqual(errors, []);
    assert.equal(count, 1);
  });

  it('a product with a passive illustration drawn from a listed document', () => {
    const { errors } = catalog({ ...baseProduct(), images: [image()] }, { 'products/advantech/test-1/images/01.svg': svg }).run();
    assert.deepEqual(errors, []);
  });

  it('the real catalog', () => {
    const { errors, count } = validateCatalog(repository);
    assert.deepEqual(errors, []);
    assert.ok(count > 0);
  });
});

/** A meter that cites a datasheet, a current manual listed as `other` and an older manual. */
function meter(attributes, documents = []) {
  const document = (type, title) => ({ type, title, url: `https://example.com/${type}.pdf`, reference: 'page 1' });
  return {
    ...baseProduct(),
    category: 'three-phase-meter',
    documents: [document('datasheet', 'Datasheet'), document('other', 'User Manual 2026'), document('manual', 'User Manual 2019'), ...documents],
    ...(attributes && { attributes }),
  };
}

const source = (document = 'datasheet') => ({ document, reference: 'Page 2, specification table' });
const known = (value, rest = {}) => ({ value, sources: [source()], ...rest });

describe('accepts meter attributes', () => {
  const accepted = attributes => assert.deepEqual(catalog(meter(attributes)).run().errors, []);

  it('a meter without attributes', () => accepted(undefined));

  it('every field', () => {
    accepted({
      wiring: known(['1P2W', '1P3W', '1P4W', '2P3W', '3P3W', '3P4W'], { choice: 'configurable' }),
      currentConnection: known(['direct', 'transformer'], { choice: 'ordered' }),
      ratedVoltage: known([{ ln: 120 }, { ll: 400 }], { choice: 'unstated' }),
      ratedCurrent: known([{ reference: 5, max: 45 }]),
      modbusAvailability: known('ordering-option'),
      accuracyClass: known(['0.1S', '0.2S', '0.5S', '0.5', '1', '2', 'A', 'B', 'C'], { note: 'All hold together.' }),
      mounting: known(['din-rail', 'panel', 'wall'], { choice: 'ordered' }),
      dimensions: known({ width: 18, height: 118, depth: 64 }),
      operatingTemperature: known([{ min: -25, max: 55 }, { min: -40, max: 70 }], { choice: 'ordered' }),
      energyDirection: known('import-export'),
      pulseOutputs: known(2),
      digitalInputs: known(0),
      digitalOutputs: { unknown: 'The datasheet states none', note: 'Page 1 names pulse outputs only.' },
    });
  });

  it('monitoring with several values and no note', () => accepted({ monitoring: known(['demand', 'harmonics', 'events']) }));

  it('values that depend on another choice, and dimensions without a depth', () => {
    accepted({
      ratedCurrent: known([{ reference: 1, max: 6 }, { reference: 5, max: 6 }], { choice: 'configurable' }),
      accuracyClass: known(['1', 'B', '0.5S', 'C'], { condition: 'Class 1 and B at 1 A, 0.5S and C at 5 A' }),
      dimensions: known({ width: 90, height: 101.5 }, { note: 'The drawing prints three depths.' }),
    });
  });

  it('voltage ranges, and an unknown voltage', () => {
    accepted({ ratedVoltage: known([{ ln: { min: 57.7, max: 240 }, ll: { min: 100, max: 415 } }]) });
    accepted({ ratedVoltage: { unknown: 'Page 2 prints "110 V or 230 V" without a reference' } });
  });

  it('sources in two manuals that are told apart by their type', () => {
    accepted({ pulseOutputs: { value: 2, sources: [source('other'), source('manual')] } });
  });

  it('a source that names one of two documents of the same type by title', () => {
    const product = meter({ pulseOutputs: { value: 2, sources: [source('Notice of discontinuation, 15 January 2026')] } }, [
      { type: 'other', title: 'Notice of discontinuation, 15 January 2026', url: 'https://example.com/notice.pdf', reference: 'page 1', retrievedAt: '2026-01-31' },
    ]);
    product.specs = [{ label: 'Availability', value: 'Discontinued according to the manufacturer; successor Example 200' }];
    assert.deepEqual(catalog(product).run().errors, []);
  });

  it('a document with an edition', () => {
    const product = baseProduct();
    product.documents[0].edition = 'V1.1, 2023';
    assert.deepEqual(catalog(product).run().errors, []);
  });
});

describe('rejects bad meter attributes', () => {
  const refused = (attributes, message, documents) => assert.match(problems(meter(attributes, documents)), message);
  const at = path => `products/advantech/test-1/product\\.yaml(:\\d+)?: /?attributes${path}`;

  it('an unknown field or value', () => {
    refused({ phases: known(3) }, new RegExp(`${at('')} must NOT have additional properties \\(phases\\)`));
    for (const [field, value] of [
      ['wiring', ['3P5W']], ['currentConnection', ['ct']], ['modbusAvailability', 'optional'], ['accuracyClass', [1]],
      ['mounting', ['rail']], ['energyDirection', 'export'], ['monitoring', ['flicker']],
    ]) {
      refused({ [field]: known(value) }, new RegExp(`${at(`/${field}/value`)}(/0)? must be equal to one of the allowed values`));
    }
    refused({ energyDirection: known('import', { choice: 'ordered' }) }, new RegExp(`${at('/energyDirection')} .*\\(choice\\)`));
  });

  it('a number out of range, an empty list or an incomplete value', () => {
    for (const [field, value] of [
      ['ratedVoltage', [{ ln: 0 }]], ['ratedVoltage', [{}]], ['ratedVoltage', [{ ln: { min: 100 } }]], ['ratedCurrent', [{ max: 6 }]],
      ['dimensions', {}], ['dimensions', { width: -1 }], ['pulseOutputs', -1], ['digitalInputs', 1.5], ['monitoring', []],
    ]) {
      refused({ [field]: known(value) }, new RegExp(at(`/${field}/value`)));
    }
  });

  it('both value and unknown, or neither', () => {
    refused({ pulseOutputs: known(2, { unknown: 'Not stated' }) }, new RegExp(`${at('/pulseOutputs')}: needs either value or unknown`));
    refused({ pulseOutputs: { note: 'Nothing' } }, new RegExp(`${at('/pulseOutputs')}: needs either value or unknown`));
  });

  it('a value without a source, or a source for no value', () => {
    refused({ pulseOutputs: { value: 2 } }, new RegExp(`${at('/pulseOutputs')} must have property sources`));
    refused({ pulseOutputs: { value: 2, sources: [] } }, new RegExp(`${at('/pulseOutputs/sources')} must NOT have fewer than 1 items`));
    refused({ pulseOutputs: { unknown: 'Not stated', sources: [source()] } }, new RegExp(`${at('/pulseOutputs')} must have property value`));
  });

  it('a source that matches no document or several', () => {
    const second = { type: 'manual', title: 'User Manual 2019', url: 'https://example.com/second.pdf', reference: 'page 1' };
    const cite = document => ({ pulseOutputs: { value: 2, sources: [source(), source(document)] } });
    const message = text => new RegExp(`${at('/pulseOutputs/sources/1/document')}: ${text}`);
    refused(cite('protocol'), message('protocol matches no document'));
    refused(cite('User Manual 2026'), message('User Manual 2026 matches no document'));
    refused(cite('manual'), message('manual matches 2 documents'), [{ ...second, title: 'Another' }]);
    refused(cite('User Manual 2019'), message('User Manual 2019 matches 2 documents'), [second]);
  });

  it('several values without choice, condition or note', () => {
    refused({ wiring: known(['1P2W', '3P4W']) }, new RegExp(`${at('/wiring')}: several values need choice, condition or note`));
  });

  it('choice together with condition', () => {
    refused({ wiring: known(['1P2W', '3P4W'], { choice: 'ordered', condition: 'By version.' }) }, new RegExp(`${at('/wiring')}: has choice and condition`));
  });

  it('min that is not below max', () => {
    refused({ operatingTemperature: known([{ min: 55, max: 55 }]) }, new RegExp(`${at('/operatingTemperature/value/0')}: min must be below max`));
    refused({ ratedVoltage: known([{ ll: { min: 415, max: 100 } }]) }, new RegExp(`${at('/ratedVoltage/value/0/ll')}: min must be below max`));
  });

  it('attributes of a product that is not a meter', () => {
    const product = { ...meter({ pulseOutputs: known(2) }), category: 'digital-io-module' };
    assert.match(problems(product), /product\.yaml: attributes are only for single-phase-meter and three-phase-meter/);
  });
});

describe('rejects bad records', () => {
  it('reports every problem in one pass, with the line of YAML errors', () => {
    const text = problems({ ...baseProduct(), category: 'nonexistent', communication: { protocols: ['modbus-tcp'], defaults: { serial: { unitId: 1, baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1 }, reference: 'page 2' } } });
    assert.match(text, /category nonexistent is not listed/);
    assert.match(text, /serial defaults need the modbus-rtu or modbus-ascii protocol/);
    const bad = problems('modelNumber: TEST-1\ncategory: analog-input-module\nunknownField: 1\n');
    assert.match(bad, /product\.yaml:\d+: .*must NOT have additional properties \(unknownField\)/s);
  });

  it('an unlisted manufacturer', () => {
    const { directory, run } = catalog();
    mkdirSync(join(directory, 'products/nobody/test-1'), { recursive: true });
    writeFileSync(join(directory, 'products/nobody/test-1/product.yaml'), stringify(baseProduct()));
    assert.match(run().errors.join('\n'), /manufacturer nobody is not listed/);
  });

  it('a duplicate model number or an alias that names another product', () => {
    const { write, run } = catalog();
    write('products/advantech/test-2/product.yaml', stringify({ ...baseProduct(), modelNumber: 'test-1' }));
    assert.match(run().errors.join('\n'), /test-1 is already used by/);
    write('products/advantech/test-2/product.yaml', stringify({ ...baseProduct(), modelNumber: 'TEST-2', aliases: ['Test-1'] }));
    assert.match(run().errors.join('\n'), /Test-1 is already used by/);
  });

  it('text that is not trimmed NFC', () => {
    assert.match(problems({ ...baseProduct(), description: 'trailing space ' }), /\/description must be trimmed NFC/);
    assert.match(problems({ ...baseProduct(), specs: [{ label: 'Café', value: '1' }] }), /\/specs\/0\/label must be trimmed NFC/);
  });

  it('serial defaults without a serial protocol and TCP defaults without TCP', () => {
    const product = baseProduct();
    product.communication = { protocols: ['modbus-rtu'], defaults: { tcp: { port: 502, unitId: 1 }, reference: 'page 2' } };
    assert.match(problems(product), /TCP defaults need the modbus-tcp protocol/);
  });
});

describe('rejects unsafe or untraceable sources', () => {
  for (const [name, url, message] of [
    ['a plain HTTP link', 'http://example.com/datasheet.pdf', /\/documents\/0\/url must match pattern/],
    ['a link with credentials', 'https://user:secret@example.com/datasheet.pdf', /HTTPS URL without credentials/],
  ]) {
    it(name, () => {
      const product = baseProduct();
      product.documents[0].url = url;
      assert.match(problems(product), message);
    });
  }

  it('a committed document that is missing or not a PDF', () => {
    const product = baseProduct();
    product.documents = [{ type: 'datasheet', title: 'Datasheet', path: 'documents/ds.pdf', reference: 'page 1', rights: 'Redistributable' }];
    assert.match(problems(product), /invalid, missing or duplicate document documents\/ds\.pdf/);
    assert.match(problems(product, { 'products/advantech/test-1/documents/ds.pdf': 'not a pdf' }), /invalid, missing or duplicate document/);
    assert.deepEqual(catalog(product, { 'products/advantech/test-1/documents/ds.pdf': '%PDF-1.7\n' }).run().errors, []);
  });

  it('an illustration whose source is not a listed document', () => {
    const product = { ...baseProduct(), images: [image({ source: { url: 'https://example.com/other.pdf', reference: 'figure 1' } })] };
    assert.match(problems(product, { 'products/advantech/test-1/images/01.svg': svg }), /source is not one of the documents/);
  });

  it('an illustration that is missing or numbered out of order', () => {
    assert.match(problems({ ...baseProduct(), images: [image()] }), /expected image images\/01\.svg or images\/01\.webp/);
    assert.match(problems({ ...baseProduct(), images: [image({ path: 'images/02.svg' })] }, { 'products/advantech/test-1/images/02.svg': svg }), /expected image images\/01\.svg or images\/01\.webp/);
  });
});

describe('photographs', () => {
  const key = 'products/advantech/test-1/images/01.webp';
  const product = (overrides = {}) => ({ ...baseProduct(), images: [image({ path: 'images/01.webp', source: photoSource, rights: 'Manufacturer photo.', ...overrides })] });
  it('accepts a still WebP photo from an address that is not a listed document', () => {
    assert.deepEqual(catalog(product(), { [key]: photo }).run().errors, []);
  });
  it('rejects a photo that is not a WebP file', () => {
    assert.match(problems(product(), { [key]: Buffer.from('\xff\xd8\xff\xe0 jpeg') }), /images\/01\.webp: expected a WebP photo/);
  });
  it('rejects metadata, animation data and unknown chunks', () => {
    for (const id of ['EXIF', 'XMP ', 'ICCP', 'ANIM']) {
      assert.match(problems(product(), { [key]: webp(['VP8L', 11], [id, 8]) }), new RegExp(`photo has a ${id.trim()} chunk`));
    }
  });
  it('rejects a photo that is too large', () => {
    assert.match(problems(product(), { [key]: webp(['VP8L', 600 * 1024]) }), /photo larger than 512 KiB/);
  });
  it('rejects a photo whose source is not an HTTPS address', () => {
    assert.match(problems(product({ source: { url: 'http://example.com/photo.jpg', reference: 'page' } }), { [key]: photo }), /source\/url must match pattern/);
  });
});

describe('rejects active illustrations', () => {
  const header = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"';
  const cases = {
    'a script': `<svg ${header}><script>alert(1)</script></svg>`,
    'a foreignObject': `<svg ${header}><foreignObject/></svg>`,
    'an event handler': `<svg ${header}><rect onload="x()" x="1" y="1" width="1" height="1"/></svg>`,
    'a link': `<svg ${header}><a href="https://example.com"><rect x="1" y="1" width="1" height="1"/></a></svg>`,
    'a style attribute': `<svg ${header}><rect style="fill:red" x="1" y="1" width="1" height="1"/></svg>`,
    'an external fill reference': `<svg ${header}><rect fill="url(#x)" x="1" y="1" width="1" height="1"/></svg>`,
    'a doctype with an entity': `<!DOCTYPE svg [<!ENTITY a "b">]><svg ${header}/>`,
    'a nested svg': `<svg ${header}><svg ${header}/></svg>`,
    'a missing viewBox': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'malformed XML': `<svg ${header}><rect></svg>`,
  };
  for (const [name, content] of Object.entries(cases)) {
    it(name, () => {
      const product = { ...baseProduct(), images: [image()] };
      const expected = name === 'malformed XML' ? /images\/01\.svg: .*unexpected close tag/ : /images\/01\.svg: expected a passive SVG illustration/;
      assert.match(problems(product, { 'products/advantech/test-1/images/01.svg': content }), expected);
    });
  }
});

/** A list of the real catalog with one change. */
function changed(name, change) {
  const value = parse(readFileSync(new URL(name, repository), 'utf8'));
  change(value);
  return { [name]: stringify(value) };
}

describe('rejects categories without common readings', () => {
  for (const field of ['boundary', 'readings']) {
    it(`a category without ${field}`, () => {
      const extra = changed('categories.yaml', categories => delete categories['digital-io-module'][field]);
      assert.match(problems(baseProduct(), extra), new RegExp(`categories\\.yaml:\\d+: /digital-io-module must have required property '${field}'`));
    });
  }

  it('a list entry that is not in the dictionary', () => {
    const extra = changed('categories.yaml', categories => categories['digital-io-module'].readings.push('door-state'));
    assert.match(problems(baseProduct(), extra), /categories\.yaml: digital-io-module\.readings: door-state is not in readings\.yaml/);
  });

  it('a variantOf that names no reading', () => {
    const extra = changed('readings.yaml', readings => (readings['voltage/l1-l2'].variantOf = 'voltage/l9-n'));
    assert.match(problems(baseProduct(), extra), /readings\.yaml: voltage\/l1-l2\.variantOf: voltage\/l9-n is not a reading/);
  });
});

/** A Thing Model with one point for each entry: name -> extra property fields. */
function thingModel(points) {
  const properties = Object.fromEntries(Object.entries(points).map(([name, fields]) => [name, { type: 'number', ...fields }]));
  return JSON.stringify({ '@type': 'tm:ThingModel', properties });
}

const tagged = (name, unit, fields = {}) => ({ '@type': `modpoll:reading/${name}`, ...(unit && { unit }), ...fields });
const modelPath = 'products/advantech/test-1/model.tm.json';

/** A three-phase meter with the given points in its default Thing Model. */
const meterModel = points => catalog(meter(), { [modelPath]: thingModel(points) });
const modelProblems = points => meterModel(points).run().errors.join('\n');

describe('accepts reading tags', () => {
  const accepted = points => assert.deepEqual(meterModel(points).run().errors, []);

  it('tags on the list, an untagged identity point and an untagged point', () => {
    accepted({ U1: tagged('voltage/l1-n', 'V'), PF: tagged('power-factor/total'), CODE: { const: 7 }, OTHER: {} });
  });

  it('a tag of another vocabulary next to a reading tag', () => {
    accepted({ U1: { '@type': ['saref:Voltage', 'modpoll:reading/voltage/l1-n'], unit: 'V' }, T: { '@type': 'saref:Temperature' } });
  });

  it('variants in place of listed readings, and each tariff where there is no total', () => {
    accepted({
      U12: tagged('voltage/l1-l2', 'V'),
      T1: tagged('active-energy/import/tariff-1', 'kWh'),
      T2: tagged('active-energy/import/tariff-2', 'kWh'),
      E: tagged('active-energy/export/total', 'kWh'),
      R: tagged('reactive-energy/sum/total', 'kvarh'),
    });
  });

  it('channels, also from 0', () => {
    const points = { A: tagged('analog-input/channel-0', 'count'), B: tagged('analog-input/channel-12', 'V') };
    assert.deepEqual(catalog(baseProduct(), { [modelPath]: thingModel(points) }).run().errors, []);
  });
});

describe('rejects reading tags', () => {
  const at = (point, message) => new RegExp(`model\\.tm\\.json: properties/${point}/${message}`);

  it('a reading that is not on the list of the category', () => {
    assert.match(modelProblems({ A: tagged('analog-input/channel-1', 'V') }),
      at('A', '@type: analog-input/channel-1 is not on the list of three-phase-meter'));
  });

  for (const tag of ['modpoll:reading/voltage/l9-n', 'modpoll:reading/analog-input/channel-01', 'modpoll:reading/analog-input/channel-<n>', 'modpoll:other']) {
    it(`${tag}, which names no reading`, () => {
      assert.match(modelProblems({ A: { '@type': tag } }), at('A', `@type: ${tag} is not a reading tag of readings\\.yaml`));
    });
  }

  it('two reading tags on one point', () => {
    const point = { '@type': ['modpoll:reading/current/l1', 'modpoll:reading/current/l2'], unit: 'A' };
    assert.match(modelProblems({ A: point }), at('A', '@type: more than one reading tag'));
  });

  it('a reading used twice', () => {
    assert.match(modelProblems({ A: tagged('current/l1', 'A'), B: tagged('current/l1', 'A') }),
      at('B', '@type: current/l1 is already on A'));
  });

  it('a unit the dictionary does not allow', () => {
    assert.match(modelProblems({ A: tagged('current/l1', 'mA') }), at('A', 'unit: current/l1 allows A, kA, not mA'));
    assert.match(modelProblems({ A: tagged('current/l1') }), at('A', 'unit: current/l1 allows A, kA, not no unit'));
    assert.match(modelProblems({ A: tagged('power-factor/total', '%') }), at('A', 'unit: power-factor/total allows no unit, not %'));
  });

  it('a variant next to its listed reading, also a tariff next to the total', () => {
    assert.match(modelProblems({ A: tagged('voltage/l1-n', 'V'), B: tagged('voltage/l1-unstated', 'V') }),
      at('B', '@type: voltage/l1-unstated is a variant next to its listed reading voltage/l1-n \\(A\\)'));
    assert.match(modelProblems({ A: tagged('active-energy/import/tariff-1', 'kWh'), B: tagged('active-energy/import/total', 'kWh') }),
      at('A', '@type: active-energy/import/tariff-1 is a variant next to its listed reading active-energy/import/total \\(B\\)'));
  });

  for (const [first, second] of [['sum/total', 'export/total'], ['unstated/total', 'export/tariff-2'], ['sum/total', 'import/tariff-1']]) {
    it(`${first} next to ${second}`, () => {
      const points = { A: tagged(`reactive-energy/${first}`, 'varh'), B: tagged(`reactive-energy/${second}`, 'varh') };
      assert.match(modelProblems(points), at('A', `@type: reactive-energy/${first} stands next to reactive-energy/${second} \\(B\\)`));
    });
  }

  it('an untagged point that is no identity point, where only common readings are allowed', () => {
    const { root } = meterModel({ A: tagged('current/l1', 'A'), CODE: { const: 7 }, OTHER: {} });
    const { errors } = validateCatalog(root, listFiles(root), { commonReadingsOnly: true });
    assert.deepEqual(errors, [`${modelPath}: properties/OTHER: a default Thing Model holds only tagged common readings and identity points`]);
  });
});

const product = 'products/advantech/test-1';
const simulationData = names => JSON.stringify({ version: '1', initial: Object.fromEntries(names.map(name => [name, 1])) });

describe('further Thing Models', () => {
  const run = files => catalog(meter(), files).run().errors;
  const base = { [modelPath]: thingModel({ A: tagged('current/l1', 'A') }) };

  it('accepts one with untagged points, with and without simulation data', () => {
    const further = thingModel({ A: tagged('current/l1', 'A'), OTHER: {} });
    assert.deepEqual(run({ ...base, [`${product}/model.full.tm.json`]: further }), []);
    assert.deepEqual(run({ ...base, [`${product}/model.firmware-2.tm.json`]: further, [`${product}/model.firmware-2.data.json`]: simulationData(['A', 'OTHER']) }), []);
    const { root } = catalog(meter(), { ...base, [`${product}/model.full.tm.json`]: further });
    assert.deepEqual(validateCatalog(root, listFiles(root), { commonReadingsOnly: true }).errors, []);
  });

  it('refuses one without the default Thing Model', () => {
    assert.deepEqual(run({ [`${product}/model.full.tm.json`]: thingModel({ A: {} }) }),
      [`${product}/model.full.tm.json: a further Thing Model needs model.tm.json`]);
  });

  for (const name of ['model.Full.tm.json', 'model.firmware_2.tm.json', 'model.a.b.tm.json', 'model..tm.json', 'model.-x.data.json']) {
    it(`refuses the malformed name ${name}`, () => {
      assert.deepEqual(run({ ...base, [`${product}/${name}`]: '{}' }),
        [`${product}/${name}: expected model.<name>.tm.json or model.<name>.data.json with a lower-case kebab-case name`]);
    });
  }

  it('checks each file and names it', () => {
    const errors = run({
      ...base,
      [`${product}/model.full.tm.json`]: thingModel({ A: tagged('current/l1', 'mA') }),
      [`${product}/model.full.data.json`]: simulationData(['B']),
      [`${product}/model.other.data.json`]: simulationData([]),
    }).join('\n');
    assert.match(errors, /model\.full\.tm\.json: properties\/A\/unit: current\/l1 allows A, kA, not mA/);
    assert.match(errors, /model\.full\.data\.json: unknown properties B/);
    assert.match(errors, /model\.other\.data\.json: simulation data needs model\.other\.tm\.json/);
  });

  it('runs the W3C check on each file', () => {
    const invalid = JSON.stringify({ '@context': 'https://www.w3.org/2022/wot/td/v1.1', '@type': 'tm:ThingModel', title: 'Test', properties: { A: { type: 'text' } } });
    const { directory } = catalog(meter(), { [`${product}/model.full.tm.json`]: invalid });
    const script = fileURLToPath(new URL('scripts/check-wot.mjs', repository));
    const result = spawnSync(process.execPath, [script, directory], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /✗ advantech\/test-1\/model\.full\.tm\.json/);
  });
});

const recordPath = `${product}/verification.yaml`;
const fingerprint = `pf1:${'a'.repeat(64)}`;
const record = (changes = {}) => ({
  date: '2026-01-31',
  firmware: '1.02',
  evidence: 'https://example.com/hardware-report',
  points: [
    { name: 'V_L1_N', fingerprint, confirmed: true, unit: 'V' },
    { name: 'METER_CODE', fingerprint: `pf1:${'c'.repeat(64)}`, const: 137 },
  ],
  ...changes,
});
const recordProblems = records => problems(baseProduct(), { [recordPath]: stringify(records) });

describe('verification records', () => {
  it('accepts complete records, also without firmware and with a confirmed value without unit', () => {
    const second = record({ points: [{ name: 'PF', fingerprint, confirmed: true }] });
    delete second.firmware;
    assert.equal(recordProblems([record(), second]), '');
  });

  it('accepts 32 points and refuses 33 or none', () => {
    const points = count => Array.from({ length: count }, (_, index) => ({ name: `P${index}`, fingerprint: `pf1:${String(index).padStart(64, '0')}` }));
    assert.equal(recordProblems([record({ points: points(32) })]), '');
    assert.match(recordProblems([record({ points: points(33) })]), /verification\.yaml:\d+: \/0\/points must NOT have more than 32 items/);
    assert.match(recordProblems([record({ points: [] })]), /\/0\/points must NOT have fewer than 1 items/);
  });

  for (const field of ['date', 'evidence', 'points']) {
    it(`refuses a record without ${field}`, () => {
      const without = record();
      delete without[field];
      assert.match(recordProblems([without]), new RegExp(`verification\\.yaml:\\d+: /0 must have required property '${field}'`));
    });
  }

  const point = changes => [record({ points: [{ name: 'A', fingerprint, ...changes }] })];
  const cases = {
    'a malformed fingerprint': [point({ fingerprint: 'pf1:abc' }), /\/0\/points\/0\/fingerprint must match pattern/],
    'a model fingerprint': [point({ fingerprint: `mf1:${'a'.repeat(64)}` }), /\/0\/points\/0\/fingerprint must match pattern/],
    'a point without a name': [point({ name: undefined }), /must have required property 'name'/],
    'confirmed: false': [point({ confirmed: false }), /\/0\/points\/0\/confirmed must be equal to constant/],
    'a unit without a confirmed value': [point({ unit: 'V' }), /\/0\/points\/0 must have property confirmed when property unit is present/],
    'a measured value': [point({ value: 230 }), /must NOT have additional properties \(value\)/],
    'a serial number': [[record({ serialNumber: '1' })], /must NOT have additional properties \(serialNumber\)/],
    'a malformed date': [[record({ date: '31.01.2026' })], /\/0\/date must match pattern/],
    'evidence that is not a public HTTPS link': [[record({ evidence: 'https://user:pass@example.com/report' })], /\/0\/evidence: not a public HTTPS page/],
    'text with outer spaces': [[record({ firmware: ' 1.02' })], /verification\.yaml: \/0\/firmware must be trimmed NFC/],
    'no record': [[], /must NOT have fewer than 1 items/],
    'one record outside a list': [record(), /must be array/],
  };
  for (const [name, [records, expected]] of Object.entries(cases)) {
    it(`refuses ${name}`, () => assert.match(recordProblems(records), expected));
  }
});

describe('instance details, dates and duplicate points in records', () => {
  const named = text => record({ points: [{ name: text, fingerprint }] });
  const fields = {
    firmware: [text => record({ firmware: text }), '/0/firmware'],
    name: [named, '/0/points/0/name'],
    unit: [text => record({ points: [{ name: 'A', fingerprint, confirmed: true, unit: text }] }), '/0/points/0/unit'],
    const: [text => record({ points: [{ name: 'A', fingerprint, const: text }] }), '/0/points/0/const'],
    'const item': [text => record({ points: [{ name: 'A', fingerprint, const: [1, text] }] }), '/0/points/0/const/1'],
    evidence: [text => record({ evidence: `https://example.com/r?at=${encodeURIComponent(text)}` }), '/0/evidence'],
  };
  const details = {
    'an IP address': ['192.168.1.20', 'fe80::1', 'at [2001:db8::5]:502', 'addr:fd00::2'],
    'a MAC address': ['00:1A:2B:3C:4D:5E', '00-1a-2b-3c-4d-5e', '001a.2b3c.4d5e'],
    'a serial port name': ['/dev/ttyUSB0', 'ttyS1', 'COM3', '\\\\.\\com10', '/dev/serial/by-id/x'],
    'an e-mail address': ['someone@example.com'],
  };
  for (const [kind, values] of Object.entries(details)) {
    it(`refuses ${kind} in every text, naming the field and not the value`, () => {
      for (const value of values) {
        for (const [build, where] of Object.values(fields)) {
          const errors = recordProblems([build(value)]);
          assert.ok(errors.includes(`${recordPath}: ${where}: holds ${kind}`), `${where} ${value}: ${errors}`);
          assert.ok(!errors.includes(value), errors);
        }
      }
    });
  }

  it('accepts firmware and constants that only look like addresses', () => {
    for (const text of ['1.02', 'V2.1.3.4 build 7', '2.1.3.4', 'V10.0.0.1', '1.2.3.400', '12:34:56', 'build 2026-01-31 12:00', 'DSP::2', 'COMBO 1', 'ISO8859']) {
      assert.equal(recordProblems([record({ firmware: text })]), '', text);
      assert.equal(recordProblems([named(text.replace(/^2\.1\.3\.4$|^V.*/, 'V_L1'))]), '', text);
    }
  });

  it('takes only a lone v or the word version before four numbers as a version', () => {
    for (const text of ['Version 10.0.0.1', 'version 2.1.3.4', 'fw_v10.0.0.1']) {
      assert.equal(recordProblems([record({ firmware: text })]), '', text);
    }
    for (const text of ['srv192.168.1.20', 'dev192.168.1.20', 'conversion 10.0.0.1']) {
      assert.match(recordProblems([record({ firmware: text })]), /\/0\/firmware: holds an IP address/, text);
    }
  });

  it('takes four numbers for an address when the range, a port or a word says so', () => {
    for (const text of ['10.0.0.1', '172.31.0.9', '127.0.0.1', '169.254.3.4', 'V2.1.3.4:502', 'IP 8.8.8.8', 'host=2.1.3.4']) {
      assert.match(recordProblems([record({ firmware: text })]), /\/0\/firmware: holds an IP address/, text);
    }
    assert.match(recordProblems([named('meter 8.8.8.8')]), /holds an IP address/);
  });

  it('accepts public HTTPS evidence, also with a query', () => {
    for (const evidence of ['https://example.com/r', 'https://forum.example.org:8443/t/12?post=3#photo', 'https://example.com/dev/report']) {
      assert.equal(recordProblems([record({ evidence })]), '', evidence);
    }
  });

  it('takes four public numbers in the path of a link for a version, not elsewhere in it', () => {
    for (const evidence of ['https://example.com/releases/tag/2.1.3.4', 'https://host.example.com/releases/tag/2.1.3.4']) {
      assert.equal(recordProblems([record({ evidence })]), '', evidence);
    }
    for (const evidence of ['https://example.com/r/192.168.1.20', 'https://example.com/ip/8.8.8.8', 'https://example.com/r?v=2.1.3.4',
      'https://8.8.8.8.example.com/r', 'https://example.com/r#2.1.3.4']) {
      assert.match(recordProblems([record({ evidence })]), /\/0\/evidence: holds an IP address/, evidence);
    }
  });

  it('refuses an evidence link over 2048 characters', () => {
    const evidence = `https://example.com/${'a@'.repeat(100_000)}`;
    assert.match(recordProblems([record({ evidence })]), /\/0\/evidence must NOT have more than 2048 characters/);
  });

  it('refuses other evidence links without repeating them', () => {
    for (const evidence of ['https://user:secret@example.com/r', 'https://93.184.216.34/r', 'https://2130706433/r', 'https://[2001:db8::1]/r',
      'https://localhost/r', 'https://localhost./r', 'https://nas/r', 'https://meter.local/r', 'https://a.lan/r', 'https://a.b.internal/r',
      'https://a.corp/r', 'https://nas.home/r', 'https://a.localdomain/r', 'https://a.intranet/r', 'https://a.private/r',
      'https://fritz.box/r', 'https://nas.fritz.box/r', 'https://home.arpa/r', 'https://a.home.arpa/r',
      'https://example.com:0/r', 'https://example.com/a b', 'https:///r']) {
      const errors = recordProblems([record({ evidence })]);
      assert.match(errors, /verification\.yaml: \/0\/evidence: /, evidence);
      assert.ok(!errors.includes(evidence), errors);
    }
  });

  it('accepts a day that has begun somewhere, and refuses a later or missing one', () => {
    const day = offset => new Date(Date.now() + offset * 3600_000).toISOString().slice(0, 10);
    assert.equal(recordProblems([record({ date: day(14) }), record({ date: '2024-02-29' })]), '');
    assert.match(recordProblems([record({ date: day(48) })]), /\/0\/date: lies in the future/);
    assert.match(recordProblems([record({ date: '2026-02-29' })]), /\/0\/date: does not exist/);
  });

  it('refuses the same point twice in one record, by fingerprint or by name', () => {
    const other = `pf1:${'b'.repeat(64)}`;
    const two = (first, second) => record({ points: [first, second] });
    assert.equal(recordProblems([two({ name: 'A', fingerprint }, { name: 'B', fingerprint: other }), record()]), '');
    for (const second of [{ name: 'B', fingerprint }, { name: 'A', fingerprint: other }]) {
      assert.match(recordProblems([two({ name: 'A', fingerprint }, second)]), /\/0\/points\/1: the same point as \/0\/points\/0/);
    }
  });
});

describe('rejects simulation presets that can never apply', () => {
  const tail = 'default:\n  - { type: boolean, value: true }\n';
  it('a duplicate rule or a specific rule after a general one', () => {
    const duplicate = 'three-phase-meter:\n  - { unit: VAh, value: 1 }\n  - { unit: VAh, value: 2 }\n' + tail;
    assert.match(problems(baseProduct(), { 'simulation-presets.yaml': duplicate }), /three-phase-meter: rule 2 is never used, rule 1 matches first/);
    const shadowed = 'three-phase-meter:\n  - { unit: V, value: 1 }\n  - { unit: V, name: l1_l2, value: 2 }\n' + tail;
    assert.match(problems(baseProduct(), { 'simulation-presets.yaml': shadowed }), /rule 2 is never used/);
  });

  it('accepts a specific rule before a general one', () => {
    const ordered = 'three-phase-meter:\n  - { unit: V, name: l1_l2, value: 2 }\n  - { unit: V, value: 1 }\n' + tail;
    assert.deepEqual(catalog(baseProduct(), { 'simulation-presets.yaml': ordered }).run().errors, []);
  });
});

describe('rejects files that do not belong', () => {
  it('an unexpected public file', () => {
    assert.match(problems(baseProduct(), { 'products/advantech/test-1/notes.txt': 'private' }), /notes\.txt: Unexpected public file/);
    assert.match(problems(baseProduct(), { 'secrets.env': 'TOKEN=1' }), /secrets\.env: Unexpected public file/);
  });

  it('a symbolic link', () => {
    const { directory, run } = catalog();
    symlinkSync('/etc/hostname', join(directory, 'products/advantech/test-1/link.txt'));
    assert.match(run().errors.join('\n'), /link\.txt: expected a regular file/);
  });

  it('simulation data without a Thing Model, or naming unknown points', () => {
    const data = JSON.stringify({ version: '1', initial: { A: 1 } });
    assert.match(problems(baseProduct(), { 'products/advantech/test-1/model.data.json': data }), /simulation data needs model\.tm\.json/);
    const model = JSON.stringify({ '@type': 'tm:ThingModel', properties: { B: {} } });
    assert.match(problems(baseProduct(), { 'products/advantech/test-1/model.tm.json': model, 'products/advantech/test-1/model.data.json': data }), /unknown properties A/);
    assert.match(problems(baseProduct(), { 'products/advantech/test-1/model.tm.json': '{"@type":"other"}' }), /expected a Thing Model with properties/);
    assert.match(problems(baseProduct(), { 'products/advantech/test-1/model.tm.json': '{not json' }), /invalid JSON/);
  });
});
