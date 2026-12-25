import { createHash } from 'crypto';
import { SCREEN } from './constants.js';
import type { EbcdicCodePage } from '../encoding/ebcdic.js';
import { isDbcsGlyph } from '../encoding/ebcdic-jp.js';
import type { ScreenData, Field, CellExtAttr } from 'green-screen-types';
import { computeStructuralSignature } from '../structural-signature.js';
import { computeScreenId } from './screen-id.js';
import { commandKeysWithoutData } from './command-keys.js';

/**
 * Per-cell extended attribute set from WEA (Write Extended Attribute, 0x12)
 * orders. Each component is optional and applies on top of the base field
 * attribute when rendering. 0 means "inherit from field attribute".
 *
 * Per 5250 Functions Reference, WEA types:
 *   0x01 — extended color (0x00..0x07: green/blue/red/pink/turquoise/yellow/white)
 *   0x02 — extended highlight (underscore/reverse/blink/column-sep)
 *   0x03 — character set (CGCS id)
 *   0x04 — transparency / field outlining
 */
export interface ExtAttr {
  color: number;      // extended color byte (0 = inherit)
  highlight: number;  // extended highlight byte (0 = inherit)
  charSet: number;    // character set id (0 = default)
}

interface SavedScreenState {
  buffer: string[];
  attrBuffer: number[];
  extAttrBuffer: (ExtAttr | null)[];
  dbcsCont: boolean[];
  dbcsShift: number[];
  fields: FieldDef[];
  cursorRow: number;
  cursorCol: number;
  // Per lib5250 session.c:1389-1394: save/restore read state and display metadata
  readOpcode: number;
  keyboardLocked: boolean;
  headerData: number[];
  windowList: WindowDef[];
  selectionFields: SelectionFieldDef[];
  scrollbarList: ScrollbarDef[];
}

export interface WindowDef {
  row: number;       // 0-based top-left of border
  col: number;       // 0-based top-left of border
  height: number;    // content height (inside border)
  width: number;     // content width (inside border)
  title?: string;    // title text from Window Title/Footer minor structure
  footer?: string;   // footer text from Window Title/Footer minor structure
}

export interface FieldDef {
  row: number;
  col: number;
  length: number;
  ffw1: number;        // First FFW byte
  ffw2: number;        // Second FFW byte
  fcw1: number;        // First FCW byte (0 if no FCW)
  fcw2: number;        // Second FCW byte (0 if no FCW)
  attribute: number;   // Display attribute (may include SA context)
  rawAttrByte: number; // Raw 0x20–0x3F attribute byte from data stream (0 if none)
  modified: boolean;
  /** Field synthesized from a bare SBA+attribute byte (no explicit SF order).
   *  Input-vs-protected inference is heuristic — validated in
   *  calculateFieldLengths against same-row termination. */
  synthetic?: boolean;
  /** Where `length` came from.
   *
   *  'declared' — the 2-byte length the host sent in its SF order. Authoritative:
   *  it is the width the host program will actually accept.
   *
   *  'inferred' — calculateFieldLengths measured the gap to the next field
   *  because no SF length was available. An upper bound, often far larger than
   *  the real field (a trailing field infers everything to the end of its row;
   *  a guess never crosses a row boundary — only a declared width can wrap).
   *
   *  Integrators MUST NOT size input against an inferred length: a host silently
   *  keeps only the first N characters of an over-long write, so an inflated
   *  width turns a rejected value into a corrupted one. */
  lengthSource?: 'declared' | 'inferred';
  /** Part of a continued (multi-line wrapping) field group. Per lib5250 field.h:66-70. */
  continuous?: boolean;
  /** First subfield of a continued field group (FCW 0x8601). */
  continuedFirst?: boolean;
  /** Middle subfield of a continued field group (FCW 0x8603). */
  continuedMiddle?: boolean;
  /** Last subfield of a continued field group (FCW 0x8602). */
  continuedLast?: boolean;
  /** Word-wrap enabled (FCW 0x8680). */
  wordwrap?: boolean;

  // --- FCW metadata (per lib5250 session.c:1577-1661) ---

  /** Resequence number (FCW 0x80xx) — non-zero means tab order follows this index. */
  resequence?: number;
  /** Cursor progression id (FCW 0x88xx) — alternate cursor progression target. */
  progressionId?: number;
  /** Highlight-on-entry attribute (FCW 0x89xx) — attribute byte applied when
   *  the cursor enters this field; reverts on exit. */
  highlightEntryAttr?: number;
  /** Transparency mode (FCW 0x84xx) — send bytes without EBCDIC translation. */
  transparency?: number;
  /** Pointer AID (FCW 0x8Axx) — AID byte sent on mouse click inside this field. */
  pointerAid?: number;
  /** Forward-edge trigger (FCW 0x8501) — auto-enter when cursor crosses right edge. */
  forwardEdge?: boolean;
  /** Self-check MOD10 validation required (FCW 0xB1A0). */
  selfCheckMod10?: boolean;
  /** Self-check MOD11 validation required (FCW 0xB140). */
  selfCheckMod11?: boolean;

  // --- Ideographic / DBCS FCWs (per lib5250 session.c:1597-1611) ---

  /** Ideographic-only input (FCW 0x8200) — DBCS characters only. */
  ideographicOnly?: boolean;
  /** Ideographic data type (FCW 0x8220) — DBCS data field. */
  ideographicData?: boolean;
  /** Ideographic either (FCW 0x8240) — DBCS or SBCS. */
  ideographicEither?: boolean;
  /** Ideographic open (FCW 0x8280 / 0x82C0) — DBCS with shift-in/out markers. */
  ideographicOpen?: boolean;

  // --- Peripheral input (not user-visible but preserved for completeness) ---
  magstripe?: boolean;
  lightpen?: boolean;
  magandlight?: boolean;
  lightandattn?: boolean;
}

export interface SelectionChoice {
  text: string;
  row: number;
  col: number;
}

export interface SelectionFieldDef {
  row: number;
  col: number;
  numRows: number;
  numCols: number;
  choices: SelectionChoice[];
}

/**
 * Scrollbar defined by a WDSF Define Scrollbar (0x53) structured field.
 * Per lib5250 scrollbar.h / session.c:3362-3451.
 */
export interface ScrollbarDef {
  row: number;        // 1-based screen row (per lib5250 convention)
  col: number;        // 1-based screen col
  direction: 0 | 1;   // 0 = vertical, 1 = horizontal
  rowscols: number;   // total rows/columns scrollable
  sliderpos: number;  // current slider position
  size: number;       // scrollbar size
}

