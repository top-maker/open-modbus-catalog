// The validator is the gate for safety and traceability, so each rule is shown
// to reject the bad data it exists for, not only to accept good data.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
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
