import { createHash } from 'node:crypto';
import { AID, COLOR, FA, HIGHLIGHT, SCREEN } from './constants.js';
import type { EbcdicCodePage } from '../encoding/ebcdic.js';
import { computeStructuralSignature } from '../structural-signature.js';
import type { Field, FieldColor, FieldValue } from 'green-screen-types';

export interface FieldDef3270 {
  /** Buffer address where the field attribute byte is */
  attrAddr: number;
  /** Buffer address where the field data starts (attrAddr + 1) */
  startAddr: number;
  /** Field attribute byte */
  attribute: number;
  /** Extended attributes (highlight, color, etc.) */
  extHighlight: number;
  extColor: number;
  /** Length of the field data (not including attribute byte) */
  length: number;
  /** Whether the MDT (Modified Data Tag) is set */
  modified: boolean;
}

/** 3270 COLOR attribute byte (0xF1–0xF7) → wire FieldColor. */
const COLOR_BYTE_TO_NAME: Record<number, FieldColor> = {
  [COLOR.BLUE]: 'blue',
  [COLOR.RED]: 'red',
  [COLOR.PINK]: 'pink',
  [COLOR.GREEN]: 'green',
  [COLOR.TURQUOISE]: 'turquoise',
  [COLOR.YELLOW]: 'yellow',
  [COLOR.WHITE]: 'white',
};

export class ScreenBuffer3270 {
  rows: number;
  cols: number;
  /** Character buffer (EBCDIC decoded to UTF-8) */
  buffer: string[];
  /**
   * Raw EBCDIC byte per position. 0x00 = NUL — distinct from 0x40 (space):
   * Read Modified omits NULs, Read Buffer must reproduce them, and
   * Erase/Write fills the buffer with NULs (displayed as blanks).
   */
  rawBuffer: Uint8Array;
  /** Field attribute at each position (0 = no field attribute here) */
  attrBuffer: number[];
  /** Extended highlight per cell */
  highlightBuffer: number[];
  /** Extended color per cell */
  colorBuffer: number[];
  /** Field definitions */
  fields: FieldDef3270[] = [];
  cursorAddr: number = 0;

  /** Current buffer address for write operations */
  currentAddr: number = 0;

  /**
   * Input-inhibit state — locked while an AID round-trip is outstanding
   * (set when the client transmits an AID, cleared by the host's WCC
   * keyboard-restore bit or an Erase All Unprotected command).
   */
  keyboardLocked: boolean = false;
  /** Pending audible alarm from WCC — one-shot, consumed by toScreenData(). */
  pendingAlarm: boolean = false;
  /** AID of the last attention the client sent (for host-initiated reads). */
  lastAid: number = AID.NO_AID;

  /** EBCDIC code page negotiated for this session (cp37 / cp1047 / ...). */
  codePage: EbcdicCodePage = 'cp37';

  /** Insert (vs overwrite) typing mode — client-side toggle, surfaced on the wire. */
  insertMode: boolean = false;

  /** Default (Erase/Write) dimensions — always Model 2's 24x80. */
  defaultRows: number = SCREEN.MODEL_2_ROWS;
  defaultCols: number = SCREEN.MODEL_2_COLS;
  /** Alternate (Erase/Write Alternate) dimensions from the terminal model. */
  altRows: number = SCREEN.MODEL_2_ROWS;
  altCols: number = SCREEN.MODEL_2_COLS;

  constructor(rows = SCREEN.MODEL_2_ROWS, cols = SCREEN.MODEL_2_COLS) {
    this.rows = rows;
    this.cols = cols;
    const size = rows * cols;
    this.buffer = new Array(size).fill(' ');
    this.rawBuffer = new Uint8Array(size); // NULs
    this.attrBuffer = new Array(size).fill(0);
    this.highlightBuffer = new Array(size).fill(0);
    this.colorBuffer = new Array(size).fill(0);
  }

