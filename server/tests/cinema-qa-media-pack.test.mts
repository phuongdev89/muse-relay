import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { packQaMediaImages } from "../src/cinemaManager.js";

async function makeSolidDataUrl(width: number, height: number, r: number, g: number, b: number): Promise<string> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: { r, g, b } },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

function decodeDataUrl(dataUrl: string): Buffer {
  const match = /^data:image\/jpeg;base64,(.+)$/.exec(dataUrl);
  assert.ok(match?.[1], "Expected JPEG data URL");
  return Buffer.from(match[1], "base64");
}

async function assertGridCellColors(
  sheetDataUrl: string,
  cellW: number,
  cellH: number,
  expectedColors: Array<[number, number, number]>,
): Promise<void> {
  const { data, info } = await sharp(decodeDataUrl(sheetDataUrl))
    .raw()
    .toBuffer({ resolveWithObject: true });

  const cols = 4;
  for (let idx = 0; idx < expectedColors.length; idx++) {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const px = col * cellW + Math.floor(cellW / 2);
    const py = row * cellH + Math.floor(cellH / 2);
    const offset = (py * info.width + px) * info.channels;
    const [er, eg, eb] = expectedColors[idx];
    const ar = data[offset];
    const ag = data[offset + 1];
    const ab = data[offset + 2];
    assert.ok(
      Math.abs(ar - er) <= 8 && Math.abs(ag - eg) <= 8 && Math.abs(ab - eb) <= 8,
      `Cell ${idx} (col=${col}, row=${row}) expected RGB(${er},${eg},${eb}), got RGB(${ar},${ag},${ab})`,
    );
  }
}

test("packQaMediaImages packs 16 video frames + 2 refs into <= 8 images and preserves all 16 frames in order", async () => {
  const expectedColors: Array<[number, number, number]> = Array.from({ length: 16 }, (_, i) => [
    (i * 16) % 256,
    (255 - i * 15) % 256,
    (i * 10 + 40) % 256,
  ]);
  const frames = await Promise.all(expectedColors.map(([r, g, b]) => makeSolidDataUrl(64, 36, r, g, b)));
  const refs = [
    await makeSolidDataUrl(64, 64, 255, 0, 0),
    await makeSolidDataUrl(64, 64, 0, 255, 0),
  ];

  const packed = await packQaMediaImages(frames, refs);

  assert.ok(packed.length <= 8, `Expected <= 8 images for upstream limit, got ${packed.length}`);
  assert.equal(packed.length, 3, "Expected 1 contact sheet + 2 reference images");
  assert.equal(packed[1], refs[0]);
  assert.equal(packed[2], refs[1]);

  const meta = await sharp(decodeDataUrl(packed[0])).metadata();
  assert.equal(meta.width, 64 * 4);
  assert.equal(meta.height, 36 * 4);
  await assertGridCellColors(packed[0], 64, 36, expectedColors);
});

test("packQaMediaImages packs referenceImages when production <= 1 and referenceImages >= 8", async () => {
  const prod = [await makeSolidDataUrl(64, 64, 12, 34, 56)];
  const refColors: Array<[number, number, number]> = Array.from({ length: 8 }, (_, i) => [
    (i * 30 + 10) % 256,
    (240 - i * 25) % 256,
    (i * 20 + 50) % 256,
  ]);
  const refs = await Promise.all(refColors.map(([r, g, b]) => makeSolidDataUrl(48, 48, r, g, b)));

  const packed = await packQaMediaImages(prod, refs);

  assert.ok(packed.length <= 8, `Expected <= 8 images, got ${packed.length}`);
  assert.equal(packed.length, 2, "Expected 1 production image + 1 reference contact sheet");
  assert.equal(packed[0], prod[0]);
  await assertGridCellColors(packed[1], 48, 48, refColors);
});

test("packQaMediaImages packs both 16-frame production video and 16-frame reference video into 2 contact sheets", async () => {
  const prod = await Promise.all(Array.from({ length: 16 }, (_, i) => makeSolidDataUrl(32, 32, i * 10, 50, 100)));
  const refs = await Promise.all(Array.from({ length: 16 }, (_, i) => makeSolidDataUrl(32, 32, 100, i * 10, 50)));

  const packed = await packQaMediaImages(prod, refs);
  assert.equal(packed.length, 2);
});

test("packQaMediaImages throws explicit error if limit cannot be satisfied without dropping evidence", async () => {
  const prod = [await makeSolidDataUrl(32, 32, 10, 20, 30)];
  const refs = [await makeSolidDataUrl(32, 32, 40, 50, 60)];

  await assert.rejects(
    () => packQaMediaImages(prod, refs, 1),
    /qa_media_exceeds_upstream_limit:2>1/,
  );
});

test("packQaMediaImages normalizes mixed landscape/portrait/square images with fit:contain without cell overlap", async () => {
  const prod = [await makeSolidDataUrl(64, 64, 12, 34, 56)];
  const specs: Array<{ w: number; h: number; rgb: [number, number, number] }> = [
    { w: 120, h: 60, rgb: [220, 40, 40] },
    { w: 60, h: 140, rgb: [40, 220, 40] },
    { w: 80, h: 80, rgb: [40, 40, 220] },
    { w: 100, h: 50, rgb: [220, 220, 40] },
    { w: 50, h: 100, rgb: [220, 40, 220] },
    { w: 90, h: 90, rgb: [40, 220, 220] },
    { w: 110, h: 70, rgb: [200, 120, 40] },
    { w: 70, h: 110, rgb: [120, 40, 200] },
  ];
  const refs = await Promise.all(specs.map((s) => makeSolidDataUrl(s.w, s.h, ...s.rgb)));

  const packed = await packQaMediaImages(prod, refs);
  assert.equal(packed.length, 2);

  const cellW = 120;
  const cellH = 140;
  const meta = await sharp(decodeDataUrl(packed[1])).metadata();
  assert.equal(meta.width, cellW * 4);
  assert.equal(meta.height, cellH * 2);

  await assertGridCellColors(packed[1], cellW, cellH, specs.map((s) => s.rgb));

  // Verify letterbox/pillarbox padding at cell edges is black (no overflow from neighbors)
  const { data, info } = await sharp(decodeDataUrl(packed[1])).raw().toBuffer({ resolveWithObject: true });
  // Cell 0 is 120x60 in a 120x140 cell -> top-left corner (x=5, y=5) must be black padding
  const off0 = (5 * info.width + 5) * info.channels;
  assert.ok(data[off0] <= 8 && data[off0 + 1] <= 8 && data[off0 + 2] <= 8, "Landscape cell top padding should be black");
  // Cell 1 is 60x140 in a 120x140 cell -> left edge (x=120+5, y=70) must be black padding
  const off1 = (70 * info.width + (cellW + 5)) * info.channels;
  assert.ok(data[off1] <= 8 && data[off1 + 1] <= 8 && data[off1 + 2] <= 8, "Portrait cell left padding should be black");
});

test("packQaMediaImages passes through <= 8 total images unchanged", async () => {
  const prod = [await makeSolidDataUrl(64, 64, 10, 20, 30)];
  const refs = [
    await makeSolidDataUrl(64, 64, 40, 50, 60),
    await makeSolidDataUrl(64, 64, 70, 80, 90),
  ];

  const packed = await packQaMediaImages(prod, refs);
  assert.deepEqual(packed, [...prod, ...refs]);
});
