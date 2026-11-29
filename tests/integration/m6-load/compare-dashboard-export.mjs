import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectedTrace } from './connected-trace.mjs';
import { dashboardExportSpans } from './dashboard-export.mjs';
const EXIT_MATCH = 0;
const EXIT_NO_MATCH = 1;
const EXIT_INVALID_INPUT = 2;
const usage =
  'Usage: node compare-dashboard-export.mjs --export <otlp-json> --candidate <candidate-json>';

function parseArguments(args) {
  if (
    args.length !== 4 ||
    args[0] !== '--export' ||
    args[2] !== '--candidate' ||
    args[1].length === 0 ||
    args[3].length === 0
  )
    throw new TypeError('Invalid command arguments');
  return { exportPath: args[1], candidatePath: args[3] };
}

function parseCandidate(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Invalid candidate');
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(value, 'traceparent') ||
    !Object.hasOwn(value, 'revision') ||
    typeof value.traceparent !== 'string' ||
    typeof value.revision !== 'string' ||
    !/^(0|[1-9]\d*)$/u.test(value.revision) ||
    !/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/u.test(value.traceparent)
  )
    throw new TypeError('Invalid candidate');
  const [, traceId, spanId] = value.traceparent.split('-');
  if (/^0+$/u.test(traceId) || /^0+$/u.test(spanId))
    throw new TypeError('Invalid candidate');
  return [value];
}

async function readJson(path) {
  const content = await readFile(path, 'utf8');
  return JSON.parse(content);
}

export async function runComparison(args) {
  const { exportPath, candidatePath } = parseArguments(args);
  const [exported, candidateInput] = await Promise.all([
    readJson(exportPath),
    readJson(candidatePath),
  ]);
  const candidates = parseCandidate(candidateInput);
  const spans = dashboardExportSpans(exported);
  if (spans.length === 0) throw new TypeError('Empty OTLP export');
  return connectedTrace(spans, candidates) ? EXIT_MATCH : EXIT_NO_MATCH;
}

async function main(args) {
  try {
    const result = await runComparison(args);
    if (result === EXIT_MATCH) {
      console.log('connected trace matched');
      return result;
    }
    console.error('no connected trace match');
    return result;
  } catch {
    console.error(`${usage}\ninvalid export or candidate file`);
    return EXIT_INVALID_INPUT;
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
)
  process.exitCode = await main(process.argv.slice(2));
