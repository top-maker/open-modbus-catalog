// What a verification record must not hold or claim. The catalog check imports
// these rules; scripts/record-verification.py runs this file before it writes,
// with records as JSON on stdin and the problems as JSON on stdout.
// A problem names the field and never repeats its value.
import { readFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';

const macAddress = /(?<![0-9a-f:-])(?:[0-9a-f]{2}[:-]){5,7}[0-9a-f]{2}(?![0-9a-f:-])|(?<![0-9a-f.])(?:[0-9a-f]{4}\.){2}[0-9a-f]{4}(?![0-9a-f.])/i;
const serialPort = /(?<![\w.-])\/dev\/(?:tty|cu\.|serial|rs\d)|\btty(?:USB|ACM|AMA|S)\d+|(?<![\w.])com[1-9]\d{0,2}(?!\w)/i;
const emailAddress = /[^\s@/]+@[^\s@/]+\.[a-z]{2,}/i;
const dottedQuad = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)(:\d|\/\d)?/g;
const addressWord = /(?<![a-z])(?:ip|ipv4|addr|address|host|gateway|server|tcp)(?![a-z])/i;

/** Private, loopback, link-local and carrier-grade NAT ranges. */
const isLocal = (a, b) => a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);

// Firmware versions and identity constants may have four numeric parts, so
// there four numbers are an address only in a local range (unless written as a
// version, `V10.0.0.1`), with a port or prefix length, or next to an address word.
function holdsIPv4(text, versions) {
  return [...text.matchAll(dottedQuad)].some(match => {
    const [a, b, c, d] = match.slice(1, 5).map(Number);
    if (Math.max(a, b, c, d) > 255) return false;
    if (!versions || match[5] || addressWord.test(text)) return true;
    return isLocal(a, b) && !/v$/i.test(text.slice(0, match.index));
  });
}

function holdsIPv6(text) {
  return [...text.matchAll(/[0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.]*/gi)].some(({ 0: run, index }) => {
    // `DSP::2` and the `d::` of `std::x` are parts of words; `addr:fd00::2` is not.
    if (/\w/.test(text[index - 1] ?? '') && (run.startsWith('::') || !run.startsWith(':'))) return false;
    const address = run.replace(/^:(?!:)|\.+$|(?<!:):$/g, '');
    return /[0-9a-f]/i.test(address) && isIPv6(address);
  });
}

function instanceDetail(text, versions) {
  if (macAddress.test(text)) return 'a MAC address';
  if (holdsIPv4(text, versions) || holdsIPv6(text)) return 'an IP address';
  if (serialPort.test(text)) return 'a serial port name';
  if (emailAddress.test(text)) return 'an e-mail address';
  return undefined;
}

function evidenceProblem(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    url = undefined;
  }
  // URL() writes every spelling of an IPv4 address as four decimal numbers.
  const host = url?.hostname.replace(/\.$/, '') ?? '';
  if (!link.startsWith('https://') || /\s/.test(link) || !url || url.port === '0' || url.username || url.password) {
    return 'not a public HTTPS page, without credentials';
  }
  if (host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return 'not a public HTTPS page: the host is an IP address';
  if (!host.includes('.') || /\.(?:localhost|local|lan|internal|home\.arpa)$/.test(host)) {
    return 'not a public HTTPS page: the host is private';
  }
  return undefined;
}

// A day has begun somewhere once it has begun at UTC+14.
function dateProblem(date) {
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || !day.toISOString().startsWith(date)) return 'does not exist';
  if (date > new Date(Date.now() + 14 * 3600_000).toISOString().slice(0, 10)) return 'lies in the future';
  return undefined;
}

const decodePercent = text => text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/** The problems of records that already have the form of the schema. */
export function recordProblems(records) {
  const problems = [];
  const report = (where, problem) => problem && problems.push(`${where}: ${problem}`);
  const checkText = (where, value, versions = false) => {
    if (Array.isArray(value)) value.forEach((item, index) => checkText(`${where}/${index}`, item, versions));
    else if (typeof value === 'string') {
      const detail = instanceDetail(value, versions);
      report(where, detail && `holds ${detail}`);
    }
  };
  records.forEach(({ date, firmware, evidence, points }, index) => {
    report(`/${index}/date`, dateProblem(date));
    checkText(`/${index}/firmware`, firmware, true);
    report(`/${index}/evidence`, evidenceProblem(evidence));
    // The path and query of a link are text too.
    checkText(`/${index}/evidence`, decodePercent(evidence));
    points.forEach((point, at) => {
      const where = `/${index}/points/${at}`;
      checkText(`${where}/name`, point.name);
      checkText(`${where}/unit`, point.unit);
      checkText(`${where}/const`, point.const, true);
      const first = points.findIndex(other => other.name === point.name || other.fingerprint === point.fingerprint);
      report(where, first < at && `the same point as /${index}/points/${first}`);
    });
  });
  return problems;
}

if (import.meta.main) console.log(JSON.stringify(recordProblems(JSON.parse(readFileSync(0, 'utf8')))));