  /** Configure default + alternate screen sizes (from the terminal model). */
  configureSizes(altRows: number, altCols: number): void {
    this.defaultRows = SCREEN.MODEL_2_ROWS;
    this.defaultCols = SCREEN.MODEL_2_COLS;
    this.altRows = altRows;
    this.altCols = altCols;
  }

  /**
   * Switch between default (Erase/Write) and alternate (EWA) screen sizes.
   * Reallocates the buffers when dimensions change; callers always clear()
   * right after (both erase commands imply it).
   */
  useAlternate(alt: boolean): void {
    const rows = alt ? this.altRows : this.defaultRows;
    const cols = alt ? this.altCols : this.defaultCols;
    if (rows === this.rows && cols === this.cols) return;
    this.rows = rows;
    this.cols = cols;
    const size = rows * cols;
    this.buffer = new Array(size).fill(' ');
    this.rawBuffer = new Uint8Array(size);
    this.attrBuffer = new Array(size).fill(0);
    this.highlightBuffer = new Array(size).fill(0);
    this.colorBuffer = new Array(size).fill(0);
    this.fields = [];
    this.cursorAddr = 0;
    this.currentAddr = 0;
  }

  get size(): number {
    return this.rows * this.cols;
  }

  get cursorRow(): number {
    return Math.floor(this.cursorAddr / this.cols);
  }

  get cursorCol(): number {
    return this.cursorAddr % this.cols;
  }

  addrToRowCol(addr: number): { row: number; col: number } {
    return {
      row: Math.floor(addr / this.cols),
      col: addr % this.cols,
    };
  }

  rowColToAddr(row: number, col: number): number {
    return row * this.cols + col;
  }

  /** Clear entire screen (Erase/Write): buffer becomes all NULs. */
  clear(): void {
    this.buffer.fill(' ');
    this.rawBuffer.fill(0x00);
    this.attrBuffer.fill(0);
    this.highlightBuffer.fill(0);
    this.colorBuffer.fill(0);
    this.fields = [];
    this.cursorAddr = 0;
    this.currentAddr = 0;
  }

  /**
   * Full state reset for (re)connect — beyond clear(), also drops the
   * input-inhibit/AID state that belongs to the previous session.
   */
  reset(): void {
    this.clear();
    this.keyboardLocked = false;
    this.pendingAlarm = false;
    this.insertMode = false;
    this.lastAid = AID.NO_AID;
  }

  /** Clear all unprotected fields to NULs (Erase All Unprotected). */
  clearUnprotected(): void {
    for (const field of this.fields) {
      if (!this.isProtected(field)) {
        for (let i = 0; i < field.length; i++) {
          const addr = (field.startAddr + i) % this.size;
          this.buffer[addr] = ' ';
          this.rawBuffer[addr] = 0x00;
        }
        field.modified = false;
        this.attrBuffer[field.attrAddr] &= ~FA.MDT;
      }
    }
  }

  /**
   * Set character at buffer address. `rawByte` is the EBCDIC byte the
   * position holds for host reads (0x00 keeps/creates a NUL position).
   */
  setCharAt(addr: number, char: string, rawByte: number): void {
    const a = addr % this.size;
    this.buffer[a] = char;
    this.rawBuffer[a] = rawByte;
  }

  /** Get character at buffer address */
  getCharAt(addr: number): string {
    return this.buffer[addr % this.size];
  }

  /** Place a field attribute at an address */
  setFieldAttribute(addr: number, attr: number): void {
    const a = addr % this.size;
    this.attrBuffer[a] = attr;
    this.buffer[a] = ' '; // attribute byte displays as space
    this.rawBuffer[a] = 0x00;
  }

  /** Check if field is protected */
  isProtected(field: FieldDef3270): boolean {
    return (field.attribute & FA.PROTECTED) !== 0;
  }

  /** Check if field is numeric */
  isNumeric(field: FieldDef3270): boolean {
    return (field.attribute & FA.NUMERIC) !== 0;
  }

