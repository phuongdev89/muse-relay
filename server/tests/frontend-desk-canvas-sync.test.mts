import assert from "node:assert/strict";
import test from "node:test";
import { mergeServerAddedAssets } from "../../dashboard/src/components/studio/canvasAssets.ts";
import {
  hydrateCharactersAndEdges,
  mergeServerAddedCharacters,
  syncLegacyCharacterFields,
} from "../../dashboard/src/components/studio/canvasCharacters.ts";
import type {
  CinemaFlowAssetState,
  CinemaFlowCharacterState,
  CinemaFlowMediaRef,
} from "../../dashboard/src/types.ts";

function img(id: string, filePath: string): CinemaFlowMediaRef {
  return { id, file_path: filePath };
}

test("mergeServerAddedAssets merges Desk-selected image and new candidates without dropping local edits", () => {
  const sent: CinemaFlowAssetState[] = [
    {
      id: "asset_0",
      nameVi: "Túi xách",
      kind: "product",
      prompt: "leather bag",
      candidates: [],
      selected: null,
    },
  ];
  const prev: CinemaFlowAssetState[] = [
    {
      ...sent[0]!,
      prompt: "leather bag edited locally",
      isGenerating: true,
    },
  ];
  const server: CinemaFlowAssetState[] = [
    {
      id: "asset_0",
      nameVi: "Túi xách",
      kind: "product",
      prompt: "leather bag",
      candidates: [img("c1", "gw://a1/bag1.png")],
      selected: img("c1", "gw://a1/bag1.png"),
    },
    {
      id: "asset_1",
      nameVi: "Bối cảnh quán",
      kind: "setting",
      prompt: "cafe interior",
      candidates: [img("c2", "gw://a2/cafe.png"), img("c3", "gw://a3/deleted.png")],
      selected: null,
    },
  ];

  const merged = mergeServerAddedAssets({
    prevAssets: prev,
    sentAssets: sent,
    serverAssets: server,
    deletedPaths: new Set(["gw://a3/deleted.png"]),
    lastSavedAssets: sent,
  });

  assert.equal(merged.assetsChanged, true);
  assert.equal(merged.savedAssetsChanged, true);
  assert.equal(merged.assets.length, 2);
  assert.equal(merged.assets[0]?.prompt, "leather bag edited locally");
  assert.equal(merged.assets[0]?.selected?.file_path, "gw://a1/bag1.png");
  assert.equal(merged.assets[0]?.isGenerating, false);
  assert.equal(merged.assets[1]?.candidates.length, 1);
  assert.equal(merged.assets[1]?.candidates[0]?.file_path, "gw://a2/cafe.png");
  assert.equal(merged.nextSavedAssets[0]?.selected?.file_path, "gw://a1/bag1.png");
});

test("mergeServerAddedAssets preserves unsaved local +Them tai san node when server adds a different asset", () => {
  const localUnsaved: CinemaFlowAssetState = {
    id: "asset_m9local",
    nameVi: "Tài sản 1",
    kind: "prop",
    prompt: "",
    candidates: [],
    selected: null,
  };
  const server: CinemaFlowAssetState[] = [
    {
      id: "asset_0",
      nameVi: "Server prop",
      kind: "prop",
      prompt: "server",
      candidates: [],
      selected: img("s1", "gw://s1/prop.png"),
    },
  ];

  const merged = mergeServerAddedAssets({
    prevAssets: [localUnsaved],
    sentAssets: [],
    serverAssets: server,
    deletedPaths: new Set(),
    lastSavedAssets: [],
  });

  assert.equal(merged.assetsChanged, false);
  assert.equal(merged.assets[0]?.id, "asset_m9local");
  assert.equal(merged.assets[0]?.selected, null);
});

