# Open Modbus Catalog

The public product catalog and feedback repository for ModioHub.

The catalog holds product packages. A product is one manufacturer model, such as Advantech ADAM-5017UH, covering every device of that model. Each package holds the product's identity, communication metadata and public source links, and, where available, approved illustrations and an executable baseline Thing Model with its simulation data. [ModioHub](https://github.com/top-maker/modiohub), [Modpoll](https://github.com/top-maker/modpoll) and [Modsim](https://github.com/top-maker/modpoll/tree/v2/packages/modsim) read packages from a pinned commit.

Contribute through [GitHub Issues](https://github.com/top-maker/open-modbus-catalog/issues/new/choose) to request a product, report a correction, or suggest a public source. Include the manufacturer, exact model number or part number, and firmware or hardware version when relevant. Share a public source link and page reference when available. Requests that attach a verification report from `modpoll --report` are handled first.

## Product packages

A product package is a directory `products/<manufacturer>/<model-number>/`
with lowercase kebab-case names. Its path is the stable product ID, such as
`advantech/adam-5017uh`; keep it when correcting display names. The first
segment is the manufacturer ID, listed in `manufacturers.yaml` with the
manufacturer's name and any established locale names, such as 研华 for
Advantech. Add the manufacturer there before its first product.

```
products/<manufacturer>/<model-number>/
  product.yaml      required: identity, communication and sources
  model.tm.json     optional: baseline Thing Model, the default one
  model.data.json   optional: simulation data for the Thing Model
  model.<name>.tm.json    optional: a further Thing Model
  model.<name>.data.json  optional: simulation data for that one
  verification.yaml optional: points read on a device (experimental)
  images/NN.webp    optional: product photographs listed in product.yaml
  images/NN.svg     optional: illustrations listed in product.yaml
  documents/*.pdf   optional: PDFs cleared for redistribution, listed in product.yaml
```

### product.yaml

[`schema/product.schema.json`](schema/product.schema.json) defines the record.
Start the file with
`# yaml-language-server: $schema=../../../schema/product.schema.json` for
completion and checks in editors.

| Field | Required | Meaning |
| --- | --- | --- |
| `modelNumber` | yes | The manufacturer's model number, such as `ADAM-4017+`. A different exact model number is a separate product |
| `aliases` | no | Other spellings of the model number for search |
| `category` | yes | A category ID from `categories.yaml`, see [Categories and common readings](#categories-and-common-readings) |
| `description` | yes | One line in English |
| `translations` | no | Per locale: `description`, and image `alt` under `images` |
| `specs` | no | Label and value pairs cited from the listed documents, the text shown to people |
| `attributes` | no | Sourced facts of an electricity meter for programs, see [Meter attributes](#meter-attributes) |
| `communication.protocols` | yes | `modbus-tcp`, `modbus-rtu`, `modbus-ascii` |
| `communication.viaChassis` | no | The chassis that provides Modbus for a backplane module |
| `communication.firmware` | no | Documented firmware applicability; absent when unknown |
| `communication.defaults` | no | Settings a new device ships with, see below |
| `documents` | yes | Official sources with exact references |
| `images` | no | Photographs and illustrations in display order, a photograph first; each file is `images/NN.webp` or `images/NN.svg` with `NN` its position |

`documents[].type` is `datasheet` for the specification, `protocol` for a
document that holds the Modbus register map, `manual` when the map lives
inside a user manual, or `other`. Link documents with `url`; commit a copy
with `path` only when it may be redistributed, and record `rights`.
Record the `sha256` of the file the facts were read from and the date it was
retrieved (`retrievedAt`, `YYYY-MM-DD`), so a later reader can tell whether the
manufacturer has replaced the document behind the link.
`edition` is the version as the manufacturer prints it, such as `V1.1, 2023` or
`DOCA0005EN-16`. Leave it out when the document prints none. When the cover and
the pages disagree, the cover counts, and `reference` mentions the other.
A manufacturer document that is no longer published and may not be
redistributed is listed with its `sha256` alone, without `url` or `path`; say
in `reference` how it was obtained.

`communication.defaults` holds `tcp` (`port`, `unitId`) and `serial`
(`unitId`, `baudRate`, `dataBits`, `parity`, `stopBits`), each only for a
listed protocol, with a `reference` to the pages that state them and any step
needed before Modbus is available, such as switching from a proprietary protocol.
Record only stated values. Consumers assume port 502 when `tcp.port` is
absent and ask the user for anything else that is missing.

Images are either a product photograph or a line illustration, and a
photograph is preferred. A photograph is a still WebP of at most 512 KiB, without
metadata (no EXIF, XMP or colour profile), taken from a manufacturer whose
pages and documents state no restriction on images; `source.url` is the
address of the photo and `rights` says which pages were checked and when. A
manufacturer that restricts image use, or whose photo has no clear
rights, gets an illustration instead: a passive SVG drawn from documented
geometry, whose `source` is a listed document. Logos are never published.
If a manufacturer asks for a photograph to be removed, it is removed.
Consumers fall back to the default language when a translation is missing.

### Meter attributes

`attributes` is allowed in `single-phase-meter` and `three-phase-meter`. Every
field is optional and refers to the exact model.

| Field | Type and unit | Allowed values |
| --- | --- | --- |
| `wiring` | list | `1P2W`, `1P3W`, `1P4W`, `2P3W`, `3P3W`, `3P4W` |
| `currentConnection` | list | `direct`, `transformer` |
| `ratedVoltage` | list of `{ln, ll}` in V AC, line to neutral and line to line; each a number or `{min, max}` | > 0; at least one of `ln`, `ll` |
| `ratedCurrent` | list of `{reference, max}` in A; for `transformer`, the secondary current | > 0 |
| `modbusAvailability` | one value | `standard`, `ordering-option`, `unstated` |
| `accuracyClass` | list; active energy | `"0.1S"`, `"0.2S"`, `"0.5S"`, `"0.5"`, `"1"`, `"2"`, `"A"`, `"B"`, `"C"` |
| `mounting` | list | `din-rail`, `panel`, `wall` |
| `dimensions` | `{width, height, depth}` in mm | > 0; a part may be left out, with a `note` |
| `operatingTemperature` | list of `{min, max}` in °C | `min` < `max` |
| `energyDirection` | one value; active energy | `import`, `import-export` |
| `pulseOutputs` | integer | >= 0 |
| `digitalInputs` | integer | >= 0 |
| `digitalOutputs` | integer | >= 0 |
| `monitoring` | list | `demand` (power averaged over an interval), `harmonics` (total or individual harmonic distortion), `events` (a record of power quality events such as dips) |

- `1P4W` is the manufacturer's mode for several single-phase circuits with a
  common neutral. `2P3W` is kept apart from `1P3W`: "2-phase" may mean two
  legs of a three-phase system or a split phase. Phases are not a separate field.
- `ratedCurrent.reference` is the value outside the brackets of "10(100) A" and
  `max` the value inside. When a document prints no such pair, `reference` is
  the nominal current, `max` the upper end of the measuring range, and `note`
  says so.
- Accuracy classes are copied as printed, with `1.0` written `"1"`. `1` and
  `B`, or `0.5S` and `C`, come from different standards: list both when both
  are stated, and never derive one from the other.
- A pulse output is counted in `pulseOutputs` only, unless the document
  describes it as a freely programmable output.
- `monitoring` lists what the documents state. A function that is not listed is
  not stated, which is not the same as "no".
- Frequency has no field. The operating voltage range stays in `specs`.

#### Recording a value

Each field has either `value` with `sources`, or `unknown` with a reason.

```yaml
attributes:
  wiring:
    value: [1P2W, 3P4W]
    choice: configurable
    sources:
    - { document: datasheet, reference: "PDF page 2, Ordering Options table, SDM72D-M-2 row" }
    - { document: manual, reference: "PDF page 9, set-up mode table" }
  mounting:
    unknown: The datasheet states no mounting method
```

- `sources` has at least one entry. `document` is the `type` of an entry in
  `documents`; if several entries have that type, it is the entry's `title`
  instead. `reference` names the PDF page and the table. Every part of the
  value, including `choice`, is found in one of the sources.
- A list with more than one value has `choice` when the values are
  alternatives: `configurable` (one device can be set to any), `ordered` (fixed
  when ordering) or `unstated`, which is treated like `ordered`.
- When the values depend on another choice, `condition` says so in one
  sentence, such as "Class 1 and B with 1 A transformers, 0.5S and C with 5 A
  transformers". A field has `choice` or `condition`, not both.
- Values that hold together, such as class 1 and B of a meter tested to both
  standards, have a `note` that says so instead. `monitoring` needs neither.
- When two listed documents disagree, record the datasheet's value and give the
  other value and its source in `note`. When the datasheet is silent or
  unclear, record the manual's value, with a `note` if the datasheet is unclear.
  Within one document, the specification table or the row for the exact model
  wins over general text, and `note` gives the other text.
- Every field, known or unknown, may have a `note`.

`unknown` means that the listed documents were read and do not state the fact,
or not clearly enough to record it. A field that is left out has not been
looked up. A program treats both as unknown, never as zero or "no".

`specs` remains the text shown to people. For the facts above, `attributes` is
authoritative for programs. The two must not contradict each other, but a
`specs` text may list fewer modes. Reviewers check this.

### Discontinued products

There is no status field. When a manufacturer states that a product is
discontinued, or names a successor, record it in any category with:

```yaml
specs:
- label: Availability
  value: Discontinued according to the manufacturer; successor Example 200
documents:
- type: other
  title: Example 100 notice of discontinuation, 15 January 2026
  url: "https://example.com/notice.pdf"
  reference: "PDF page 1: end of production and successor"
  sha256: "<SHA-256 of the file>"
  retrievedAt: "2026-01-31"
```

- The `specs` entry is what people see; the `documents` entry gives the link.
  Its `title` has the date of the notice, and `retrievedAt`, required in this
  case, the day it was read.
- Only a statement by the manufacturer counts. A distributor's "discontinued",
  an old document, a missing page or a newer model number does not.
- Without such a statement the record says nothing: not "active", "unknown" or
  "not stated".
- If `attributes` already cites another document of type `other`, change those
  sources to its title.
- "Successor" repeats the manufacturer's words. It does not say that the wiring
  or the registers are the same.
- `description` is not used for this.

## Categories and common readings

[`categories.yaml`](categories.yaml) holds the one set of product categories.
Each has a `boundary`, which says what devices belong to it, and a list of
`readings`. A meter with selectable wiring belongs to the largest number of
phases it supports. Both this file and [`readings.yaml`](readings.yaml) are
experimental: their format may change.

The *common readings* of a category are a fixed list, defined before products
are added: the readings that nearly all devices of this kind offer or need. The
list serves four purposes:

- a template for a new Thing Model;
- the points to read when a device is verified;
- the values a simulated device should offer;
- the comparison of products of one category.

A user may ignore the list and define points freely.

`readings.yaml` is the dictionary. It defines each reading once, with its
English and Chinese name, meaning and units. `<n>` stands for a channel or
tariff number. `variantOf` names the listed reading whose place a variant
takes: a variant is used only when the model has no point for the listed
reading, and then counts as that reading. A comparison still shows which
variant it is.

**Adding a category.** Reuse a category when it fits. A category is separate
only when its usual combination of readings differs; a different number of
channels, range or brand, or a single missing reading, is no reason. Before a
category is added, the official manuals of at least three manufacturers are
read, and its list is made from what they have in common. When the catalog has
50 products, all categories are reviewed once. Until then a category ID may
change.

**What stays fixed.** From the stable release of modpoll-wot (1.0.0) on,
product IDs and the names of common readings keep their meaning and are never
removed. New ones may be added, and old ones marked as deprecated.

### Reading tags

A tag in the standard field `@type` of a property marks the point that holds a
common reading, such as `"@type": "modpoll:reading/voltage/l1-n"`. A channel or
tariff number takes the place of `<n>`, without leading zeros, as in
`modpoll:reading/analog-input/channel-0`. The check refuses:

- a `modpoll:` value that is not `modpoll:reading/` and a reading of
  `readings.yaml`, or two such tags on one point;
- a reading that is neither on the list of the product's category nor a
  variant of an entry there;
- a reading used twice in one Thing Model;
- a `unit` that the dictionary does not give for the reading; a reading
  without units takes a point without `unit`;
- a variant next to its listed reading, such as a tariff next to the total;
- `sum` or `unstated` next to `import` or `export` of the same energy.

Tags of other vocabularies may stand next to a reading tag.

## Thing Models and simulation

### Starting a Thing Model

```
mise run thing-model:new -- <manufacturer/model-number> [--category <id>] [--channels <n>]
```

The command writes `model.tm.json` with one tagged point per common reading of
the category, taken from `product.yaml` or, for a product without one, from
`--category` (add `product.yaml` before the checks). `--channels` is needed for
numbered readings and applies to each of them; channels are numbered from 0.
It never overwrites a file.

Only the tag, and the unit when the dictionary allows just one, are filled in.
Every other item holds `__FILL_IN__`: take it from the manufacturer's register
map or manual, named with its edition in the `description`. `mise run check`
lists every `__FILL_IN__` left in a Thing Model or its simulation data.

- Delete the point of a reading the device does not offer, and its name in
  `modpoll:members`; do not fill it with a guess. Add the points of channels
  that `--channels` did not cover.
- Delete `modpoll:multiplier` when the register needs no scaling, and the byte
  and word order only where they cannot matter, such as for a bit. Add
  `modpoll:bit` for a bit within a register.
- `modpoll:acquisition` starts as one unfilled block. Split it so that each
  block has one table and only addresses that can be read in one request.
- Property names are free to change.

`model.tm.json` is the baseline Thing Model. It follows the
[modpoll-wot](https://github.com/top-maker/modpoll/tree/v2/packages/modpoll-wot) executable profile, and
its `description` states the hardware, chassis, firmware and register map
edition it applies to.

Addresses (`modv:address`) are zero-based protocol data unit addresses, as the
profile defines them. Convert a manual's reference numbers before recording
them: register `40001` is address `0`. Say so in the `description` when the
manual's own numbering differs.

`model.data.json` is [simulation data](https://github.com/top-maker/modpoll/blob/v2/packages/modpoll-wot/profile.md#simulation-data),
which Modsim loads with `--data`. Static values in `initial` are the default;
add `generators` only for points that should change over time, or `bindings`
for a point that follows another. Simulation data carries no code. Without
it, CI generates static data from
[`simulation-presets.yaml`](simulation-presets.yaml), which gives values per
category and point unit; `uv run scripts/simulation.py <package>` prints it as
a starting point for `model.data.json`. Readings of real devices, such as a
Modpoll `--export` snapshot, are instance data and do not belong here.

### Further Thing Models

`model.tm.json` is the default Thing Model. It fits the firmware and settings
that a new device most probably has. A further one is named
`model.<name>.tm.json`, and any simulation data for it
`model.<name>.data.json`; `<name>` is short lower-case kebab-case and says what
differs, such as `model.firmware-2.tm.json`. Its `description` states the
firmware or setting it applies to, or for `full` that it extends the default
one.

- `model.full.tm.json` holds more points than the default one, read in the same
  way. It is optional, not expected of a new product, and need not list every
  register.
- Any other name is added only when a document shows that devices of this exact
  model number need different addresses or decoding, because of the firmware or
  a setting. Another language or unit is no reason, and a different model
  number is a separate product.
- A further Thing Model needs the default one next to it and passes the same
  checks. It may have points without a tag.

CI runs four static checks on every Thing Model, each further one included:

- W3C WoT: the Thing Model schema and the additional assertions of
  [Eclipse Thingweb Playground](https://github.com/eclipse-thingweb/playground);
- executable profile: modpoll-wot validates the
  [profile](https://github.com/top-maker/modpoll/blob/v2/packages/modpoll-wot/profile.md),
  including that each raw type's width matches its register count;
- consistency: no two points share registers or bits, except identical
  aliases and different bits of one register, and each `minimum` and
  `maximum` fits the raw type after the multiplier;
- simulation data: every readable point has a value, and every value fits
  the point's type, range and multiplier exactly; changing values stay in range.

These checks show that a Thing Model is well formed and consistent; they
cannot catch a wrong address or word order. The catalog runs no simulated
device: Modpoll and Modsim test their own encoding and decoding.

## Verification records

Verification answers one question: does Modbus communication with a Thing
Model work on a device? It does not test the functions of the device.
`verification.yaml` in a product package is optional and holds a list of
records. Its format is experimental and may change;
[`schema/verification.schema.json`](schema/verification.schema.json) defines it.

```yaml
- date: "2026-01-31"
  firmware: "1.02"
  evidence: https://example.com/hardware-report
  points:
  - { name: V_L1_N, fingerprint: "pf1:<64 hex digits>", confirmed: true, unit: V }
  - { name: METER_CODE, fingerprint: "pf1:<64 hex digits>", const: 137 }
```

| Field | Required | Meaning |
| --- | --- | --- |
| `date` | yes | Day of the read, `YYYY-MM-DD` |
| `firmware` | no | Firmware of the device |
| `evidence` | yes | Public HTTPS page, see below |
| `points` | yes | 1 to 32 points that were read |
| `points[].name` | yes | Property name, for readers only |
| `points[].fingerprint` | yes | Point fingerprint (`pf1:…`) |
| `points[].confirmed` | no | `true` when the user compared the value |
| `points[].unit` | no | With `confirmed`: the unit the value was compared in; left out for a point without one |
| `points[].const` | no | The constant an identity point was compared with |

A record shows two levels, each for the points it lists:

- **communication verified**: the point was read;
- **value confirmed** (`confirmed: true`): a person also compared the value.

A record is made from a report in which every point was read successfully, no
value was rejected and every identity point matched. A result belongs to the
fingerprint, so Thing Models of one product share the result of every point
they read in the same way. The check refuses a malformed record. It mentions a
lapsed entry without failing: no Thing Model has the fingerprint any more, or
the constant changed, or the unit of a confirmed value changed, which leaves
the point as read.

`evidence` is a public page with the report, the model number on the device's
nameplate, and what each confirmed value was compared with. Device addresses,
serial numbers and measured values do not belong in the record. A reviewer
checks that the nameplate names this product, and that a confirmed value was
not zero or `false`, because a wrong mapping often gives the same.

The check also refuses a date that does not exist or lies in the future, the
same point twice in one record (by name or fingerprint), and instance details
in any text of a record: IP and MAC addresses, serial port names and e-mail
addresses. The evidence link must not have credentials, and its host must be a
public name of at most 2048 characters, not an IP address, a single label,
`localhost`, `fritz.box`, `home.arpa` or a `.localhost`, `.local`, `.lan`,
`.internal`, `.corp`, `.home`, `.localdomain`, `.intranet`, `.private`,
`.fritz.box` or `.home.arpa` name. In `firmware`, `const` and the path of the
link, four numbers such as `2.1.3.4` are taken for a version unless they lie in
a private, loopback, link-local or carrier-grade NAT range (writing
`V10.0.0.1` or `version 10.0.0.1` keeps a version), carry a port or prefix
length, or stand next to a word such as `IP` or `host`. No rule can recognise a serial number: the reviewer looks for it.

**What a record does not prove.** It says nothing about points it does not
list. Points outside the common readings, and the second and later channels,
are usually not read: if one of them is mapped wrongly, no report shows it.

### Record from a report

```
mise run verification:record -- report.json --product <manufacturer/slug> \
  --nameplate <model number> --evidence <https page> --physical-device
```

`--product` is the package path under `products/`. `--nameplate` is the model
number read from the device's nameplate, which must be the `modelNumber` or an
alias of the product. With `--physical-device` you state that a physical device
was read: **never record a report from a simulator**. The command refuses a
report whose environment notes name one, but it cannot detect every case.
`--dry-run` shows the record and writes nothing. The command refuses, before it
writes, what the check refuses in a record.

The report must pass the validation of the locked modpoll-wot and fit a Thing
Model of the product. The record takes its date and firmware, and its identity,
confirmed and common reading points, at most 32. A record with the same date and
evidence link is replaced; otherwise the record is added.

Units and constants are not part of a fingerprint. When the report was not made
with one of the product's present Thing Model files, and the record would take a
unit or a constant that the report does not hold, pass the file that was read
with `--model FILE`. It must have the SHA-256 in the report, and its units and
constants of the recorded points must agree with the product's Thing Model.

## Checks

With [mise](https://mise.jdx.dev/) installed in a Git checkout, `mise install`
provides the pinned Node.js, uv and gitleaks versions, and `mise run deps`
installs the locked dependencies. Then:

- `mise run check` is the fast gate: the tests, catalog validation, the W3C
  WoT validation, the other Thing Model static checks and a
  [gitleaks](https://github.com/gitleaks/gitleaks) secret scan of the working
  tree. CI runs it on every pull request to `develop`.
- `mise run check:full` adds a secret scan of the full Git history
  (`mise run check:history`) and checks that every commit subject after
  `main` is a Conventional Commits header. CI runs it on pull requests to `main`.
- `mise run test` runs the tests, which show that each validation rule and
  static check rejects the bad data it exists for; give test files or glob
  patterns (`mise run test test/setup.test.mjs`) to run only those.

`npm run wot` runs the W3C WoT validation alone, and
`uv run --locked --script scripts/check-thing-models.py` the other static
checks; `--changed-since REF` limits the latter to packages changed since a
Git ref.

`mise run setup`, run once per clone in a terminal, installs the dependencies
and sets `core.hooksPath` to `.githooks`, so each commit runs `mise run check`.
It skips each step that is already in place and asks only before replacing a
`core.hooksPath` that holds another value.

## License

The catalog, including product records, Thing Models and illustrations, is
available under the [MIT License](LICENSE). Linked manufacturer documents remain
under their publishers' terms, and so do manufacturer product photographs,
which are included without a transfer of the manufacturers' rights.
