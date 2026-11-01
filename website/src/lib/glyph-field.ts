/* The glyph field: a picture printed in the page's own glyphs.
 *
 * The Terminal theme prints its pictures as a grid of characters taken from
 * the product's own text: dim cells small, bright cells full, each lit cell
 * one character of the product's text, its colour from the glyph ramp. This
 * module builds that grid at build time so the static <pre> carries the final
 * art (visible with scripting off); the canvas repaints the same grid and
 * animates it (resolve from noise, flare under the cursor).
 *
 * Levels are 0 (blank) to 8; a lit cell takes --glyph-(level - 1).
 */

export const FIELD_COLS = 100;
export const FIELD_ROWS = 40;

/** The product's own text: every lit cell is one of these characters, in order. */
const SOURCE =
  'aibridge login qwen npm i -g aibridge serve 127.0.0.1:8787 zai glm deepseek longcat mimo kimi openai post /v1/chat/completions GET /v1/models stream true pong';

/** The wordmark, set in a 5x7 bitmap: rows top to bottom, 1 is ink. */
const FONT: Record<string, string[]> = {
  a: ['00000', '01110', '00001', '01111', '10001', '10001', '01111'],
  i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
  b: ['10000', '10000', '11110', '10001', '10001', '10001', '11110'],
  r: ['00000', '10110', '11001', '10000', '10000', '10000', '10000'],
  d: ['00001', '00001', '01111', '10001', '10001', '10001', '01111'],
  g: ['00000', '01111', '10001', '10001', '01111', '00001', '01110'],
  e: ['00000', '01110', '10001', '11111', '10000', '01110', '00000'],
};

/** The wordmark rendered onto the field: 2 columns per bitmap pixel, 7 rows stretched to 24. */
const BANNER_COLS = 10;
const BANNER_ROWS = 24;
const BANNER_GAP = 2;
const BANNER_TOP = 8;

function bannerCells(): boolean[][] {
  const cells: boolean[][] = [];
  for (let row = 0; row < BANNER_ROWS; row++) cells.push(new Array(FIELD_COLS).fill(false));
  let x = 2;
  for (const ch of 'aibridge') {
    const rows = FONT[ch];
    if (!rows) throw new Error(`no bitmap for ${ch}`);
    for (let r = 0; r < rows.length; r++) {
      const bits = rows[r];
      const y0 = Math.round((r * BANNER_ROWS) / rows.length);
      const y1 = Math.round(((r + 1) * BANNER_ROWS) / rows.length);
      for (let c = 0; c < bits.length; c++) {
        if (bits[c] !== '1') continue;
        const x0 = x + c * 2;
        for (let y = y0; y < Math.max(y1, y0 + 1); y++) {
          for (let xx = x0; xx < x0 + 2; xx++) cells[y][xx] = true;
        }
      }
    }
    x += BANNER_COLS + BANNER_GAP;
  }
  return cells;
}

/** A deterministic hash so the dither is identical on the server and the client. */
function hash(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

export interface FieldCell {
  level: number;
  glyph: string;
}

export interface GlyphField {
  cols: number;
  rows: number;
  cells: FieldCell[];
  /** the same art, one line per row, for the static <pre> */
  lines: string[];
}

export function buildGlyphField(cols = FIELD_COLS, rows = FIELD_ROWS): GlyphField {
  const banner = bannerCells();
  const bannerLeft = 2;
  const bannerRight = bannerLeft + 8 * (BANNER_COLS + BANNER_GAP) - BANNER_GAP;
  const bannerCentreX = (bannerLeft + bannerRight) / 2;
  const bannerCentreY = BANNER_TOP + BANNER_ROWS / 2;
  const cells: FieldCell[] = [];
  const lines: string[] = [];
  let source = 0;

  for (let y = 0; y < rows; y++) {
    let line = '';
    for (let x = 0; x < cols; x++) {
      const isBanner = banner[y]?.[x] === true;
      // the dither thickens toward the wordmark and along the wire
      const d = Math.hypot(x - bannerCentreX, y - bannerCentreY) / (cols / 2);
      const onWire = y === Math.round(bannerCentreY + BANNER_ROWS / 2 + 1);
      let level = 0;
      if (isBanner) {
        level = hash(x, y) > 0.7 ? 8 : 7;
      } else if (onWire) {
        level = hash(x, y * 3) > 0.5 ? 4 : 2;
      } else {
        // a sparse ground: more blank than ink, so the wordmark carries the field
        const n = hash(x, y) * (0.5 + Math.max(0, 0.5 - d) * 0.5);
        level = n > 0.62 ? 0 : n > 0.42 ? 2 : 1;
      }
      const glyph = level > 0 ? SOURCE[source++ % SOURCE.length] : ' ';
      cells.push({ level, glyph });
      line += level > 0 ? glyph : ' ';
    }
    lines.push(line);
  }
  return { cols, rows, cells, lines };
}
