// Copyright (c) 2026. Licensed under AGPLv3.
import { describe, it, expect, vi } from "vitest";
import type { Note } from "@/types/note";
import type { SyncData } from "@/lib/sync-merge";

// The pure helpers under test don't touch Drive, storage or the filesystem,
// but the module imports those layers; stub them so the import is inert.
vi.mock("@/lib/google-drive", () => ({
    driveRequest: async () => ({ status: 200, body: "{}" }),
    resolveFolderId: async () => "root",
    uploadFileContent: async () => {},
    uploadMasterKey: async () => {},
    downloadNotes: async () => ({ notes: [], customTags: [], tombstones: [], tagChanges: [] }),
    withStaleCacheRetry: async (fn: () => Promise<unknown>) => fn(),
    getGoogleAccessToken: () => "token",
    findChildFile: async () => null,
    ENCRYPTED_KEY_FILE_NAME: "encrypted_master_key.json",
    NOTES_FILE_NAME: "notes.json",
}));
vi.mock("@/lib/image-storage", () => ({
    isValidImagePath: (p: unknown) => typeof p === "string" && /^images\/img_[a-zA-Z0-9-]+\.jpg$/.test(p),
    resolveImagesToBase64: async () => [],
    restoreImagesFromBase64: async () => [],
}));

import {
    applyFolderTags,
    buildPerNoteIndex,
    classifyDiscoveredNote,
    diffFolderTags,
    diffPerNoteIndex,
    folderTagsForPath,
    hashNoteContent,
    referencedImageIds,
} from "@/lib/google-drive-per-note";

const note = (id: string, overrides: Partial<Note> = {}): Note => ({
    id,
    title: `Note ${id}`,
    content: "body",
    tags: [],
    isPinned: false,
    isArchived: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
});

const syncData = (notes: Note[]): SyncData => ({ notes, customTags: [], tombstones: [], tagChanges: [] });

describe("hashNoteContent", () => {
    it("is stable across key order and image order", () => {
        const a = note("a", { images: ["images/img_1.jpg", "images/img_2.jpg"] });
        const b = { ...a, images: ["images/img_2.jpg", "images/img_1.jpg"] } as Note;
        expect(hashNoteContent(a)).toBe(hashNoteContent(b));
    });

    it("changes when the content or the image set changes", () => {
        const a = note("a");
        expect(hashNoteContent(a)).not.toBe(hashNoteContent({ ...a, content: "edited" }));
        expect(hashNoteContent(a)).not.toBe(hashNoteContent({ ...a, images: ["images/img_1.jpg"] }));
    });
});

describe("buildPerNoteIndex + diffPerNoteIndex", () => {
    it("reports no transfers when local matches the index", () => {
        const notes = [note("a"), note("b")];
        const index = buildPerNoteIndex(syncData(notes), 5000, 0);
        const diff = diffPerNoteIndex(index, notes.map((n) => ({ ...n })));
        expect(diff.toDownload).toEqual([]);
        expect(diff.localChanged).toEqual([]);
        expect(index.counts.notes).toBe(2);
    });

    it("downloads a note whose index hash differs from local, and uploads a locally changed one", () => {
        const index = buildPerNoteIndex(syncData([note("a"), note("b")]), 5000, 0);
        const local = [note("a", { content: "edited locally" }), note("b")];
        const diff = diffPerNoteIndex(index, local);
        // "a" differs from the index on the local side: it is both a download
        // candidate (remote may also have changed) and a local change.
        expect(diff.localChanged).toEqual(["a"]);
        expect(diff.toDownload).toContain("a");
        expect(diff.toDownload).not.toContain("b");
    });

    it("treats a note missing locally as a download and a new local note as an upload", () => {
        const index = buildPerNoteIndex(syncData([note("a")]), 5000, 0);
        const diff = diffPerNoteIndex(index, [note("c")]);
        expect(diff.toDownload).toEqual(["a"]);
        expect(diff.localChanged).toEqual(["c"]);
    });
});