export class ScreenBuffer {
  rows: number;
  cols: number;
  /** Character buffer stored as UTF-8 characters */
  buffer: string[];
  /** Attribute buffer (display attribute per cell) */
  attrBuffer: number[];
  /**
   * Extended attribute buffer (per-cell, nullable). Populated from WEA
   * orders — sparse/null when no extended attributes are set for a cell.
   */
  extAttrBuffer: (ExtAttr | null)[];
  /**
   * DBCS continuation marker: cells that hold the second half of a
   * double-byte Kanji character. The first cell holds the rendered glyph;
   * the second cell is rendered as empty but reserved for layout.
   */
  dbcsCont: boolean[];
  /**
   * DBCS shift-control marker per cell: 0 = none, 1 = Shift-Out (0x0E),
   * 2 = Shift-In (0x0F). SO/SI occupy screen cells (rendered as spaces)
   * — without this mark their cells re-encode as 0x40 and the field loses
   * round-trip identity on the wire.
   */
  dbcsShift: number[];
  /** EBCDIC single-byte code page used to decode/encode character data. */
  codePage: EbcdicCodePage = 'cp37';
  fields: FieldDef[] = [];
  cursorRow: number = 0;
  cursorCol: number = 0;
  /** Keyboard locked by host (X SYSTEM indicator) */
  keyboardLocked: boolean = false;
  /** Insert mode (true) vs overwrite mode (false). Default is overwrite per real 5250. */
  insertMode: boolean = false;
  /** Cursor position saved before WRITE_ERROR_CODE moved it, for Reset to restore */
  savedCursorBeforeError: { row: number; col: number } | null = null;
  /** Message waiting indicator */
  messageWaiting: boolean = false;
  /** Pending alarm/beep from CC2 */
  pendingAlarm: boolean = false;
  /** Stack of saved screen states for SAVE_SCREEN / RESTORE_SCREEN */
  screenStack: SavedScreenState[] = [];
  /** Active windows (for tracking; borders rendered directly into buffer) */
  windowList: WindowDef[] = [];
  /** Selection fields parsed from WDSF DEFINE_SELECTION_FIELD */
  selectionFields: SelectionFieldDef[] = [];
  /** Scrollbars parsed from WDSF DEFINE_SCROLL_BAR */
  scrollbarList: ScrollbarDef[] = [];
  /**
   * Start-of-Header data bytes from the last SOH order (per lib5250
   * dbuffer.h:66-67). Byte 3 (1-based) specifies the error message row.
   * Kept here so encoder/display can query the configured message line.
   */
  headerData: number[] = [];
  /**
   * Saved contents of the message line row, captured before
   * WRITE_ERROR_CODE painted an error message onto it. Restored on Reset
   * (when the INHIBIT indicator clears) per lib5250 display.c:1861-1876.
   */
  savedMsgLine: string[] | null = null;
  /** Row (0-based) where savedMsgLine was captured from. */
  savedMsgLineRow: number = -1;
  /**
   * The message the host's last WRITE_ERROR_CODE wrote, in answer to the
   * last AID. Reset restores the saved message line, so without this the
   * host's words are gone from the buffer the moment the operator error
   * state is cleared — a reader after the Reset sees the screen as if the
   * host had said nothing. Kept through Reset; dropped when the next AID
   * goes out (it then answers a key the host has not seen yet).
   */
  hostErrorLine: { text: string; row: number } | null = null;
  /** True from WRITE_ERROR_CODE until Reset: the keyboard is inhibited by
   *  the host's error, not by a transaction still in flight. */
  errorStateActive = false;
  /**
   * Persistent Insert Cursor position from IC order. Per lib5250
   * display.c:458-462 (set_pending_insert) and display.c:614-635
   * (set_cursor_home). Set by IC order, cleared by SOH and CLEAR_UNIT.
   * When set, setCursorHome goes to this position instead of the first
   * input field.
   */
  pendingInsert = false;
  pendingInsertRow = 0;
  pendingInsertCol = 0;

  /**
   * Current Read command opcode — set when the host sends a Read command
   * (READ_INPUT_FIELDS, READ_MDT_FIELDS, READ_MDT_FIELDS_ALT, READ_IMMEDIATE,
   * READ_IMMEDIATE_ALT). Cleared to 0 when the client replies with an AID key.
   * Per lib5250 session.c:2353, session.c:381-433.
   */
  readOpcode: number = 0;

  constructor(rows = SCREEN.ROWS_24, cols = SCREEN.COLS_80) {
    this.rows = rows;
    this.cols = cols;
    const size = rows * cols;
    this.buffer = new Array(size).fill(' ');
    this.attrBuffer = new Array(size).fill(0x20); // normal
    this.extAttrBuffer = new Array(size).fill(null);
    this.dbcsCont = new Array(size).fill(false);
    this.dbcsShift = new Array(size).fill(0);
  }

  get size(): number {
    return this.rows * this.cols;
  }

  /** Resize the screen buffer, clearing all content and fields. */
  resize(rows: number, cols: number): void {
    this.rows = rows;
    this.cols = cols;
    const size = rows * cols;
    this.buffer = new Array(size).fill(' ');
    this.attrBuffer = new Array(size).fill(0x20);
    this.extAttrBuffer = new Array(size).fill(null);
    this.dbcsCont = new Array(size).fill(false);
    this.dbcsShift = new Array(size).fill(0);
    this.fields = [];
    this.cursorRow = 0;
    this.cursorCol = 0;
  }

  /** Convert row,col to linear offset */
  offset(row: number, col: number): number {
    return row * this.cols + col;
  }

  /** Convert linear offset to row,col */
  toRowCol(offset: number): { row: number; col: number } {
    return {
      row: Math.floor(offset / this.cols),
      col: offset % this.cols,
    };
  }

  /** Set a character at row,col */
  setChar(row: number, col: number, char: string): void {
    const off = this.offset(row, col);
    if (off >= 0 && off < this.size) {
      this.buffer[off] = char;
    }
  }

  /** Get a character at row,col */
  getChar(row: number, col: number): string {
    const off = this.offset(row, col);
    return off >= 0 && off < this.size ? this.buffer[off] : ' ';
  }

  /** Set attribute at row,col */
  setAttr(row: number, col: number, attr: number): void {
    const off = this.offset(row, col);
    if (off >= 0 && off < this.size) {
      this.attrBuffer[off] = attr;
    }
  }

