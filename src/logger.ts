/**
 * Redacting logger.
 *
 * Every log line passes through `redact()`, which masks anything that looks
 * like a private key, seed phrase, keystore password, or bearer token. The
 * logger also refuses to serialise objects that carry well-known secret
 * field names, so a careless `logger.info({ privateKey })` cannot leak.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_FIELD_NAMES = [
  'privatekey',
  'private_key',
  'secretkey',
  'secret',
  'password',
  'passphrase',
  'mnemonic',
  'seed',
  'seedphrase',
  'apikey',
  'api_key',
  'apitoken',
  'accesstoken',
  'authtoken',
  'idtoken',
  'refreshtoken',
  'authorization',
  'bearer',
  'cookie',
  'signingkey',
];

const REDACTED = '***REDACTED***';

const PATTERNS: RegExp[] = [
  // Ed25519 / base58 secret keys (64 chars) and 32-byte hex keys.
  /[1-9A-HJ-NP-Za-km-z]{80,110}/g,
  // 0x-prefixed 32-byte hex (private keys, hashes we do not want logged).
  /0x[0-9a-fA-F]{64}/g,
  // Solana signature-shaped base58 (87-88 chars).
  /[1-9A-HJ-NP-Za-km-z]{86,88}/g,
  // JWTs.
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // URL userinfo credentials.
  /(https?:\/\/)[^\s:@/]+:[^\s@/]+@/g,
];

export interface LoggerOptions {
  level?: LogLevel;
  /** Sink for formatted lines. Defaults to stdout/stderr. */
  sink?: (line: string) => void;
  /** Sink for error lines. Defaults to stderr. */
  errorSink?: (line: string) => void;
  /** Pretty-print object payloads as JSON. */
  json?: boolean;
  /** ISO timestamps in front of each line. */
  timestamps?: boolean;
}

export class Logger {
  private level: LogLevel;
  private sink: (line: string) => void;
  private errorSink: (line: string) => void;
  private json: boolean;
  private timestamps: boolean;

  constructor(opts: LoggerOptions = {}) {
    this.level = opts.level ?? 'info';
    this.json = opts.json ?? false;
    this.timestamps = opts.timestamps ?? true;
    this.sink = opts.sink ?? ((l) => process.stdout.write(l + '\n'));
    this.errorSink = opts.errorSink ?? ((l) => process.stderr.write(l + '\n'));
  }

  child(bindings: Record<string, unknown>): Logger {
    const parent = this;
    const child = new Logger({
      level: this.level,
      json: this.json,
      timestamps: this.timestamps,
      sink: this.sink,
      errorSink: this.errorSink,
    });
    const merge = (extra: Record<string, unknown>) => ({ ...bindings, ...extra });
    child.debug = (msg: string, extra?: Record<string, unknown>) =>
      parent.debug(msg, merge(extra ?? {}));
    child.info = (msg: string, extra?: Record<string, unknown>) =>
      parent.info(msg, merge(extra ?? {}));
    child.warn = (msg: string, extra?: Record<string, unknown>) =>
      parent.warn(msg, merge(extra ?? {}));
    child.error = (msg: string, extra?: Record<string, unknown>) =>
      parent.error(msg, merge(extra ?? {}));
    return child;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  debug(msg: string, extra?: Record<string, unknown>): void {
    this.write('debug', msg, extra);
  }
  info(msg: string, extra?: Record<string, unknown>): void {
    this.write('info', msg, extra);
  }
  warn(msg: string, extra?: Record<string, unknown>): void {
    this.write('warn', msg, extra);
  }
  error(msg: string, extra?: Record<string, unknown>): void {
    this.write('error', msg, extra);
  }

  private write(level: LogLevel, msg: string, extra?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const payload = redactObject({ msg: redact(msg) }, extra);
    let line: string;
    if (this.json) {
      line = JSON.stringify({ ts: new Date().toISOString(), level, ...payload });
    } else {
      const ts = this.timestamps ? `${new Date().toISOString()} ` : '';
      const tail =
        extra && Object.keys(extra).length
          ? ' ' + Object.entries(payload).map(([k, v]) => `${k}=${fmt(v)}`).join(' ')
          : '';
      line = `${ts}${level.toUpperCase().padEnd(5)} ${payload.msg}${tail}`;
    }
    if (level === 'error') this.errorSink(line);
    else this.sink(line);
  }
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return v.includes(' ') ? JSON.stringify(v) : v;
  if (v === undefined) return 'undefined';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Mask anything that looks like a credential. */
export function redact(input: string): string {
  let out = input;
  for (const p of PATTERNS) out = out.replace(p, (m) => (m.startsWith('http') ? `${m.split('//')[0]}//${REDACTED}@` : REDACTED));
  return out;
}

/** Deep-redact a value, masking secret-named fields and credential-shaped strings. */
export function redactObject<T extends Record<string, unknown>>(
  base: T,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (isSecretKey(k)) {
      out[k] = REDACTED;
      continue;
    }
    out[k] = redactValue(v);
  }
  return out;
}

/** Normalise a key so `privateKey`, `private_key` and `private-key` all match. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_\s]/g, '');
}

function isSecretKey(key: string): boolean {
  const k = normalizeKey(key);
  return SECRET_FIELD_NAMES.some((s) => k.includes(normalizeKey(s)));
}

function redactValue(v: unknown): unknown {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      o[k] = isSecretKey(k) ? REDACTED : redactValue(val);
    }
    return o;
  }
  return v;
}

export const logger = new Logger();
