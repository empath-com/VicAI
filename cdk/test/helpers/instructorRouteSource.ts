import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = join(__dirname, '../../lambda/lib/instructor');
const sources = readdirSync(directory)
  .filter((name) => name.endsWith('Routes.js'))
  .map((name) => readFileSync(join(directory, name), 'utf8'));

export function getEndpointCode(endpoint: string): string {
  const label = JSON.stringify(endpoint);
  for (const source of sources) {
    const start = source.indexOf(`\n  ${label}:`);
    if (start === -1) continue;
    const end = source.indexOf('\n  },', start);
    if (end !== -1) return source.slice(start + 1, end + '\n  },'.length);
  }
  throw new Error(`Could not find instructor route source for ${label}`);
}