  /** Set character at a linear address */
  setCharAt(addr: number, char: string): void {
    if (addr >= 0 && addr < this.size) {
      this.buffer[addr] = char;
    }
  }

  /** Set attribute at a linear address */
  setAttrAt(addr: number, attr: number): void {
    if (addr >= 0 && addr < this.size) {
      this.attrBuffer[addr] = attr;
    }
  }

  /** Set (or clear) the extended attribute set at a linear address. */
  setExtAttrAt(addr: number, ext: ExtAttr | null): void {
    if (addr >= 0 && addr < this.size) {
      this.extAttrBuffer[addr] = ext;
    }
  }

  /** Clear the entire screen */
  clear(): void {
    this.buffer.fill(' ');
    this.attrBuffer.fill(0x20);
    this.extAttrBuffer.fill(null);
    this.dbcsCont.fill(false);
    this.dbcsShift.fill(0);
    this.fields = [];
    this.selectionFields = [];
    this.cursorRow = 0;
    this.cursorCol = 0;
  }

  /**
   * Full display-state reset to a blank screen — used on (re)connect.
   * Unlike `clear()` (a CLEAR_UNIT that keeps window/header/read state per
   * 5250 semantics), this drops *every* piece of accumulated screen state so
   * a reattached session can never render the pre-drop screen's fields,
   * windows, or buffer. Dimensions and the negotiated code page are
   * preserved — they belong to the connection, not the screen content.
   */
  reset(): void {
    const size = this.size;
    this.buffer = new Array(size).fill(' ');
    this.attrBuffer = new Array(size).fill(0x20);
    this.extAttrBuffer = new Array(size).fill(null);
    this.dbcsCont = new Array(size).fill(false);
    this.dbcsShift = new Array(size).fill(0);
    this.fields = [];
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.keyboardLocked = false;
    this.insertMode = false;
    this.savedCursorBeforeError = null;
    this.messageWaiting = false;
    this.pendingAlarm = false;
    this.screenStack = [];
    this.windowList = [];
    this.selectionFields = [];
    this.scrollbarList = [];
    this.headerData = [];
    this.savedMsgLine = null;
    this.savedMsgLineRow = -1;
    this.hostErrorLine = null;
    this.errorStateActive = false;
    this.pendingInsert = false;
    this.pendingInsertRow = 0;
    this.pendingInsertCol = 0;
    this.readOpcode = 0;
  }

  /** Clear the error/message line (last row) */
  clearErrorLine(): void {
    const start = this.offset(this.rows - 1, 0);
    for (let i = start; i < start + this.cols; i++) {
      this.buffer[i] = ' ';
      this.attrBuffer[i] = 0x20;
    }
  }

  /** Fill range [start, end) with a character */
  fillRange(start: number, end: number, char: string): void {
    for (let i = start; i < end && i < this.size; i++) {
      this.buffer[i] = char;
    }
  }

  /**
   * Get the content of a field as its logical string. Cell-honest for
   * DBCS: SO/SI cells are shift structure, not content, and continuation
   * cells (empty string) contribute nothing — so a field holding
   * SO+漢+cont+SI reads back as "漢". SBCS fields are unchanged (join).
   */
  getFieldValue(field: FieldDef): string {
    const start = this.offset(field.row, field.col);
    let out = '';
    for (let i = 0; i < field.length && start + i < this.size; i++) {
      const addr = start + i;
      if (this.dbcsShift[addr]) continue;
      out += this.buffer[addr];
    }
    return out;
  }

  /** True if any FCW marks the field as DBCS-accepting. */
  isDbcsField(field: FieldDef): boolean {
    return !!(field.ideographicOnly || field.ideographicData
      || field.ideographicOpen || field.ideographicEither);
  }

  /**
   * True if the field's DBCS data carries SO/SI shift markers on screen.
   * Ideographic OPEN and EITHER fields bracket DBCS runs with SO/SI;
   * ideographic-ONLY / DATA fields hold bare byte pairs.
   */
  fieldUsesShiftMarks(field: FieldDef): boolean {
    return !!(field.ideographicOpen || field.ideographicEither);
  }

  /**
   * Set the content of a field. Cell-honest: a DBCS glyph occupies a
   * glyph cell + continuation cell (plus SO/SI shift cells on shifted
   * fields); every written cell's cont/shift marks are made consistent.
   */
  setFieldValue(field: FieldDef, value: string): void {
    const start = this.offset(field.row, field.col);

    if (this.isDbcsField(field)) {
      const cells = this.layoutDbcsCells(field, value);
      for (let i = 0; i < field.length; i++) {
        const c = i < cells.length ? cells[i] : null;
        this.buffer[start + i] = c ? c.ch : ' ';
        this.dbcsCont[start + i] = !!c?.cont;
        this.dbcsShift[start + i] = c?.shift ?? 0;
      }
      this.setFieldMdt(field);
      return;
    }

    for (let i = 0; i < field.length; i++) {
      this.buffer[start + i] = i < value.length ? value[i] : ' ';
      this.dbcsCont[start + i] = false;
      this.dbcsShift[start + i] = 0;
    }
    this.setFieldMdt(field);
  }

  /**
   * Lay a logical string out as screen cells for a DBCS-capable field:
   * glyph + continuation pairs, SO/SI brackets on shifted fields, and a
   * truncation that never splits a pair or drops a closing SI.
   */
  private layoutDbcsCells(
    field: FieldDef,
    value: string,
  ): { ch: string; cont?: boolean; shift?: number }[] {
    const shifted = this.fieldUsesShiftMarks(field);
    const cells: { ch: string; cont?: boolean; shift?: number }[] = [];
    let inDbcs = false;
    for (const ch of value) {
      if (isDbcsGlyph(ch)) {
        if (!inDbcs && shifted) cells.push({ ch: ' ', shift: 1 });
        inDbcs = true;
        cells.push({ ch });
        cells.push({ ch: '', cont: true });
      } else {
        if (inDbcs && shifted) cells.push({ ch: ' ', shift: 2 });
        inDbcs = false;
        cells.push({ ch });
      }
    }
    if (inDbcs && shifted) cells.push({ ch: ' ', shift: 2 });

    if (cells.length > field.length) {
      const endsSI = shifted && cells[cells.length - 1].shift === 2;
      if (endsSI) cells.pop();
      const budget = field.length - (endsSI ? 1 : 0);
      while (cells.length > budget) {
        const c = cells.pop();
        if (c?.cont) cells.pop(); // a pair leaves or stays whole
      }
      if (endsSI) {
        if (cells.length && cells[cells.length - 1].shift === 1) {
          cells.pop(); // run truncated to nothing — drop its SO too
        } else {
          cells.push({ ch: ' ', shift: 2 });
        }
      }
    }
    return cells;
  }

