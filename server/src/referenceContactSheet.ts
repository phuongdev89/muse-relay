import fs from "node:fs";
import sharp, { type OverlayOptions } from "sharp";
import {
  getGatewayFileForOwner,
  saveGatewayFile,
  resolveSafeDiskPath,
} from "./files.js";

export const MUSE_DIRECT_IMAGE_REF_LIMIT = 8;
const MAX_SHEETS = 8;
const DEFAULT_CELL_SIZE = 440;
const LABEL_BAR_HEIGHT = 34;

export interface ReferenceSourceItem {
  path: string;
  label?: string;
}

export interface ReferenceSourceGroup {
  groupId: string;
  kind: "character" | "asset" | "node";
  label: string;
  refs: ReadonlyArray<ReferenceSourceItem | string>;
}

interface NormalizedSourceItem {
  index: number;
  gwPath: string;
  label: string;
  filename: string;
  buffer: Buffer;
}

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

function loadValidatedSource(
  ownerId: string,
  gwPath: string,
  indexOneBased: number,
  explicitLabel?: string,
): NormalizedSourceItem {
  const rec = getGatewayFileForOwner(gwPath, ownerId);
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
  const filename = rec.filename || `ref_${indexOneBased}`;
  return {
    index: indexOneBased,
    gwPath,
    label: explicitLabel?.trim() || filename,
    filename,
    buffer,
  };
}

async function buildContactSheetFile(opts: {
  ownerId: string;
  threadId?: string;
  sheetName: string;
  items: ReadonlyArray<NormalizedSourceItem>;
}): Promise<string> {
  const { items } = opts;
  const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(items.length))));
  const rows = Math.ceil(items.length / cols);
  const cellW = DEFAULT_CELL_SIZE;
  const cellH = DEFAULT_CELL_SIZE + LABEL_BAR_HEIGHT;
  const gap = 12;
  const canvasW = cols * cellW + (cols + 1) * gap;
  const canvasH = rows * cellH + (rows + 1) * gap;

  const composites: OverlayOptions[] = [];
  for (let j = 0; j < items.length; j++) {
    const item = items[j]!;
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
      input: buildCellLabelSvg(item.index, item.label, cellW),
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
    filename: opts.sheetName,
    mimeType: "image/jpeg",
    buffer: sheetBuffer,
    threadId: opts.threadId,
  });
  return persisted.gwPath;
}

export interface ContactSheetPreparedResult {
  refs: string[];
  prompt: string;
  contactSheetsCreated: number;
  mappingLines: string[];
}

/**
 * Prepares Muse/provider image references:
 * - <= limit references (default 8 for Muse): passes through unchanged.
 * - > limit references:
 *   - When `groups` is provided: combines all character images into 1 sheet,
 *     all asset images into 1 sheet, and processes each loose node separately
 *     (1-image node -> original file; multi-image node -> 1 dedicated sheet).
 *   - Otherwise: chunks flat references into <= limit contact sheet JPEG(s).
 * Never silently drops missing/corrupt sources or mixes groups.
 */
