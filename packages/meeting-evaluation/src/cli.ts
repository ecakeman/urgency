import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { EvaluationInputError } from './model.js';
import { buildReport } from './report.js';

function write(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function readEvidence(filePath: string): Promise<unknown> {
  try {
    const content = await readFile(filePath, 'utf8');
    return JSON.parse(content) as unknown;
  } catch {
    throw new EvaluationInputError('evidence-read-failed');
  }
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    write({
      command: 'pnpm --filter @urgency/meeting-evaluation run evaluate',
      evidence: 'Optional metadata-only JSON bundle via --evidence <path>.',
      defaultActual: 'not-run',
    });
    return;
  }
  if (args.length !== 0 && !(args.length === 2 && args[0] === '--evidence')) {
    write({ status: 'invalid', code: 'invalid-arguments' });
    process.exitCode = 2;
    return;
  }

  try {
    const evidence = args.length === 2 ? await readEvidence(args[1] ?? '') : undefined;
    const report = buildReport(evidence);
    write(report);
    if (report.measurement.status === 'incomplete') process.exitCode = 2;
    if (
      report.measurement.status === 'evaluated' &&
      report.measurement.outcome === 'fails-threshold'
    )
      process.exitCode = 1;
  } catch (error) {
    write({
      status: 'invalid',
      code: error instanceof EvaluationInputError ? error.code : 'invalid-input',
    });
    process.exitCode = 2;
  }
}

void main();