  /**
   * Mark a field's MDT bit. For continued subfields, propagates to the
   * "first" subfield of the group per lib5250 field.c:458-481.
   * Call this instead of `field.modified = true` directly.
   */
  setFieldMdt(field: FieldDef): void {
    if (field.continuous && !field.continuedFirst) {
      // Walk backward through the fields list to find the "first" subfield
      const idx = this.fields.indexOf(field);
      for (let i = idx - 1; i >= 0; i--) {
        const prev = this.fields[i];
        if (!prev.continuous) break;
        if (prev.continuedFirst) {
          prev.modified = true;
          return;
        }
      }
    }
    field.modified = true;
  }

  /** Find the field at cursor position */
  getFieldAtCursor(): FieldDef | null {
    return this.getFieldAt(this.cursorRow, this.cursorCol);
  }

  /** Find the field containing a given position */
  getFieldAt(row: number, col: number): FieldDef | null {
    const pos = this.offset(row, col);
    for (const field of this.fields) {
      const start = this.offset(field.row, field.col);
      if (pos >= start && pos < start + field.length) {
        return field;
      }
    }
    return null;
  }

  /** Whether a field is an input field (not bypass/protected) */
  isInputField(field: FieldDef): boolean {
    return (field.ffw1 & 0x20) === 0; // BYPASS bit not set
  }

  /**
   * The input field Tab (direction 1) or Backtab (-1) moves to from the
   * buffer position `pos`: the non-bypass fields in spatial order, or in
   * resequence order when the format resequences them (FCW 0x80xx — fields
   * with a resequence number first, in that order, the rest after them in
   * spatial order). Wraps at either end. Null when the screen has no input
   * field. Per lib5250 display.c:2089 (set_cursor_next/prev_logical_field),
   * which does not filter by display attribute either.
   */
  adjacentInputField(pos: number, direction: 1 | -1): FieldDef | null {
    const inputFields = this.fields.filter(f => this.isInputField(f));
    if (inputFields.length === 0) return null;

    const hasResequence = inputFields.some(f => f.resequence && f.resequence > 0);
    const orderOf = (f: FieldDef): number => {
      if (hasResequence) {
        const base = f.resequence && f.resequence > 0 ? f.resequence : 10000;
        return base * 1_000_000 + this.offset(f.row, f.col);
      }
      return this.offset(f.row, f.col);
    };
    inputFields.sort((a, b) => orderOf(a) - orderOf(b));

    const curIdx = inputFields.findIndex(f => {
      const start = this.offset(f.row, f.col);
      return pos >= start && pos < start + f.length;
    });
    if (direction === 1) {
      return curIdx >= 0 && curIdx + 1 < inputFields.length
        ? inputFields[curIdx + 1]
        : inputFields[0];
    }
    return curIdx > 0 ? inputFields[curIdx - 1] : inputFields[inputFields.length - 1];
  }

  /**
   * Set cursor to "home" position per lib5250 display.c:614-635:
   *   1) If pending insert (from a prior IC order), go to the IC position
   *   2) Otherwise, first position of the first non-bypass field
   *   3) Otherwise, (0,0)
   */
  setCursorHome(): void {
    if (this.pendingInsert) {
      this.cursorRow = this.pendingInsertRow;
      this.cursorCol = this.pendingInsertCol;
      return;
    }
    for (const f of this.fields) {
      if (this.isInputField(f)) {
        this.cursorRow = f.row;
        this.cursorCol = f.col;
        return;
      }
    }
    this.cursorRow = 0;
    this.cursorCol = 0;
  }

  /** Whether a field is highlighted (high intensity) */
  isHighlighted(field: FieldDef): boolean {
    return field.attribute === 0x22;
  }

  /** Whether a field is reverse video */
  isReverse(field: FieldDef): boolean {
    return field.attribute === 0x21;
  }

  /** Whether a field is non-display (password) */
  isNonDisplay(field: FieldDef): boolean {
    return field.attribute === 0x27;
  }

  /**
   * Whether what is typed into a field is kept off the glass: a non-display
   * INPUT field — the one `toScreenData` flags `is_input` + `is_non_display`.
   * The buffer holds its characters (the host is owed them on the next AID);
   * nothing that leaves the proxy as a picture of the screen does.
   */
  concealsInput(field: FieldDef): boolean {
    return this.isInputField(field) && this.isNonDisplay(field);
  }

  /** Buffer offsets of every cell a concealed input field covers. */
  private concealedCells(): Set<number> {
    const cells = new Set<number>();
    const size = this.rows * this.cols;
    for (const f of this.fields) {
      if (!this.concealsInput(f)) continue;
      const start = f.row * this.cols + f.col;
      for (let i = 0; i < f.length && start + i < size; i++) cells.add(start + i);
    }
    return cells;
  }

  /**
   * Determine which row to use as the operator error/message line.
   * Per lib5250 dbuffer.c:934-944: byte 3 of the SOH header (1-based) if
   * set, otherwise the last row.
   */
  msgLineRow(): number {
    if (this.headerData.length >= 4) {
      const l = this.headerData[3] - 1;
      if (l >= 0 && l <= this.rows - 1) return l;
    }
    return this.rows - 1;
  }

  /** Save the current contents of the message line row for later restore. */
  saveMsgLine(): void {
    const row = this.msgLineRow();
    const start = this.offset(row, 0);
    this.savedMsgLine = this.buffer.slice(start, start + this.cols);
    this.savedMsgLineRow = row;
  }

  /**
   * Restore the previously saved message line (called on Reset when the
   * keyboard unlocks after an error).
   */
  restoreMsgLine(): void {
    if (!this.savedMsgLine || this.savedMsgLineRow < 0) return;
    const start = this.offset(this.savedMsgLineRow, 0);
    for (let i = 0; i < this.cols && i < this.savedMsgLine.length; i++) {
      this.buffer[start + i] = this.savedMsgLine[i];
    }
    this.savedMsgLine = null;
    this.savedMsgLineRow = -1;
  }