export async function prepareMuseImageReferences(opts: {
  ownerId: string;
  refs: readonly string[];
  prompt: string;
  threadId?: string;
  limit?: number;
  groups?: ReadonlyArray<ReferenceSourceGroup>;
}): Promise<ContactSheetPreparedResult> {
  const effectiveLimit =
    typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit >= 1
      ? opts.limit
      : MUSE_DIRECT_IMAGE_REF_LIMIT;

  const cleanGroups = (opts.groups ?? [])
    .map((g) => ({
      ...g,
      items: g.refs
        .map((r) =>
          typeof r === "string"
            ? { path: r.trim(), label: undefined }
            : { path: typeof r.path === "string" ? r.path.trim() : "", label: r.label },
        )
        .filter((r) => Boolean(r.path)),
    }))
    .filter((g) => g.items.length > 0);

  if (cleanGroups.length > 0) {
    const totalCount = cleanGroups.reduce((acc, g) => acc + g.items.length, 0);
    if (totalCount <= effectiveLimit) {
      const directRefs: string[] = [];
      for (const g of cleanGroups) {
        for (const item of g.items) {
          if (!directRefs.includes(item.path)) {
            directRefs.push(item.path);
          }
        }
      }
      return {
        refs: directRefs,
        prompt: opts.prompt,
        contactSheetsCreated: 0,
        mappingLines: [],
      };
    }

    // Load and validate all sources up front in stable group order.
    let nextIdx = 1;
    const charItems: NormalizedSourceItem[] = [];
    const assetItems: NormalizedSourceItem[] = [];
    const nodeBuckets: Array<{ groupId: string; label: string; items: NormalizedSourceItem[] }> = [];

    for (const g of cleanGroups) {
      if (g.kind === "character") {
        for (const item of g.items) {
          charItems.push(loadValidatedSource(opts.ownerId, item.path, nextIdx++, item.label));
        }
      } else if (g.kind === "asset") {
        for (const item of g.items) {
          assetItems.push(loadValidatedSource(opts.ownerId, item.path, nextIdx++, item.label));
        }
      } else {
        const items = g.items.map((item) =>
          loadValidatedSource(opts.ownerId, item.path, nextIdx++, item.label),
        );
        nodeBuckets.push({ groupId: g.groupId, label: g.label, items });
      }
    }

    type OutputUnit =
      | { kind: "sheet"; label: string; filename: string; items: NormalizedSourceItem[] }
      | { kind: "single"; label: string; item: NormalizedSourceItem };

    const units: OutputUnit[] = [];
    if (charItems.length > 0) {
      units.push({
        kind: "sheet",
        label: "Characters",
        filename: "contact-sheet-characters.jpg",
        items: charItems,
      });
    }
    if (assetItems.length > 0) {
      units.push({
        kind: "sheet",
        label: "Assets",
        filename: "contact-sheet-assets.jpg",
        items: assetItems,
      });
    }
    for (const bucket of nodeBuckets) {
      if (bucket.items.length === 1) {
        units.push({
          kind: "single",
          label: bucket.label || bucket.groupId,
          item: bucket.items[0]!,
        });
      } else {
        const safeSlug = bucket.groupId.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32) || "node";
        units.push({
          kind: "sheet",
          label: bucket.label || bucket.groupId,
          filename: `contact-sheet-${safeSlug}.jpg`,
          items: bucket.items,
        });
      }
    }

    // If grouped output still exceeds transport limit, pack loose single-image nodes together
    // without mixing characters/assets or multi-image nodes.
    let finalUnits = units;
    if (finalUnits.length > effectiveLimit) {
      const singleUnits = finalUnits.filter((u): u is Extract<OutputUnit, { kind: "single" }> => u.kind === "single");
      const sheetUnits = finalUnits.filter((u) => u.kind === "sheet");
      if (singleUnits.length > 1 && sheetUnits.length + 1 <= effectiveLimit) {
        finalUnits = [
          ...sheetUnits,
          {
            kind: "sheet",
            label: "Nodes",
            filename: "contact-sheet-nodes.jpg",
            items: singleUnits.map((u) => u.item),
          },
        ];
      }
    }

    if (finalUnits.length > effectiveLimit) {
      throw new Error(
        `contact_sheet_exceeds_transport_limit:${finalUnits.length}>${effectiveLimit}`,
      );
    }

    const outRefs: string[] = [];
    const mappingLines: string[] = [];
    let contactSheetsCreated = 0;

    for (const unit of finalUnits) {
      if (unit.kind === "single") {
        outRefs.push(unit.item.gwPath);
        mappingLines.push(
          `Direct [${unit.label}] (${unit.item.gwPath}): #${unit.item.index}=${unit.item.label}`,
        );
      } else {
        const sheetGwPath = await buildContactSheetFile({
          ownerId: opts.ownerId,
          threadId: opts.threadId,
          sheetName: unit.filename,
          items: unit.items,
        });
        outRefs.push(sheetGwPath);
        contactSheetsCreated += 1;
        const itemDescs = unit.items.map((it) => `#${it.index}=${it.label} (${it.gwPath})`);
        mappingLines.push(`Sheet [${unit.label}] (${sheetGwPath}): ${itemDescs.join("; ")}`);
      }
    }

    const mappingBlock = `[REFERENCE CONTACT SHEET MAPPING (${totalCount} images -> ${outRefs.length} file(s))]\n${mappingLines.join("\n")}`;
    const nextPrompt = opts.prompt.trim()
      ? `${opts.prompt.trim()}\n\n${mappingBlock}`
      : mappingBlock;

    return {
      refs: outRefs,
      prompt: nextPrompt,
      contactSheetsCreated,
      mappingLines,
    };
  }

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

  const sources = cleanRefs.map((gwPath, i) =>
    loadValidatedSource(opts.ownerId, gwPath, i + 1),
  );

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
    const sheetGwPath = await buildContactSheetFile({
      ownerId: opts.ownerId,
      threadId: opts.threadId,
      sheetName: `contact-sheet-${sheetIdx + 1}.jpg`,
      items: chunk,
    });
    sheetGwPaths.push(sheetGwPath);
    const itemDescs = chunk.map((it) => `#${it.index}=${it.filename} (${it.gwPath})`);
    mappingLines.push(`Sheet ${sheetIdx + 1} (${sheetGwPath}): ${itemDescs.join("; ")}`);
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
