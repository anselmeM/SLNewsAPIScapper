// domutils 4 moved `isTag` to `domelementtype` and stopped re-exporting it.
// cheerio 1.2.0 and cheerio-select 2.1.0 still read `isTag` off the domutils
// namespace, so forcing the patched domutils (>=4.1.0, for the DoS advisories)
// breaks selector matching with `adapter.isTag is not a function`.
//
// Upstream main already migrated to domutils 4, but no release includes it yet.
// Re-add the one-line re-export after install; delete this script and the
// postinstall hook once a cheerio release ships with the migration.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let entry;
try {
  entry = require.resolve('domutils');
} catch {
  process.exit(0);
}

const source = readFileSync(entry, 'utf8');
if (source.includes('export { isTag }')) {
  process.exit(0);
}

writeFileSync(entry, `${source}\nexport { isTag } from 'domelementtype';\n`);
