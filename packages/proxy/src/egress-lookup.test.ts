/**
 * The address the egress policy judged is the address the socket dials.
 *
 * `validateEgressTarget` sees a hostname before anything resolves it, so a
 * NAME answering at an internal address passed the private-range block. Every
 * host socket is now opened with `egressLookup`, which judges what the name
 * resolved to and hands the socket that same answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const answers: { value: unknown } = { value: '127.0.0.1' };

vi.mock('dns', () => ({
  lookup: (_host: string, options: { all?: boolean }, cb: (...a: unknown[]) => void) => {
    const value = answers.value;
    if (value instanceof Error) return cb(value);
    if (options && options.all) return cb(null, value);
    return cb(null, value, 4);
  },
}));

import { egressLookup } from './security.js';

function resolve(options: object = {}): Promise<{ err: NodeJS.ErrnoException | null; address: unknown }> {
  return new Promise((done) => {
    egressLookup('host.example', options, ((err: NodeJS.ErrnoException | null, address: unknown) =>
      done({ err, address })) as never);
  });
}

describe('egressLookup', () => {
  afterEach(() => {
    delete process.env.GS_PROXY_BLOCK_PRIVATE;
    delete process.env.GS_PROXY_EGRESS_ALLOWLIST;
  });

  it('answers as the system resolver does when the private block is off', async () => {
    answers.value = '10.1.2.3';
    const { err, address } = await resolve();
    expect(err).toBeNull();
    expect(address).toBe('10.1.2.3');
  });

  it('refuses a name that resolves to an internal address when the block is on', async () => {
    process.env.GS_PROXY_BLOCK_PRIVATE = 'true';
    answers.value = '169.254.169.254';
    const { err } = await resolve();
    expect(err?.code).toBe('EGRESS_BLOCKED');
    expect(err?.message).toContain('169.254.169.254');
  });

  it('refuses the whole answer when one of several addresses is internal', async () => {
    process.env.GS_PROXY_BLOCK_PRIVATE = 'true';
    answers.value = [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    const { err } = await resolve({ all: true });
    expect(err?.code).toBe('EGRESS_BLOCKED');
  });

  it('hands the socket the public address it judged', async () => {
    process.env.GS_PROXY_BLOCK_PRIVATE = 'true';
    answers.value = [{ address: '93.184.216.34', family: 4 }];
    const { err, address } = await resolve({ all: true });
    expect(err).toBeNull();
    expect(address).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('passes a resolver failure through untouched', async () => {
    const failure = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    answers.value = failure;
    const { err } = await resolve();
    expect(err).toBe(failure);
  });
});

describe('every host socket is opened through egressLookup', () => {
  const src = dirname(fileURLToPath(import.meta.url));
  const protocols = readdirSync(src, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(src, entry.name, 'connection.ts'))
    .filter((path) => {
      try {
        readFileSync(path);
        return true;
      } catch {
        return false;
      }
    });

  it('finds the protocol connections', () => {
    expect(protocols.length).toBeGreaterThanOrEqual(4);
  });

  it.each(protocols)('%s dials with the judged resolver', (path) => {
    const code = readFileSync(path, 'utf8');
    const dials = code.match(/\.connect\(/g) ?? [];
    const guarded = code.match(/lookup: egressLookup/g) ?? [];
    expect(dials.length).toBeGreaterThan(0);
    expect(guarded.length).toBe(dials.length);
  });
});
