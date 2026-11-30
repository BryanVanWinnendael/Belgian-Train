import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const dir = 'fixtures/gtfs';
const files = {};
for (const name of readdirSync(dir)) {
  if (name.endsWith('.txt')) files[name] = strToU8(readFileSync(join(dir, name), 'utf8'));
}
writeFileSync('fixtures/gtfs.zip', Buffer.from(zipSync(files, { level: 6 })));
console.log(`fixtures/gtfs.zip (${Object.keys(files).length} files)`);
