// Reads a few named settings from a local env file, without ever printing them.
//
// An env file is plain text with one setting per line:
//
//   NAME=value
//   export NAME='value'
//   NAME="value with a \n line break"   # a note
//
// What a line may be:
//   - blank, or starting with # (a comment): skipped
//   - an optional "export ", then NAME=VALUE, where NAME is letters, digits and underscores
//     and does not start with a digit
//
// What a value may be:
//   - unquoted: trimmed, and everything from " #" on is a note and is dropped
//   - single-quoted: taken exactly as written, nothing is unescaped
//   - double-quoted: \n becomes a line break, \" a quote and \\ a backslash. Any other
//     backslash stays as it is.
// After a closing quote only spaces and a note may follow. A value stays on one line, so a key
// that has line breaks is written on one line with \n between its lines. A later line for the
// same NAME wins.
//
// No error here ever holds a value. A badly formed line is named by its number, and a missing
// setting by its NAME. Nothing is logged. The file path is passed in, and nothing reads the
// environment.
import fs from 'node:fs';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// What may follow a closing quote: nothing, or spaces and then a note.
const AFTER_QUOTE = /^(?:\s*|\s+#.*)$/;

function refuse(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

// Says which line is wrong and what rule it breaks. It never repeats anything from the line.
function malformed(line, why) {
  return refuse('CV_ENV_FILE', `The env file has a malformed line at line ${line}: ${why}.`, { line });
}

// The text between an opening quote (the first character of `text`) and its closing quote, and
// what comes after the closing quote. Null when the quote is never closed.
function readQuoted(text) {
  const quote = text[0];
  let value = '';
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === quote) return { value, after: text.slice(index + 1) };
    const next = text[index + 1];
    if (quote === '"' && char === '\\' && (next === 'n' || next === '"' || next === '\\')) {
      value += next === 'n' ? '\n' : next;
      index += 1;
    } else {
      value += char;
    }
  }
  return null;
}

// `rest` is everything after the equals sign.
function readValue(rest, number) {
  const text = rest.trimStart();
  if (text[0] !== "'" && text[0] !== '"') return rest.replace(/\s#.*$/, '').trim();
  const quoted = readQuoted(text);
  if (quoted === null) throw malformed(number, 'a quote is never closed');
  if (!AFTER_QUOTE.test(quoted.after)) throw malformed(number, 'there is text after the closing quote');
  return quoted.value;
}

// [name, value] for a setting, or null for a line that says nothing. Throws for any other line.
function parseLine(line, number) {
  const text = line.trimStart();
  if (text === '' || text.startsWith('#')) return null;
  const setting = text.replace(/^export\s+/, '');
  const equals = setting.indexOf('=');
  if (equals === -1) throw malformed(number, 'it is not in the form NAME=VALUE');
  const name = setting.slice(0, equals);
  if (!NAME.test(name)) throw malformed(number, 'the name is not letters, digits and underscores');
  return [name, readValue(setting.slice(equals + 1), number)];
}

// Every setting in `text`, as a Map of name to value. Throws CV_ENV_FILE for a malformed line.
export function parseEnvText(text) {
  if (typeof text !== 'string') throw refuse('CV_ENV_FILE', 'The env text must be a string.');
  const values = new Map();
  text.replace(/^\u{FEFF}/u, '').split(/\r\n|\n|\r/).forEach((line, index) => {
    const setting = parseLine(line, index + 1);
    if (setting !== null) values.set(setting[0], setting[1]);
  });
  return values;
}

function unreadable(error) {
  return refuse('CV_ENV_FILE', `The env file could not be read (${error.code ?? 'unknown error'}).`);
}

function readText(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw unreadable(error);
  }
  if (!stat.isFile()) throw refuse('CV_ENV_FILE', 'The env file path is not a regular file.');
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw unreadable(error);
  }
}

// Reads the file at `filePath` and returns a plain object holding exactly the settings in
// `names`. A name that is missing, or has an empty value, is reported by name in a
// CV_ENV_MISSING error, together with all the others that are missing. Never logs anything.
export function readEnvFile(filePath, names) {
  if (typeof filePath !== 'string' || filePath === '') {
    throw refuse('CV_ENV_FILE', 'The env file path must be a non-empty string.');
  }
  if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && NAME.test(name))) {
    throw refuse('CV_ENV_FILE', 'The settings to read must be a list of setting names.');
  }
  const wanted = [...new Set(names)];
  const values = parseEnvText(readText(filePath));
  const missing = wanted.filter(name => !values.has(name) || values.get(name) === '');
  if (missing.length > 0) {
    throw refuse('CV_ENV_MISSING', `The env file has no value for: ${missing.join(', ')}.`, { names: missing });
  }
  return Object.fromEntries(wanted.map(name => [name, values.get(name)]));
}