  /** Check if field is hidden (non-display) */
  isHidden(field: FieldDef3270): boolean {
    return (field.attribute & FA.DISPLAY_MASK) === FA.DISPLAY_HIDDEN;
  }

  /** Check if field is intensified */
  isIntensified(field: FieldDef3270): boolean {
    return (field.attribute & FA.DISPLAY_MASK) === FA.DISPLAY_INTENSIFIED;
  }

  /** Get the field containing the given address */
  getFieldAt(addr: number): FieldDef3270 | null {
    for (const field of this.fields) {
      const start = field.startAddr;
      const end = (start + field.length) % this.size;
      const inField = start <= end
        ? addr >= start && addr < end
        : addr >= start || addr < end; // field wraps around the screen
      if (inField) return field;
    }
    return null;
  }

  /** Get the field at cursor position */
  getFieldAtCursor(): FieldDef3270 | null {
    return this.getFieldAt(this.cursorAddr);
  }

  /** 0-based offset of `addr` inside `field`, or -1 when outside it. */
  offsetInField(field: FieldDef3270, addr: number): number {
    const rel = (addr - field.startAddr + this.size) % this.size;
    return rel < field.length ? rel : -1;
  }

  /** Set the MDT bit on a field (operator edit). */
  markModified(field: FieldDef3270): void {
    field.modified = true;
    this.attrBuffer[field.attrAddr] |= FA.MDT;
  }

  /**
   * Delete the character at `addr` inside `field`: shift the rest of the
   * field left one cell, NUL-fill the last cell (3270 delete semantics).
   */
  deleteCharAt(field: FieldDef3270, addr: number): void {
    const idx = this.offsetInField(field, addr);
    if (idx < 0) return;
    for (let i = idx; i < field.length - 1; i++) {
      const dst = (field.startAddr + i) % this.size;
      const src = (field.startAddr + i + 1) % this.size;
      this.buffer[dst] = this.buffer[src];
      this.rawBuffer[dst] = this.rawBuffer[src];
    }
    const last = (field.startAddr + field.length - 1) % this.size;
    this.buffer[last] = ' ';
    this.rawBuffer[last] = 0x00;
    this.markModified(field);
  }

  /** Erase from `addr` to the end of `field` (Erase EOF): NUL fill + MDT. */
  eraseToFieldEnd(field: FieldDef3270, addr: number): void {
    const idx = this.offsetInField(field, addr);
    if (idx < 0) return;
    for (let i = idx; i < field.length; i++) {
      const a = (field.startAddr + i) % this.size;
      this.buffer[a] = ' ';
      this.rawBuffer[a] = 0x00;
    }
    this.markModified(field);
  }

  /** Unprotected fields in buffer-address order (the Tab ring). */
  inputFieldsInOrder(): FieldDef3270[] {
    return this.fields
      .filter((f) => !this.isProtected(f))
      .sort((a, b) => a.startAddr - b.startAddr);
  }

  /** Whether what is typed into a field is kept off the glass: a hidden
   *  (non-display) INPUT field. The buffer keeps its characters for the host;
   *  no picture of the screen that leaves the proxy carries them. */
  concealsInput(field: FieldDef3270): boolean {
    return !this.isProtected(field) && this.isHidden(field);
  }

  /** MDT read primitive — current text of input fields (see 5250 parity). A
   *  hidden input field answers blanks. */
  readFieldValues(modifiedOnly: boolean = true): FieldValue[] {
    const out: FieldValue[] = [];
    for (const f of this.fields) {
      if (this.isProtected(f)) continue;
      if (modifiedOnly && !f.modified) continue;
      const { row, col } = this.addrToRowCol(f.startAddr);
      out.push({
        row,
        col,
        length: f.length,
        value: this.concealsInput(f) ? ' '.repeat(f.length) : this.getFieldValue(f),
        modified: f.modified,
      });
    }
    return out;
  }

