/**
 * Print what iRail compositions actually look like, so
 * `config/composition-defaults.json` can be filled from data instead of guesses.
 *
 * Usage: npm run composition-stats [-- path/to/composition-cache.json]
 *
 * The cache is written by the server to `data/composition-cache.json`; the
 * script is read-only and prints category-level length and unit counts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Summary {
  units: number[];
  source: string;
  carCount: number;
  totalLengthM: number;
  materials?: string[];
  segments?: number;
}

interface Row {
  key: string;
  expiresAt: number;
  summary: Summary | null;
  negative: boolean;
}

const file = process.argv[2] ?? join(process.cwd(), 'data', 'composition-cache.json');

function categoryOf(key: string): string {
  const id = key.split('|')[0] ?? '';
  const match = /^([A-Z]+)/.exec(id);
  return match ? match[1]! : 'unknown';
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * fraction)));
  return sorted[index]!;
}

function main(): void {
  let rows: Row[];
  try {
    rows = JSON.parse(readFileSync(file, 'utf8')) as Row[];
  } catch (error) {
    console.error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Run the server first and zoom in past COMPOSITION_FETCH_MIN_ZOOM so it fetches iRail compositions.');
    process.exitCode = 1;
    return;
  }

  const positive = rows.filter((row) => row.summary && !row.negative);
  const negative = rows.filter((row) => row.negative);
  const byCategory = new Map<string, number[]>();
  const sourceCounts = new Map<string, number>();
  const materialCounts = new Map<string, number>();
  const unitLengths: number[] = [];

  for (const row of positive) {
    const summary = row.summary!;
    const category = categoryOf(row.key);
    const list = byCategory.get(category) ?? [];
    list.push(summary.carCount);
    byCategory.set(category, list);
    sourceCounts.set(summary.source, (sourceCounts.get(summary.source) ?? 0) + 1);
    for (const material of summary.materials ?? []) {
      materialCounts.set(material, (materialCounts.get(material) ?? 0) + 1);
    }
    unitLengths.push(...summary.units);
  }

  console.log(`file: ${file}`);
  console.log(`entries: ${rows.length}  with composition: ${positive.length}  negative: ${negative.length}`);
  console.log(`sources: ${[...sourceCounts.entries()].map(([source, count]) => `${source}=${count}`).join(', ') || 'none'}`);
  if (unitLengths.length > 0) {
    console.log(
      `unit lengths (m): min ${Math.min(...unitLengths).toFixed(1)}, median ${percentile(unitLengths, 0.5).toFixed(1)}, max ${Math.max(...unitLengths).toFixed(1)}`,
    );
  }
  if (materialCounts.size > 0) {
    const top = [...materialCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    console.log(`materials: ${top.map(([material, count]) => `${material}=${count}`).join(', ')}`);
  }

  if (byCategory.size === 0) {
    console.log('No compositions cached yet.');
    return;
  }
  console.log('\nunits per train by category (for composition-defaults.json):');
  for (const [category, counts] of [...byCategory.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const total = counts.reduce((sum, count) => sum + count, 0);
    console.log(
      `  ${category.padEnd(6)} n=${String(counts.length).padStart(4)}  median=${percentile(counts, 0.5)}  p90=${percentile(counts, 0.9)}  mean=${(total / counts.length).toFixed(1)}`,
    );
  }
}

main();
