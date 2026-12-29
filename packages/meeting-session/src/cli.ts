import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { parseOfflineInputFixtures, renderOfflineInputReport } from './offline.js';

function inputPath(arguments_: readonly string[]): string {
  if (arguments_.length !== 2 || arguments_[0] !== '--inputs' || !isAbsolute(arguments_[1]!)) {
    throw new Error('usage: node cli.js --inputs <absolute-path-to-input-fixtures.js>');
  }
  return arguments_[1]!;
}

async function main(): Promise<void> {
  try {
    const moduleUrl = pathToFileURL(inputPath(process.argv.slice(2))).href;
    const imported: unknown = await import(moduleUrl);
    if (typeof imported !== 'object' || imported === null || !('fixtureInputs' in imported)) {
      throw new Error('input module must export fixtureInputs');
    }
    const fixtureInputs = (imported as { fixtureInputs: unknown }).fixtureInputs;
    const fixtures = parseOfflineInputFixtures(fixtureInputs);
    process.stdout.write(`${await renderOfflineInputReport(fixtures)}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'offline evaluation failed'}\n`,
    );
    process.exitCode = 2;
  }
}

await main();
