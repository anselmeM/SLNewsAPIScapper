import { checkConfiguredSources } from '../services/source-check.js';

const args = new Set(process.argv.slice(2));
const asJson = args.has('--json');
const skipSample = args.has('--no-sample');

async function main(): Promise<void> {
  const results = await checkConfiguredSources({ checkSample: !skipSample });
  const failed = results.filter((result) => !result.ok);

  if (asJson) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const result of results) {
      const parts = [
        `${result.ok ? 'OK  ' : 'FAIL'} [${result.kind}] ${result.name}`,
        `${result.item_count ?? 0} items`,
      ];
      if (result.status !== undefined) parts.push(`status=${result.status ?? '-'}`);
      if (result.latest_published_at) parts.push(`latest=${result.latest_published_at}`);
      if (result.selector_ok !== undefined && result.selector_ok !== null) {
        parts.push(`selector=${result.selector_ok ? 'ok' : 'miss'}`);
      }
      if (result.duration_ms !== undefined) parts.push(`${result.duration_ms}ms`);
      if (result.error) parts.push(`error=${result.error}`);
      console.log(parts.join(' | '));
    }
  }

  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${results.length} source checks failed.`);
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error('Error:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