test("mergeServerAddedCharacters merges Desk-attached character images while respecting local deletions and prompt edits", () => {
  const imgOld = img("old", "gw://c0/old.png");
  const imgRemovedLocally = img("rem", "gw://c0/removed.png");
  const imgDeskAdded = img("desk", "gw://c0/desk-new.png");
  const imgDeletedPath = img("del", "gw://c0/blocked.png");

  const sent: CinemaFlowCharacterState[] = [
    {
      id: "character_0",
      nameVi: "Nhân vật #1",
      prompt: "young woman",
      images: [imgOld, imgRemovedLocally],
    },
    {
      id: "character_1",
      nameVi: "Nhân vật #2",
      prompt: "deleted locally",
      images: [],
    },
  ];

  // Locally: user deleted imgRemovedLocally, edited character_0 prompt, and deleted character_1.
  const prev: CinemaFlowCharacterState[] = [
    {
      id: "character_0",
      nameVi: "Nhân vật #1",
      prompt: "young woman wearing red coat",
      images: [imgOld],
    },
  ];

  const server: CinemaFlowCharacterState[] = [
    {
      id: "character_0",
      nameVi: "Nhân vật #1",
      prompt: "server prompt should not clobber",
      images: [imgOld, imgRemovedLocally, imgDeskAdded, imgDeletedPath],
    },
    {
      id: "character_1",
      nameVi: "Nhân vật #2",
      prompt: "deleted locally",
      images: [],
    },
    {
      id: "character_2",
      nameVi: "Nhân vật #3",
      prompt: "desk new character",
      images: [img("c2", "gw://c2/new-char.png")],
    },
  ];

  const merged = mergeServerAddedCharacters({
    prevCharacters: prev,
    sentCharacters: sent,
    serverCharacters: server,
    deletedPaths: new Set(["gw://c0/blocked.png"]),
    lastSavedCharacters: sent,
  });

  assert.equal(merged.charactersChanged, true);
  assert.equal(merged.savedCharactersChanged, true);
  assert.equal(merged.characters.length, 2);
  assert.equal(merged.characters[0]?.id, "character_0");
  assert.equal(merged.characters[0]?.prompt, "young woman wearing red coat");
  assert.deepEqual(
    merged.characters[0]?.images.map((i) => i.file_path),
    ["gw://c0/old.png", "gw://c0/desk-new.png"],
  );
  // Locally deleted character_1 must stay deleted; Desk-added character_2 must appear.
  assert.equal(merged.characters[1]?.id, "character_2");
  assert.deepEqual(
    merged.characters[1]?.images.map((i) => i.file_path),
    ["gw://c2/new-char.png"],
  );

  // Legacy characterImages sync matches updated characters.
  const hydrated = hydrateCharactersAndEdges({
    characters: merged.nextSavedCharacters,
    characterEdges: [{ id: "e0", from: "character_0", to: "root" }],
  });
  const legacy = syncLegacyCharacterFields(hydrated.characters, hydrated.characterEdges);
  assert.ok(legacy.characterImages.some((i) => i.file_path === "gw://c0/desk-new.png"));
});

test("hydrateCharactersAndEdges backfills pre-fix characterImages/characterPrompt into empty character_0 only when character_0 -> root exists", () => {
  const preFixState = {
    characters: [{ id: "character_0", nameVi: "Nhân vật #1", prompt: "", images: [] }],
    characterEdges: [{ id: "char-root-0", from: "character_0", to: "root" }],
    characterImages: [
      { id: "old1", file_path: "gw://legacy/1.png" },
      { id: "old2", file_path: "gw://legacy/2.png" },
    ],
    characterPrompt: "Pre-fix Desk character prompt",
  };

  const backfilled = hydrateCharactersAndEdges(preFixState);
  assert.equal(backfilled.characters.length, 1);
  assert.deepEqual(
    backfilled.characters[0]?.images.map((i) => i.file_path),
    ["gw://legacy/1.png", "gw://legacy/2.png"],
  );
  assert.equal(backfilled.characters[0]?.prompt, "Pre-fix Desk character prompt");

  const withoutRootEdge = hydrateCharactersAndEdges({
    ...preFixState,
    characterEdges: [],
  });
  assert.deepEqual(withoutRootEdge.characters[0]?.images, []);
  assert.equal(withoutRootEdge.characters[0]?.prompt, "");
});