  /** Whether a field should render with an underline.
   *
   *  Strict 5250 attribute-byte mode: only fields whose attribute byte has
   *  the UL bits explicitly set (lower 3 bits = 4=UL, 5=UL+RI, 6=UL+HI;
   *  exclude 7=ND) are marked underscored. Covers all color+underscore
   *  combos (green+UL=0x24, turquoise+UL=0x34, blue+UL=0x3C, etc.).
   *
   *  This used to also apply an "input-field convention" — mark every
   *  input field as underscored even when the host left the attribute as
   *  NORMAL (0x20), to mimic IBM ACS/Mocha which paint an underline under
   *  every input zone. We dropped that convention: it overrode the host's
   *  intent. Developers who omit DSPATR(UL) on a DDS field now actually
   *  get a non-underlined field, as the DDS specifies. Hosts that want
   *  every input field underlined should put DSPATR(UL) on each one (the
   *  IBM-standard way to express that intent). */
  isUnderscored(field: FieldDef): boolean {
    const type = field.attribute & 0x07;
    return type >= 0x04 && type < 0x07;
  }

  /** Whether a field has the FFW mandatory entry flag (CHECK(ME)) */
  isMandatory(field: FieldDef): boolean {
    return (field.ffw2 & 0x08) !== 0;
  }

  /** Whether an input field is visually interactive (underscored or password) */
  isVisibleInput(field: FieldDef): boolean {
    return this.isInputField(field) && (this.isUnderscored(field) || this.isNonDisplay(field));
  }

  /** Whether the field's OWN attribute byte indicates underscore (not inherited from SA context).
   *  Lower 3 bits: 4=UL, 5=UL+RI, 6=UL+HI. Excludes 7=ND. */
  hasNativeUnderscore(field: FieldDef): boolean {
    const type = field.rawAttrByte & 0x07;
    return type >= 0x04 && type < 0x07;
  }

  /** Whether the field's OWN attribute byte indicates non-display (lower 3 bits = 7). */
  hasNativeNonDisplay(field: FieldDef): boolean {
    return (field.rawAttrByte & 0x07) === 0x07;
  }

  /**
   * Decode the 5250 color from a raw field attribute byte (0x20-0x3F).
   *
   * 5250 color model:
   *   Bits 4-3 select color group, bit 1 selects intensity:
   *   | Bits 4-3 | Normal (bit1=0) | High Intensity (bit1=1) |
   *   |----------|-----------------|-------------------------|
   *   | 00 (0x20)| green           | white                   |
   *   | 01 (0x28)| red             | red                     |
   *   | 10 (0x30)| turquoise       | yellow                  |
   *   | 11 (0x38)| pink            | blue                    |
   */
  static attrColor(rawAttrByte: number): 'green' | 'white' | 'red' | 'turquoise' | 'yellow' | 'pink' | 'blue' {
    const colorGroup = rawAttrByte & 0x18; // bits 4-3
    const highIntensity = (rawAttrByte & 0x02) !== 0; // bit 1
    switch (colorGroup) {
      case 0x00: return highIntensity ? 'white' : 'green';
      case 0x08: return 'red';
      case 0x10: return highIntensity ? 'yellow' : 'turquoise';
      case 0x18: return highIntensity ? 'blue' : 'pink';
      default: return 'green';
    }
  }

  /** Upper bound on SAVE_SCREEN nesting. Real host flows nest a handful deep;
   *  the cap only exists so a host spamming SAVE_SCREEN (each entry is a full
   *  deep copy of buffer + attrs + fields) can't grow the stack unbounded and
   *  exhaust memory. RESTORE pops LIFO, so when the cap is hit we drop the
   *  OLDEST entry — realistic nesting is preserved, only a pathological flood
   *  loses its deepest-buried frames. */
  static MAX_SCREEN_STACK = 16;

  /** Save current screen state to the stack.
   *  Per lib5250 session.c:1377-1404: saves display buffer, fields, cursor,
   *  and read state so they can be restored later. */
  saveState(): void {
    if (this.screenStack.length >= ScreenBuffer.MAX_SCREEN_STACK) {
      this.screenStack.shift();
    }
    this.screenStack.push({
      buffer: [...this.buffer],
      attrBuffer: [...this.attrBuffer],
      extAttrBuffer: this.extAttrBuffer.map(e => (e ? { ...e } : null)),
      dbcsCont: [...this.dbcsCont],
      dbcsShift: [...this.dbcsShift],
      fields: this.fields.map(f => ({ ...f })),
      cursorRow: this.cursorRow,
      cursorCol: this.cursorCol,
      readOpcode: this.readOpcode,
      keyboardLocked: this.keyboardLocked,
      headerData: [...this.headerData],
      windowList: this.windowList.map(w => ({ ...w })),
      selectionFields: this.selectionFields.map(s => ({ ...s, choices: [...s.choices] })),
      scrollbarList: this.scrollbarList.map(sb => ({ ...sb })),
    });
  }

  /** Restore screen state from the stack. Returns false if stack is empty. */
  restoreState(): boolean {
    const state = this.screenStack.pop();
    if (!state) return false;
    this.buffer = state.buffer;
    this.attrBuffer = state.attrBuffer;
    this.extAttrBuffer = state.extAttrBuffer;
    this.dbcsCont = state.dbcsCont;
    this.dbcsShift = state.dbcsShift ?? new Array(this.size).fill(0);
    this.fields = state.fields;
    this.cursorRow = state.cursorRow;
    this.cursorCol = state.cursorCol;
    this.readOpcode = state.readOpcode;
    this.keyboardLocked = state.keyboardLocked;
    this.headerData = state.headerData;
    this.windowList = state.windowList;
    this.selectionFields = state.selectionFields;
    this.scrollbarList = state.scrollbarList;
    return true;
  }

