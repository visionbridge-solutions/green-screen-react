/**
 * What is typed into a non-display input field never leaves the proxy as a
 * picture of the screen.
 *
 * The screen buffer must hold a password as typed — the host is owed it on the
 * next AID. But `toScreenData()` is what every watcher of the session is
 * pushed on each keystroke (and what an integrator records), and `/read-mdt`
 * is a read-back of the same glass: both used to carry the characters. A real
 * terminal shows nothing there; neither does the proxy now. Protected
 * non-display text is the host's own and is left as it was.
 */
import { describe, expect, it, vi } from 'vitest';
import { TN5250Handler } from './protocols/tn5250-handler.js';
import { TN3270Handler } from './protocols/tn3270-handler.js';
import type { FieldDef } from './tn5250/screen.js';
import { CMD, FA, ORDER, WCC, encodeAddress } from './tn3270/constants.js';
import { charToEbcdic } from './encoding/ebcdic.js';

const NON_DISPLAY = 0x27;
const UNDERSCORE = 0x24;
const BYPASS = 0x20; // FFW1: a protected field

function field(row: number, col: number, length: number, attribute: number, ffw1 = 0): FieldDef {
  return { row, col, length, ffw1, ffw2: 0, fcw1: 0, fcw2: 0, attribute, rawAttrByte: attribute, modified: false };
}

function signOn() {
  const handler = new TN5250Handler();
  vi.spyOn(handler.connection, 'sendRaw').mockImplementation(() => {});
  const user = field(5, 52, 10, UNDERSCORE);
  const password = field(6, 52, 10, NON_DISPLAY);
  handler.screen.fields.push(user, password);
  const type = (f: FieldDef, text: string) => {
    handler.screen.cursorRow = f.row;
    handler.screen.cursorCol = f.col;
    handler.sendText(text);
  };
  return { handler, user, password, type };
}

describe('a 5250 non-display input field', () => {
  it('is blank in the frame while the buffer keeps what was typed', () => {
    const { handler, user, password, type } = signOn();
    type(user, 'OPERATOR1');
    type(password, 'S3CRETPW');

    const frame = handler.screen.toScreenData();
    expect(frame.content).toContain('OPERATOR1');
    expect(frame.content).not.toContain('S3CRETPW');
    expect(frame.content.split('\n')[6].slice(52, 62)).toBe(' '.repeat(10));
    // The host still gets the password: the buffer is untouched.
    expect(handler.screen.getFieldValue(password).trimEnd()).toBe('S3CRETPW');
    // And the frame still says where the field is and what kind it is.
    const flagged = frame.fields.find((f) => f.row === 6 && f.col === 52);
    expect(flagged?.is_input).toBe(true);
    expect(flagged?.is_non_display).toBe(true);
  });

  it('answers blanks to the field read-back, and still says the write landed', () => {
    const { handler, user, password, type } = signOn();
    type(user, 'OPERATOR1');
    type(password, 'S3CRETPW');

    const values = handler.screen.readFieldValues(false);
    const read = (f: FieldDef) => values.find((v) => v.row === f.row && v.col === f.col)!;
    expect(read(user).value.trimEnd()).toBe('OPERATOR1');
    expect(read(password).value).toBe(' '.repeat(10));
    expect(read(password).modified).toBe(true);
    expect(JSON.stringify(values)).not.toContain('S3CRETPW');
  });

  it('is blank where it wraps onto the next row', () => {
    const handler = new TN5250Handler();
    vi.spyOn(handler.connection, 'sendRaw').mockImplementation(() => {});
    const wrapped = field(3, 76, 8, NON_DISPLAY); // 4 cells on row 3, 4 on row 4
    handler.screen.fields.push(wrapped);
    handler.screen.cursorRow = 3;
    handler.screen.cursorCol = 76;
    handler.sendText('ABCDEFGH');

    const rows = handler.screen.toScreenData().content.split('\n');
    expect(rows[3].slice(76)).toBe('    ');
    expect(rows[4].slice(0, 4)).toBe('    ');
    expect(handler.screen.getFieldValue(wrapped)).toBe('ABCDEFGH');
  });

  it("leaves the host's own protected non-display text as it was", () => {
    const handler = new TN5250Handler();
    const hidden = field(8, 10, 6, NON_DISPLAY, BYPASS);
    handler.screen.fields.push(hidden);
    for (let i = 0; i < 6; i++) handler.screen.buffer[8 * handler.screen.cols + 10 + i] = 'HOSTND'[i];
    expect(handler.screen.concealsInput(hidden)).toBe(false);
    expect(handler.screen.toScreenData().content.split('\n')[8].slice(10, 16)).toBe('HOSTND');
  });
});

describe('a 3270 hidden input field', () => {
  function logon() {
    const handler = new TN3270Handler();
    (handler.connection as unknown as { sendRaw: (b: Buffer) => void }).sendRaw = () => {};
    const feed = (bytes: number[]) =>
      (handler as unknown as { onRecord: (r: Buffer) => void }).onRecord(Buffer.from(bytes));
    const eb = (text: string) => [...text].map((c) => charToEbcdic(c));
    const size = handler.screen.size;
    feed([
      CMD.ERASE_WRITE, WCC.KEYBOARD_RESTORE,
      ORDER.SBA, ...encodeAddress(2 * 80, size), ...eb('USERID'),
      ORDER.SF, 0x40,                                   // visible input
      ORDER.SBA, ...encodeAddress(2 * 80 + 20, size), ORDER.SF, FA.PROTECTED,
      ORDER.SBA, ...encodeAddress(3 * 80, size), ...eb('PASSWD'),
      ORDER.SF, FA.DISPLAY_HIDDEN,                      // hidden input
      ORDER.SBA, ...encodeAddress(3 * 80 + 20, size), ORDER.SF, FA.PROTECTED,
    ]);
    return handler;
  }

  it('is blank in the frame and in the read-back; the buffer keeps it', () => {
    const handler = logon();
    handler.screen.cursorAddr = 2 * 80 + 7;
    handler.encoder.insertText('HERC02');
    handler.screen.cursorAddr = 3 * 80 + 7;
    handler.encoder.insertText('S3CRETPW');

    const frame = handler.screen.toScreenData();
    expect(frame.content).toContain('HERC02');
    expect(frame.content).not.toContain('S3CRETPW');

    const values = handler.screen.readFieldValues(false);
    expect(JSON.stringify(values)).not.toContain('S3CRETPW');
    expect(values.some((v) => v.value.includes('HERC02'))).toBe(true);

    const hidden = handler.screen.fields.find((f) => handler.screen.concealsInput(f))!;
    expect(handler.screen.getFieldValue(hidden)).toContain('S3CRETPW');
  });
});
