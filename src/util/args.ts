/**
 * Command-line parsing for the pumpbot CLI.
 *
 * It lives in its own module so it can be unit tested: `src/cli.ts` runs
 * `main()` at import time and cannot be imported from a test.
 */
export interface Args {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Flags that never take a value.
 *
 * Without this list `--live 0.01` would parse "0.01" as the value of
 * `--live` and silently drop the trade amount.
 */
export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  'live',
  'dry-run',
  'all',
  'force',
  'json',
  'help',
]);

export function parseArgs(argv: string[]): Args {
  const [command = 'interactive', ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { command, positional, flags };
}