  /** Get field value as string */
  getFieldValue(field: FieldDef3270): string {
    let value = '';
    for (let i = 0; i < field.length; i++) {
      value += this.buffer[(field.startAddr + i) % this.size];
    }
    return value;
  }

  /**
   * Rebuild field list from attribute bytes in the buffer.
   * Called after processing a write command.
   */
  rebuildFields(): void {
    this.fields = [];
    const attrPositions: number[] = [];

    // Find all field attribute positions
    for (let i = 0; i < this.size; i++) {
      if (this.attrBuffer[i] !== 0) {
        attrPositions.push(i);
      }
    }

    if (attrPositions.length === 0) return;

    // Build fields: each field goes from (attrPos + 1) to the next attrPos
    for (let i = 0; i < attrPositions.length; i++) {
      const attrAddr = attrPositions[i];
      const startAddr = (attrAddr + 1) % this.size;
      const nextAttrAddr = attrPositions[(i + 1) % attrPositions.length];

      let length: number;
      if (i + 1 < attrPositions.length) {
        length = nextAttrAddr - startAddr;
        if (length < 0) length += this.size;
      } else if (attrPositions.length > 1) {
        // Last field wraps to first attribute
        length = attrPositions[0] - startAddr;
        if (length < 0) length += this.size;
      } else {
        // Single field covers entire screen minus 1
        length = this.size - 1;
      }

      this.fields.push({
        attrAddr,
        startAddr,
        attribute: this.attrBuffer[attrAddr],
        extHighlight: this.highlightBuffer[attrAddr],
        extColor: this.colorBuffer[attrAddr],
        length,
        modified: (this.attrBuffer[attrAddr] & FA.MDT) !== 0,
      });
    }
  }

  /** Convert to protocol-agnostic ScreenData for the frontend */
  toScreenData() {
    // A hidden input field (a password) is blank in the picture, as on a real
    // terminal — the buffer keeps what was typed, for the host alone.
    const cells = this.buffer.slice(0, this.size);
    for (const f of this.fields) {
      if (!this.concealsInput(f)) continue;
      for (let i = 0; i < f.length; i++) cells[(f.startAddr + i) % this.size] = ' ';
    }
    const lines: string[] = [];
    for (let r = 0; r < this.rows; r++) {
      const start = r * this.cols;
      lines.push(cells.slice(start, start + this.cols).join(''));
    }
    const content = lines.join('\n');

    const fields: Field[] = this.fields.map(f => {
      const { row, col } = this.addrToRowCol(f.startAddr);
      const isInput = !this.isProtected(f);
      return {
        row,
        col,
        length: f.length,
        is_input: isInput,
        is_protected: this.isProtected(f),
        is_highlighted: this.isIntensified(f) || undefined,
        is_reverse: f.extHighlight === HIGHLIGHT.REVERSE || undefined,
        is_underscored: f.extHighlight === HIGHLIGHT.UNDERSCORE || undefined,
        is_non_display: this.isHidden(f) || undefined,
        is_numeric: this.isNumeric(f) || undefined,
        color: COLOR_BYTE_TO_NAME[f.extColor],
        modified: isInput ? f.modified : undefined,
      };
    });

    const hash = createHash('md5').update(content).digest('hex').substring(0, 12);
    // Consume pending alarm (one-shot, same convention as 5250)
    const alarm = this.pendingAlarm;
    this.pendingAlarm = false;

    return {
      content,
      cursor_row: this.cursorRow,
      cursor_col: this.cursorCol,
      rows: this.rows,
      cols: this.cols,
      fields,
      screen_signature: hash,
      structural_signature: computeStructuralSignature(fields),
      keyboard_locked: this.keyboardLocked,
      insert_mode: this.insertMode || undefined,
      alarm: alarm || undefined,
      timestamp: new Date().toISOString(),
    };
  }
}
