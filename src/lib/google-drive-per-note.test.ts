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

import { buildPerNoteIndex, diffPerNoteIndex, hashNoteContent, referencedImageIds } from "@/lib/google-drive-per-note";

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

describe("referencedImageIds", () => {
    it("collects distinct valid image ids only", () => {
        const notes = [
            note("a", { images: ["images/img_1.jpg", "images/img_1.jpg"] }),
            note("b", { images: ["images/img_2.jpg", "not-a-path"] }),
        ];
        expect(referencedImageIds(notes).sort()).toEqual(["images/img_1.jpg", "images/img_2.jpg"]);
    });
});