describe("folderTagsForPath", () => {
    it("turns each path segment into a tag, in path order", () => {
        expect(folderTagsForPath(["Work", "Projects"])).toEqual(["Work", "Projects"]);
        expect(folderTagsForPath(["Recipes"])).toEqual(["Recipes"]);
        expect(folderTagsForPath([])).toEqual([]);
    });

    it("trims, drops empties and de-duplicates", () => {
        expect(folderTagsForPath([" Recipes ", "", "Recipes", "Baking"])).toEqual(["Recipes", "Baking"]);
    });
});

describe("diffFolderTags + applyFolderTags", () => {
    it("a move from Recipes to Baking loses Recipes and gains Baking", () => {
        expect(diffFolderTags(["Recipes"], ["Baking"])).toEqual({ added: ["Baking"], removed: ["Recipes"] });
        expect(applyFolderTags(["Recipes", "Personal"], ["Recipes"], ["Baking"])).toEqual(["Personal", "Baking"]);
    });

    it("a move into a nested folder adds every new segment and keeps the shared one", () => {
        const tags = applyFolderTags(["Work"], ["Work"], ["Work", "Projects"]);
        expect(tags).toEqual(["Work", "Projects"]);
    });

    it("never removes a tag that was applied in the app, even if it shares a folder's name", () => {
        // "Recipes" here is a user-applied tag (oldFolderTags is empty: it was
        // never folder-derived), so moving the file out of all folders must
        // leave it alone.
        expect(applyFolderTags(["Recipes"], [], [])).toEqual(["Recipes"]);
        // And a no-op move returns the same array.
        const tags = ["Work", "Personal"];
        expect(applyFolderTags(tags, ["Work"], ["Work"])).toBe(tags);
    });

    it("moving a note back to the root removes exactly its folder-derived tags", () => {
        expect(applyFolderTags(["Work", "Projects", "Personal"], ["Work", "Projects"], [])).toEqual(["Personal"]);
    });
});

describe("classifyDiscoveredNote (move vs delete discrimination)", () => {
    const entry = { title: "A", updatedAt: 1, hash: "h", fileId: "file-1", path: "Recipes", folderTags: ["Recipes"] };

    it("same file ID at the same path is tracked", () => {
        expect(classifyDiscoveredNote(entry, { fileId: "file-1", path: "Recipes" })).toBe("tracked");
    });

    it("same file ID at a new path is a move, not a delete + create", () => {
        expect(classifyDiscoveredNote(entry, { fileId: "file-1", path: "Baking" })).toBe("moved");
    });

    it("a file with no index entry is adopted", () => {
        expect(classifyDiscoveredNote(undefined, { fileId: "file-9", path: "Recipes" })).toBe("adopted");
    });
});

describe("buildPerNoteIndex with locations", () => {
    it("records file ID, path and folder tags for located notes only", () => {
        const notes = [note("a"), note("b")];
        const locations = new Map([
            ["a", { fileId: "file-1", path: "Work/Projects", folderTags: ["Work", "Projects"] }],
        ]);
        const index = buildPerNoteIndex(syncData(notes), 5000, 0, undefined, locations);
        expect(index.notes["a"]).toMatchObject({ fileId: "file-1", path: "Work/Projects", folderTags: ["Work", "Projects"] });
        expect(index.notes["b"].fileId).toBeUndefined();
        expect(index.notes["b"].folderTags).toBeUndefined();
    });
});

describe("referencedImageIds", () => {
    it("collects distinct valid image ids only", () => {
        const notes = [
            note("a", { images: ["images/img_1.jpg", "images/img_1.jpg"] }),
            note("b", { images: ["images/img_2.jpg", "not-a-path"] }),
        ];
        expect(referencedImageIds(notes).sort()).toEqual(["images/img_1.jpg", "images/img_2.jpg"]);
    });
});