  /**
   * Synthesize a window when the host uses SAVE_SCREEN but no CREATE_WINDOW.
   * Detects the content area written to the cleared screen, restores the saved
   * screen as background, and overlays the content with a border.
   */
  synthesizeWindow(): void {
    if (this.screenStack.length === 0) return;

    // Find the bounding box of non-empty content in current buffer
    let minRow = this.rows, maxRow = -1, minCol = this.cols, maxCol = -1;
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        if (this.buffer[this.offset(r, c)] !== ' ') {
          if (r < minRow) minRow = r;
          if (r > maxRow) maxRow = r;
          if (c < minCol) minCol = c;
          if (c > maxCol) maxCol = c;
        }
      }
    }
    if (maxRow < 0) return; // nothing written

    // Reject trivially small bounding boxes (cursor artifacts, stale chars)
    if (maxRow - minRow < 1 || maxCol - minCol < 2) return;

    // Require meaningful content — fewer than 3 non-space cells is noise
    let nonSpaceCount = 0;
    for (let r = minRow; r <= maxRow && nonSpaceCount < 3; r++) {
      for (let c = minCol; c <= maxCol && nonSpaceCount < 3; c++) {
        if (this.buffer[this.offset(r, c)] !== ' ') nonSpaceCount++;
      }
    }
    if (nonSpaceCount < 3) return;

    // A synthesized window models a fully-bordered, INSET popup: the consumer
    // (renderer) blanks the window's border ring — top/bottom rows and
    // left/right columns — and overlays a styled frame. That only round-trips
    // when the content box has room for a border on every side. If the box
    // reaches any screen edge, it is a full-screen application write (e.g. a
    // panel whose constant text starts at column 0), NOT a UIM prompter popup;
    // synthesizing a "window" for it makes the renderer blank the screen's own
    // edge cells — the column-0 clipping overlay where "Process"/"Update"/
    // "Prior" lose their first character. Leave the host's content intact.
    const isInsetPopup =
      minRow > 0 && maxRow < this.rows - 1 && minCol > 0 && maxCol < this.cols - 1;
    if (!isInsetPopup) return;

    // Save the prompted command content and fields
    const contentBuf = [...this.buffer];
    const contentAttr = [...this.attrBuffer];
    const contentFields = this.fields.map(f => ({ ...f }));
    const contentCursorRow = this.cursorRow;
    const contentCursorCol = this.cursorCol;

    // Restore saved screen as background (peek, don't pop — RESTORE_SCREEN will pop)
    const saved = this.screenStack[this.screenStack.length - 1];
    this.buffer = [...saved.buffer];
    this.attrBuffer = [...saved.attrBuffer];

    // Check if there's room for borders (at least 1 cell of space on each side)
    const hasTopBorder = minRow > 0;
    const hasBotBorder = maxRow < this.rows - 1;
    const hasLeftBorder = minCol > 0;
    const hasRightBorder = maxCol < this.cols - 1;

    if (hasTopBorder || hasBotBorder || hasLeftBorder || hasRightBorder) {
      const bTop = hasTopBorder ? minRow - 1 : minRow;
      const bLeft = hasLeftBorder ? minCol - 1 : minCol;
      const bBot = hasBotBorder ? maxRow + 1 : maxRow;
      const bRight = hasRightBorder ? maxCol + 1 : maxCol;

      const setBorder = (r: number, c: number, ch: string) => {
        if (r >= 0 && r < this.rows && c >= 0 && c < this.cols) {
          const addr = this.offset(r, c);
          this.buffer[addr] = ch;
          this.attrBuffer[addr] = 0x22;
        }
      };

      // Horizontal edges
      if (hasTopBorder) for (let c = bLeft; c <= bRight; c++) setBorder(bTop, c, '.');
      if (hasBotBorder) for (let c = bLeft; c <= bRight; c++) setBorder(bBot, c, '.');

      // Vertical edges
      if (hasLeftBorder) for (let r = minRow; r <= maxRow; r++) setBorder(r, bLeft, ':');
      if (hasRightBorder) for (let r = minRow; r <= maxRow; r++) setBorder(r, bRight, ':');

      // Corners
      if (hasTopBorder && hasLeftBorder) setBorder(bTop, bLeft, '.');
      if (hasTopBorder && hasRightBorder) setBorder(bTop, bRight, '.');
      if (hasBotBorder && hasLeftBorder) setBorder(bBot, bLeft, ':');
      if (hasBotBorder && hasRightBorder) setBorder(bBot, bRight, ':');

      // Erase content area inside the border (clear saved screen artifacts)
      for (let r = minRow; r <= maxRow; r++) {
        for (let c = minCol; c <= maxCol; c++) {
          const addr = this.offset(r, c);
          this.buffer[addr] = ' ';
          this.attrBuffer[addr] = 0x20;
        }
      }
    }

    // Copy prompted command content into the area
    for (let r = minRow; r <= maxRow; r++) {
      for (let c = minCol; c <= maxCol; c++) {
        const addr = this.offset(r, c);
        this.buffer[addr] = contentBuf[addr];
        this.attrBuffer[addr] = contentAttr[addr];
      }
    }

    // Restore content fields and cursor
    this.fields = contentFields;
    this.cursorRow = contentCursorRow;
    this.cursorCol = contentCursorCol;

    // Track as a synthetic window (deduplicate by geometry)
    const newWin: WindowDef = {
      row: Math.max(0, minRow - 1),
      col: Math.max(0, minCol - 1),
      height: maxRow - minRow + 1,
      width: maxCol - minCol + 1,
    };
    const isDup = this.windowList.some(
      w => w.row === newWin.row && w.col === newWin.col
        && w.height === newWin.height && w.width === newWin.width
    );
    if (!isDup) {
      this.windowList.push(newWin);
      if (this.windowList.length > 10) this.windowList = this.windowList.slice(-10);
    }
  }

  /** Erase a rectangular region (inclusive bounds, 0-based) */
  eraseRegion(startRow: number, startCol: number, endRow: number, endCol: number): void {
    for (let r = startRow; r <= endRow; r++) {
      for (let c = startCol; c <= endCol; c++) {
        const addr = this.offset(r, c);
        if (addr >= 0 && addr < this.size) {
          this.buffer[addr] = ' ';
          this.attrBuffer[addr] = 0x20;
        }
      }
    }
  }

  /** Render a window border with default characters */
  renderWindowBorder(row: number, col: number, height: number, width: number): void {
    this.renderWindowBorderCustom(row, col, height, width,
      { ul: '.', top: '.', ur: '.', left: ':', right: ':', ll: ':', bot: '.', lr: ':' },
      '', '');
  }

  /** Render a window border with custom characters and optional title/footer.
   *  Per lib5250 session.c:3129-3349. */
  renderWindowBorderCustom(
    row: number, col: number, height: number, width: number,
    chars: { ul: string; top: string; ur: string; left: string; right: string; ll: string; bot: string; lr: string },
    title: string, footer: string,
  ): void {
    const botRow = row + height + 1;
    const rightCol = col + width + 1;

    const setBorder = (r: number, c: number, ch: string) => {
      if (r >= 0 && r < this.rows && c >= 0 && c < this.cols) {
        const addr = this.offset(r, c);
        this.buffer[addr] = ch;
        this.attrBuffer[addr] = 0x22; // high intensity for border
      }
    };

    // Corners
    setBorder(row, col, chars.ul);
    setBorder(row, rightCol, chars.ur);
    setBorder(botRow, col, chars.ll);
    setBorder(botRow, rightCol, chars.lr);

    // Top and bottom edges
    for (let c = col + 1; c < rightCol; c++) {
      setBorder(row, c, chars.top);
      setBorder(botRow, c, chars.bot);
    }

    // Left and right edges
    for (let r = row + 1; r < botRow; r++) {
      setBorder(r, col, chars.left);
      setBorder(r, rightCol, chars.right);
    }

    // Window title (centered on top border)
    if (title) {
      const startCol = col + 1 + Math.max(0, Math.floor((width - title.length) / 2));
      for (let i = 0; i < title.length && startCol + i < rightCol; i++) {
        setBorder(row, startCol + i, title[i]);
      }
    }

    // Window footer (centered on bottom border)
    if (footer) {
      const startCol = col + 1 + Math.max(0, Math.floor((width - footer.length) / 2));
      for (let i = 0; i < footer.length && startCol + i < rightCol; i++) {
        setBorder(botRow, startCol + i, footer[i]);
      }
    }
  }

  /**
   * Read the current value of input fields on the screen buffer. Used by
   * the proxy's /read-mdt primitive to give clients a cheap post-write
   * verification path: instead of diffing the whole screen, the client asks
   * "what's in the fields I just wrote to?"
   *
   * @param modifiedOnly — when true, only fields whose MDT bit is currently
   *   set are returned. When false, every input field (including unmodified)
   *   is returned. Protected fields are always excluded. A non-display input
   *   field answers blanks: a terminal never shows what was typed there, and
   *   this read-back is a view of the terminal (`modified` still says a write
   *   landed).
   */
  readFieldValues(modifiedOnly: boolean = true): import('green-screen-types').FieldValue[] {
    const out: import('green-screen-types').FieldValue[] = [];
    for (const f of this.fields) {
      if (!this.isInputField(f)) continue;
      if (modifiedOnly && !f.modified) continue;
      let value = '';
      for (let i = 0; i < f.length; i++) {
        const c = f.col + i;
        const r = f.row + Math.floor(c / this.cols);
        const cc = c % this.cols;
        value += this.getChar(r, cc);
      }
      if (this.concealsInput(f)) value = ' '.repeat(f.length);
      out.push({
        row: f.row,
        col: f.col,
        length: f.length,
        value,
        modified: !!f.modified,
      });
    }
    return out;
  }

  /** Convert screen buffer to the ScreenData format expected by the frontend */
  toScreenData(): ScreenData {
    // Build content as newline-separated rows, sanitising control characters
    // and replacing 5250 indicator characters that the host sends without
    // an SA charset switch (common on pub400 and other non-GUI hosts).
    //
    // A non-display input field (a password) is blank here, as on a real
    // terminal: every frame is pushed to each client watching the session and
    // kept by whoever records it, and it used to carry the characters as typed.
    const concealed = this.concealedCells();
    const lines: string[] = [];
    for (let r = 0; r < this.rows; r++) {
      const start = r * this.cols;
      let row = '';
      for (let c = 0; c < this.cols; c++) {
        const ch = this.buffer[start + c];
        const code = ch.charCodeAt(0);
        // Replace control characters (< 0x20) and DEL (0x7F) with space
        if (concealed.has(start + c) || code < 0x20 || code === 0x7F || code >= 0x80 && code <= 0x9F) {
          row += ' ';
        } else {
          row += ch;
        }
      }
      lines.push(row);
    }

    // Clean up 5250 indicator artifacts in the rendered text. The cleanup
    // is intentionally scoped to non-newline whitespace (`[ ]+` instead of
    // `\s+`) so patterns cannot straddle row boundaries — any replacement
    // that spanned a newline would erase the row boundary and visually
    // shift downstream content (e.g. row 24 copyright getting pushed
    // right). The final row-block replacement is length-preserving for the
    // same reason — the match and the replacement are both 15 chars.
    let content = lines.join('\n');
    content = content.replace(/â([ ]+(Bottom|More))/g, '↓$1');
    content = content.replace(/â([ ]+(Top))/g, '↑$1');
    content = content.replace(/( )ê( )/g, '$1 $2');
    content = content.replace(/( )&( {2,})/g, '$1 $2');
    content = content.replace(/\( {2,}\+ +ê/g, (match) => ' '.repeat(match.length));

    // Map fields to frontend format
    const fields: Field[] = this.fields.map(f => {
      const color = f.rawAttrByte ? ScreenBuffer.attrColor(f.rawAttrByte) : 'green';
      // DBCS: any ideographic FCW marks the field as DBCS-accepting.
      const isDbcs = !!(f.ideographicOnly || f.ideographicData || f.ideographicOpen);
      // Decode the shift-type (FFW1 lower 3 bits, per lib5250 field.h)
      const shiftMap: Record<number, Field['shift_type']> = {
        0x00: 'alpha',
        0x01: 'alpha_only',
        0x02: 'numeric_shift',
        0x03: 'numeric_only',
        0x04: 'katakana',
        0x05: 'digits_only',
        0x06: 'io',
        0x07: 'signed_num',
      };
      const shift_type = this.isInputField(f) ? shiftMap[f.ffw1 & 0x07] : undefined;
      const monocase = (f.ffw2 & 0x20) !== 0;
      const isInput = this.isInputField(f);
      // FFW2 lower 3 bits: ADJUST mask. Per IBM 5250 Functions Reference:
      //   101 (0x05) = right-adjust + zero-fill (DDS Y / EDTCDE numeric)
      //   110 (0x06) = right-adjust + blank-fill (alpha right-aligned)
      //   111 (0x07) = mandatory fill (every position must be typed)
      // Other values = no auto-adjust. Clients use this to pre-pad input
      // when not entering via Field+/Tab, since ENTER alone may skip the
      // host's auto-adjust step.
      const adjustBits = f.ffw2 & 0x07;
      let auto_adjust: 'right_zero' | 'right_blank' | 'mandatory_fill' | undefined;
      if (isInput) {
        if (adjustBits === 0x05) auto_adjust = 'right_zero';
        else if (adjustBits === 0x06) auto_adjust = 'right_blank';
        else if (adjustBits === 0x07) auto_adjust = 'mandatory_fill';
      }
      const mandatory_entry = isInput && (f.ffw2 & 0x08) !== 0;
      // FFW2 bit 0x40 = FIELD EXIT REQUIRED (DDS CHECK(ER) family): the host
      // rejects leaving the field by plain data-fill — a Field Exit-class key
      // (or the field filling under AUTO-ENTER) must end it. Surfaced so a
      // client can plan a FieldExit keystroke instead of learning the
      // requirement from a rejected submit.
      const field_exit_required = isInput && (f.ffw2 & 0x40) !== 0;
      // FFW1 bit 0x10 = DUP key allowed in this field.
      const dup_enable = isInput && (f.ffw1 & 0x10) !== 0;
      // FFW2 bit 0x80 = AUTO-ENTER (DDS AUTO(RA/RAB)): the field implicitly sends
      // ENTER once it fills, so a client that walks fields with explicit TAB must
      // NOT add a TAB after it (the host already advanced). Protocol-generic.
      const auto_enter = isInput && (f.ffw2 & 0x80) !== 0;
      return {
        row: f.row,
        col: f.col,
        length: f.length,
        // Provenance of `length`. Emitted only when the host DECLARED it, so a
        // consumer can size input against a real width and fall back to
        // treating `length` as an upper bound otherwise.
        length_source: f.lengthSource === 'declared' ? 'declared' : undefined,
        is_input: isInput,
        is_protected: !isInput,
        is_highlighted: this.isHighlighted(f) || undefined,
        is_reverse: this.isReverse(f) || undefined,
        is_underscored: this.isUnderscored(f) || undefined,
        is_non_display: this.isNonDisplay(f) || undefined,
        color,
        highlight_entry_attr: f.highlightEntryAttr,
        resequence: f.resequence,
        progression_id: f.progressionId,
        pointer_aid: f.pointerAid,
        is_dbcs: isDbcs || undefined,
        is_dbcs_either: f.ideographicEither || undefined,
        self_check_mod10: f.selfCheckMod10,
        self_check_mod11: f.selfCheckMod11,
        shift_type,
        monocase: monocase || undefined,
        auto_adjust,
        mandatory_entry: mandatory_entry || undefined,
        auto_enter: auto_enter || undefined,
        field_exit_required: field_exit_required || undefined,
        dup_enable: dup_enable || undefined,
        // MDT bit — only meaningful for input fields; leave undefined on
        // protected fields to keep the wire payload minimal.
        modified: isInput && f.modified ? true : undefined,
      };
    });

    // Build sparse extended-attribute map (only cells with non-null entries)
    let ext_attrs: Record<number, CellExtAttr> | undefined;
    for (let i = 0; i < this.extAttrBuffer.length; i++) {
      const e = this.extAttrBuffer[i];
      if (!e) continue;
      if (!e.color && !e.highlight && !e.charSet) continue;
      if (!ext_attrs) ext_attrs = {};
      const cell: CellExtAttr = {};
      if (e.color) cell.color = e.color;
      if (e.highlight) cell.highlight = e.highlight;
      if (e.charSet) cell.char_set = e.charSet;
      ext_attrs[i] = cell;
    }

    // DBCS continuation cells: offsets of the second half of each kanji.
    const dbcsContList: number[] = [];
    for (let i = 0; i < this.dbcsCont.length; i++) {
      if (this.dbcsCont[i]) dbcsContList.push(i);
    }
    const dbcs_cont = dbcsContList.length > 0 ? dbcsContList : undefined;

    // Generate screen signature
    const hash = createHash('md5').update(content).digest('hex').substring(0, 12);

    // Structural screen identity: value/text-independent id from the input-field
    // skeleton (see structural-signature.ts). Carried on the wire so consumers
    // stop re-deriving screen identity from the rendered grid.
    const structural_signature = computeStructuralSignature(fields);

    // Stable semantic screen identity (sid2 / sid1 scheme): sid2 anchors to
    // DDS field attribute bytes (FFW/FCW) which are protocol-level and stable
    // across field repositioning; falls back to sid1 text-based for display-only
    // screens. Always defined. Proxy = single source of truth.
    const window = this.windowList.length > 0 ? {
      row: this.windowList[0].row,
      col: this.windowList[0].col,
      height: this.windowList[0].height,
      width: this.windowList[0].width,
    } : undefined;
    const screen_id = computeScreenId(content, this.rows, this.cols, fields, window);

    // Consume pending alarm (one-shot)
    const alarm = this.pendingAlarm;
    this.pendingAlarm = false;

    const windows = this.windowList.length > 0
      ? this.windowList.map(w => ({
          row: w.row,
          col: w.col,
          height: w.height,
          width: w.width,
          ...(w.title ? { title: w.title } : {}),
          ...(w.footer ? { footer: w.footer } : {}),
        }))
      : undefined;

    const selection_fields = this.selectionFields.length > 0
      ? this.selectionFields.map(sf => ({
          row: sf.row,
          col: sf.col,
          num_rows: sf.numRows,
          num_cols: sf.numCols,
          choices: sf.choices,
        }))
      : undefined;

    const screen_stack_depth = this.screenStack.length || undefined;
    const is_popup = this.screenStack.length > 0 || undefined;

    // Command (function) keys the host marked CA (Command Attention) on this
    // screen — pressing them does NOT transmit typed input (the SOH key mask).
    // Surfaced so an integrator never commits typed data with a key the host
    // will silently drop it on.
    const noTransmitKeys = commandKeysWithoutData(this.headerData);

    return {
      content,
      cursor_row: this.cursorRow,
      cursor_col: this.cursorCol,
      rows: this.rows,
      cols: this.cols,
      fields,
      screen_signature: hash,
      screen_id,
      structural_signature,
      timestamp: new Date().toISOString(),
      keyboard_locked: this.keyboardLocked || undefined,
      insert_mode: this.insertMode || undefined,
      message_waiting: this.messageWaiting || undefined,
      alarm: alarm || undefined,
      windows,
      selection_fields,
      screen_stack_depth,
      is_popup,
      ext_attrs,
      dbcs_cont,
      code_page: this.codePage,
      command_keys_no_transmit: noTransmitKeys.length ? noTransmitKeys : undefined,
      host_error_line: this.hostErrorLine
        ? { ...this.hostErrorLine, active: this.errorStateActive }
        : undefined,
    };
  }
}
