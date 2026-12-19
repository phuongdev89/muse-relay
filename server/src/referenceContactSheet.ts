import fs from "node:fs";
import sharp, { type OverlayOptions } from "sharp";
import {
  getGatewayFileForOwner,
  saveGatewayFile,
  resolveSafeDiskPath,
} from "./files.js";

export const MUSE_DIRECT_IMAGE_REF_LIMIT = 4;
const MAX_SHEETS = 8;
const DEFAULT_CELL_SIZE = 440;
const LABEL_BAR_HEIGHT = 34;

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function truncateLabel(raw: string, maxLen = 30): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function buildCellLabelSvg(indexOneBased: number, label: string, width: number): Buffer {
  const text = escapeXml(truncateLabel(`#${indexOneBased} ${label}`, 34));
  const svg = `<svg width="${width}" height="${LABEL_BAR_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
    <rect x="0" y="0" width="${width}" height="${LABEL_BAR_HEIGHT}" fill="#0f1116" fill-opacity="0.88"/>
    <text x="10" y="22" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#f8fafc">${text}</text>
  </svg>`;
  return Buffer.from(svg, "utf8");
}

export interface ContactSheetPreparedResult {
  refs: string[];
  prompt: string;
  contactSheetsCreated: number;
  mappingLines: string[];
}

/**
 * Prepares Muse/provider image references:
 * - <= limit references (default 4): passes through unchanged.
 * - > limit references: composites all source images in exact order into labeled
 *   contact sheet JPEG(s) via `sharp`, persists them in `relay_files` for the
 *   owner, and appends a deterministic `#index -> source` mapping to `prompt`.
 * Never silently drops missing/corrupt sources; throws a descriptive error so
 * callers can surface it and preserve original sources for retry.
 */
export async function prepareMuseImageReferences(opts: {
  ownerId: string;
  refs: readonly string[];
  prompt: string;
  threadId?: string;
  limit?: number;
}): Promise<ContactSheetPreparedResult> {
  const effectiveLimit =
    typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit >= 1
      ? opts.limit
      : MUSE_DIRECT_IMAGE_REF_LIMIT;
  const cleanRefs = opts.refs
    .map((r) => (typeof r === "string" ? r.trim() : ""))
    .filter(Boolean);

  if (cleanRefs.length <= effectiveLimit) {
    return {
      refs: cleanRefs,
      prompt: opts.prompt,
      contactSheetsCreated: 0,
      mappingLines: [],
    };
  }

  // Validate and load all source buffers up front (fail-closed, no silent drop).
  const sources: Array<{
    index: number;
    gwPath: string;
    filename: string;
    buffer: Buffer;
  }> = [];

  for (let i = 0; i < cleanRefs.length; i++) {
    const gwPath = cleanRefs[i]!;
    const rec = getGatewayFileForOwner(gwPath, opts.ownerId);
    if (!rec) {
      throw new Error(`contact_sheet_source_missing:${gwPath}`);
    }
    const absPath = resolveSafeDiskPath(rec.disk_path);
    if (!absPath || !fs.existsSync(absPath)) {
      throw new Error(`contact_sheet_source_unreadable:${gwPath}`);
    }
    const buffer = fs.readFileSync(absPath);
    if (buffer.length === 0) {
      throw new Error(`contact_sheet_source_empty:${gwPath}`);
    }
    sources.push({
      index: i + 1,
      gwPath,
      filename: rec.filename || `ref_${i + 1}`,
      buffer,
    });
  }

  // Group into <= maxSheets sheets (default 9 per 3x3 sheet, expanding if > 9 * maxSheets).
  const maxSheets = Math.max(1, Math.min(MAX_SHEETS, effectiveLimit));
  const perSheet = Math.max(9, Math.ceil(sources.length / maxSheets));
  const chunks: Array<typeof sources> = [];
  for (let i = 0; i < sources.length; i += perSheet) {
    chunks.push(sources.slice(i, i + perSheet));
  }

  const sheetGwPaths: string[] = [];
  const mappingLines: string[] = [];

  for (let sheetIdx = 0; sheetIdx < chunks.length; sheetIdx++) {
    const chunk = chunks[sheetIdx]!;
    const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(chunk.length))));
    const rows = Math.ceil(chunk.length / cols);
    const cellW = DEFAULT_CELL_SIZE;
    const cellH = DEFAULT_CELL_SIZE + LABEL_BAR_HEIGHT;
    const gap = 12;
    const canvasW = cols * cellW + (cols + 1) * gap;
    const canvasH = rows * cellH + (rows + 1) * gap;

    const composites: OverlayOptions[] = [];
    for (let j = 0; j < chunk.length; j++) {
      const item = chunk[j]!;
      const col = j % cols;
      const row = Math.floor(j / cols);
      const left = gap + col * (cellW + gap);
      const top = gap + row * (cellH + gap);

      let resizedCell: Buffer;
      try {
        resizedCell = await sharp(item.buffer)
          .rotate()
          .resize(cellW, DEFAULT_CELL_SIZE, {
            fit: "contain",
            background: { r: 20, g: 22, b: 26, alpha: 1 },
          })
          .jpeg({ quality: 88 })
          .toBuffer();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`contact_sheet_decode_failed:${item.gwPath}:${msg}`);
      }

      composites.push({
        input: buildCellLabelSvg(item.index, item.filename, cellW),
        left,
        top,
      });
      composites.push({
        input: resizedCell,
        left,
        top: top + LABEL_BAR_HEIGHT,
      });
    }

    let sheetBuffer: Buffer;
    try {
      sheetBuffer = await sharp({
        create: {
          width: canvasW,
          height: canvasH,
          channels: 3,
          background: { r: 15, g: 17, b: 22 },
        },
      })
        .composite(composites)
        .jpeg({ quality: 88 })
        .toBuffer();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`contact_sheet_build_failed:${msg}`);
    }

    const persisted = saveGatewayFile({
      ownerId: opts.ownerId,
      uploaderKind: "owner",
      filename: `contact-sheet-${sheetIdx + 1}.jpg`,
      mimeType: "image/jpeg",
      buffer: sheetBuffer,
      threadId: opts.threadId,
    });
    sheetGwPaths.push(persisted.gwPath);

    const itemDescs = chunk.map((it) => `#${it.index}=${it.filename} (${it.gwPath})`);
    mappingLines.push(`Sheet ${sheetIdx + 1} (${persisted.gwPath}): ${itemDescs.join("; ")}`);
  }

  const mappingBlock = `[REFERENCE CONTACT SHEET MAPPING (${sources.length} images -> ${sheetGwPaths.length} sheet(s))]\n${mappingLines.join("\n")}`;
  const nextPrompt = opts.prompt.trim()
    ? `${opts.prompt.trim()}\n\n${mappingBlock}`
    : mappingBlock;

  return {
    refs: sheetGwPaths,
    prompt: nextPrompt,
    contactSheetsCreated: sheetGwPaths.length,
    mappingLines,
  };
}
