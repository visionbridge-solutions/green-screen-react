/**
 * A WebSocket client hears and drives ITS session, and no other.
 *
 * Two holes, both closed here:
 *
 *  - every session's screen frame was also sent to each client that had not
 *    attached to a session — so a socket opened with the shared token and no
 *    `sessionId` received every tenant's terminal, keystroke by keystroke
 *    (an integrator relaying such a socket to a browser relayed all of it);
 *  - `reattach` bound any authenticated client to whichever session id it
 *    named, with no scope check — the one attach that skipped it.
 *
 * A client that named no session follows the DEFAULT session only (the
 * store's single one, where its scope reaches it); a foreign session answers a
 * reattach exactly as a missing one does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { broadcastScreenToSession, setupWebSocket } from './websocket.js';
import { mintScopedToken } from './security.js';
import { createSession, getAllSessions, type Session } from './session.js';
import { getSessionStore } from './session-store.js';

const BASE_TOKEN = 'base-secret-for-ws-tests';
let server: Server;
let url: string;
const open: WebSocket[] = [];

beforeAll(async () => {
  process.env.GS_PROXY_AUTH_TOKEN = BASE_TOKEN;
  server = createServer();
  setupWebSocket(server);
  server.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
});
afterAll(() => {
  delete process.env.GS_PROXY_AUTH_TOKEN;
  return new Promise<void>((resolve) => server.close(() => resolve()));
});
afterEach(async () => {
  for (const ws of open.splice(0)) ws.terminate();
  for (const s of Array.from(getAllSessions())) getSessionStore().delete(s.id);
  await pause(20);
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A stored session that reads as live, as one a REST connect left behind. */
function liveSession(scope: string | null): Session {
  const session = createSession('tn5250', scope);
  (session as unknown as { _status: object })._status = { connected: true, status: 'connected' };
  return session;
}

interface Client { ws: WebSocket; got: any[]; closed: Promise<number> }

async function client(token: string, sessionId?: string): Promise<Client> {
  const ws = new WebSocket(sessionId ? `${url}?sessionId=${sessionId}` : url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  open.push(ws);
  const got: any[] = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  await pause(30);
  got.length = 0; // drop the greeting frames; each test reads what follows
  return { ws, got, closed };
}

const frame = (mark: string) => ({ content: mark, fields: [] });
const screens = (c: Client) => c.got.filter((m) => m.type === 'screen').map((m) => m.data.content);

describe("a session's frames", () => {
  it('reach the clients attached to it, and never a client that named no session', async () => {
    const a = liveSession('org-a');
    const b = liveSession('org-b');
    const watcherA = await client(mintScopedToken('org-a', BASE_TOKEN), a.id);
    const unattachedBase = await client(BASE_TOKEN);
    const unattachedB = await client(mintScopedToken('org-b', BASE_TOKEN));

    broadcastScreenToSession(a.id, frame('SCREEN-OF-A'));
    broadcastScreenToSession(b.id, frame('SCREEN-OF-B'));
    await pause(50);

    expect(screens(watcherA)).toEqual(['SCREEN-OF-A']);
    expect(screens(unattachedBase)).toEqual([]);
    expect(screens(unattachedB)).toEqual([]);
  });

  it('are followed by an unattached client only while theirs is the one session, in its scope', async () => {
    const only = liveSession('org-a');
    const base = await client(BASE_TOKEN);
    const own = await client(mintScopedToken('org-a', BASE_TOKEN));
    const foreign = await client(mintScopedToken('org-b', BASE_TOKEN));

    broadcastScreenToSession(only.id, frame('THE-ONLY-SESSION'));
    await pause(50);

    expect(screens(base)).toEqual(['THE-ONLY-SESSION']);
    expect(screens(own)).toEqual(['THE-ONLY-SESSION']);
    expect(screens(foreign)).toEqual([]);
  });
});

describe('reattach', () => {
  it("refuses another scope's session exactly as it refuses a missing one", async () => {
    const theirs = liveSession('org-a');
    liveSession('org-b');
    const intruder = await client(mintScopedToken('org-b', BASE_TOKEN));

    intruder.ws.send(JSON.stringify({ type: 'reattach', sessionId: theirs.id }));
    await pause(50);
    const foreignAnswer = intruder.got.slice();
    intruder.got.length = 0;
    intruder.ws.send(JSON.stringify({ type: 'reattach', sessionId: '00000000-0000-4000-8000-000000000000' }));
    await pause(50);

    expect(foreignAnswer).toEqual([{ type: 'error', message: 'Session not found or disconnected' }]);
    expect(intruder.got).toEqual(foreignAnswer);

    intruder.got.length = 0;
    broadcastScreenToSession(theirs.id, frame('SCREEN-OF-A'));
    await pause(50);
    expect(screens(intruder)).toEqual([]);
  });

  it('binds a client to a session of its own scope, and the all-access client to any', async () => {
    const mine = liveSession('org-a');
    liveSession('org-b');
    const owner = await client(mintScopedToken('org-a', BASE_TOKEN));
    const controlPlane = await client(BASE_TOKEN);

    owner.ws.send(JSON.stringify({ type: 'reattach', sessionId: mine.id }));
    controlPlane.ws.send(JSON.stringify({ type: 'reattach', sessionId: mine.id }));
    await pause(60);
    expect(owner.got.some((m) => m.type === 'connected' && m.sessionId === mine.id)).toBe(true);
    expect(controlPlane.got.some((m) => m.type === 'connected' && m.sessionId === mine.id)).toBe(true);

    owner.got.length = 0;
    broadcastScreenToSession(mine.id, frame('MINE'));
    await pause(50);
    expect(screens(owner)).toEqual(['MINE']);
  });
});

describe('the upgrade', () => {
  it("closes a scoped client that names another scope's session", async () => {
    const theirs = liveSession('org-a');
    const intruder = await client(mintScopedToken('org-b', BASE_TOKEN), theirs.id);
    expect(await intruder.closed).toBe(1008);
  });
});
