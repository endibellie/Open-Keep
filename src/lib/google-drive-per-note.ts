// Copyright (c) 2026. Licensed under AGPLv3.
import type { Note, TagChange, Tombstone } from "@/types/note";
import {
    driveRequest,
    resolveFolderId,
    uploadFileContent,
    uploadMasterKey,
    downloadNotes as downloadLegacyNotes,
    withStaleCacheRetry,
    getGoogleAccessToken,
    findChildFile,
    ENCRYPTED_KEY_FILE_NAME,
    NOTES_FILE_NAME,
} from "@/lib/google-drive";
import {
    emptySyncData,
    mergeSyncData,
    takeSide,
    type SyncData,
    type SyncMergeResult,
    type SyncNotesOptions,
} from "@/lib/sync-merge";
import { isValidImagePath, resolveImagesToBase64, restoreImagesFromBase64 } from "@/lib/image-storage";
import { normalizeTagChanges, normalizeTombstones } from "@/lib/tombstones";

/**
 * Per-note Google Drive sync (fork feature; Google Drive only — Dropbox,
 * OneDrive and WebDAV keep the whole-vault sync in lib/google-drive.ts).
 *
 * Design: docs in the PR description / Open-Keep-per-note-design.md. In short:
 *
 *   Open Keep Notes/
 *     notes.json                  legacy whole-vault file — NEVER touched here;
 *                                 it stays in Drive as a backup.
 *     index.json                  per-note index, written LAST in every sync
 *                                 (it is the commit marker).
 *     notes/<note-id>.json        one plain-JSON file per note.
 *     images/<image-file-name>    one plain base64 file per image, stored once.
 *
 * Sync files are deliberately NOT encrypted (the user's decision): a note file
 * is the Note object as JSON, an image blob is the JPEG's base64. The local
 * on-device database and its key flow (encrypted_master_key.json, handled by
 * the cloud-sync runner) are unchanged.
 *
 * A note's images[] holds stable ids — local paths like
 * "images/img_<uuid>.jpg". The blob's Drive file name is the basename, and the
 * note file keeps the ids, so displaying a note is unchanged.
 *
 * Drive folder organisation: the user may organise Drive independently of
 * the app. Note files are discovered RECURSIVELY under notes/ (and loose
 * note files directly in the root folder): a note at notes/Work/Projects/
 * is found, not treated as deleted. Each folder path segment becomes a
 * folder-derived tag on the note ("Work" and "Projects"), tracked in the
 * index separately from the note's own tags (entry.folderTags) so a move in
 * Drive adds/removes exactly the folder-derived tags and never strips tags
 * the user applied in the app. Index entries also record the Drive file ID
 * and path, so updates PATCH the existing file wherever it currently lives
 * in Drive — organising in Drive never creates a duplicate at the root,
 * and a file that changed location is a move, not a delete + create.
 */

const INDEX_FILE_NAME = "index.json";
const NOTES_DIR_NAME = "notes";
const IMAGES_DIR_NAME = "images";
const FOLDER_MIME = "application/vnd.google-apps.folder";

/** Note/image transfers run in batches, like the runner's write-back (PR #1). */
const TRANSFER_BATCH_SIZE = 8;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in google-drive-per-note.test.ts)
// ---------------------------------------------------------------------------

/** Stable stringify: object keys sorted, null/undefined dropped (mirrors sync-merge's canonical). */
const stableStringify = (value: unknown): string =>
    JSON.stringify(value, (_key, v) =>
        v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.keys(v)
                      .filter((k) => v[k] !== null && v[k] !== undefined)
                      .sort()
                      .map((k) => [k, v[k]])
              )
            : v
    );

/** cyrb53 — a fast, decent change-detection hash. NOT a security primitive. */
const cyrb53 = (str: string, seed = 0): string => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
};

/** Change-detection hash of a note, including which images it references. */
export const hashNoteContent = (note: Note): string =>
    cyrb53(stableStringify({ ...note, images: [...(note.images ?? [])].sort() }));

export interface PerNoteIndexEntry {
    title: string;
    updatedAt: number;
    hash: string;
    /** Drive file ID of this note's file, wherever it currently lives. */
    fileId?: string;
    /** Folder path under notes/ ("" = notes/ root or the Drive root folder). */
    path?: string;
    /**
     * Tags this note carries BECAUSE of its Drive folder path, kept apart
     * from the note's full tag list so folder moves can add/remove exactly
     * these without touching tags applied in the app.
     */
    folderTags?: string[];
}

/** Where a note's file lives in Drive, for buildPerNoteIndex. */
export interface PerNoteLocation {
    fileId?: string;
    path: string;
    folderTags: string[];
}

export interface PerNoteIndex {
    format: "open-keep-per-note";
    version: 1;
    updatedAt: number;
    migratedFromLegacy?: boolean;
    counts: { notes: number; images: number };
    notes: Record<string, PerNoteIndexEntry>;
    customTags: string[];
    tagChanges: TagChange[];
    tombstones: Tombstone[];
    tombstonesPrunedBefore?: number;
}

/** The distinct image ids referenced by a set of notes. */
export const referencedImageIds = (notes: Note[]): string[] => {
    const ids = new Set<string>();
    for (const note of notes) for (const id of note.images ?? []) if (isValidImagePath(id)) ids.add(id);
    return Array.from(ids);
};

export const buildPerNoteIndex = (
    data: SyncData,
    now: number,
    imageCount: number,
    migratedFromLegacy?: boolean,
    locations?: ReadonlyMap<string, PerNoteLocation>
): PerNoteIndex => {
    const notes: Record<string, PerNoteIndexEntry> = {};
    for (const note of data.notes) {
        const loc = locations?.get(note.id);
        notes[note.id] = {
            title: note.title,
            updatedAt: note.updatedAt,
            hash: hashNoteContent(note),
            ...(loc?.fileId ? { fileId: loc.fileId } : {}),
            ...(loc ? { path: loc.path, folderTags: loc.folderTags } : {}),
        };
    }
    return {
        format: "open-keep-per-note",
        version: 1,
        updatedAt: now,
        ...(migratedFromLegacy ? { migratedFromLegacy: true } : {}),
        counts: { notes: data.notes.length, images: imageCount },
        notes,
        customTags: data.customTags,
        tagChanges: data.tagChanges,
        tombstones: data.tombstones,
        ...(data.tombstonesPrunedBefore !== undefined && { tombstonesPrunedBefore: data.tombstonesPrunedBefore }),
    };
};

export interface PerNoteDiff {
    /** In the index, changed remotely or new remotely: download these note files. */
    toDownload: string[];
    /** Local notes whose hash differs from the index (or aren't in it): upload after merge. */
    localChanged: string[];
}

/** Diffs local notes against the index by content hash. */
export const diffPerNoteIndex = (index: PerNoteIndex, localNotes: Note[]): PerNoteDiff => {
    const toDownload: string[] = [];
    const localChanged: string[] = [];
    const localById = new Map(localNotes.map((n) => [n.id, n]));
    for (const [id, entry] of Object.entries(index.notes)) {
        const local = localById.get(id);
        if (!local || hashNoteContent(local) !== entry.hash) toDownload.push(id);
    }
    for (const note of localNotes) {
        const entry = index.notes[note.id];
        if (!entry || entry.hash !== hashNoteContent(note)) localChanged.push(note.id);
    }
    return { toDownload, localChanged };
};

/** Folder path segments (under notes/) → the folder-derived tags for a note. */
export const folderTagsForPath = (segments: string[]): string[] => {
    const tags: string[] = [];
    for (const segment of segments) {
        const tag = segment.trim();
        if (tag && !tags.includes(tag)) tags.push(tag);
    }
    return tags;
};

/** Which folder-derived tags a move gains and loses. */
export const diffFolderTags = (
    oldFolderTags: string[],
    newFolderTags: string[]
): { added: string[]; removed: string[] } => ({
    added: newFolderTags.filter((t) => !oldFolderTags.includes(t)),
    removed: oldFolderTags.filter((t) => !newFolderTags.includes(t)),
});

/**
 * Applies a Drive folder move to a note's tags: removes exactly the tags
 * that were folder-derived before and no longer apply, adds the new
 * folder-derived ones, and never touches any other tag — including a tag
 * the user applied in the app that happens to share a folder's name (it is
 * only removed if it was recorded as folder-derived). Returns the original
 * array unchanged when the move changes nothing.
 */
export const applyFolderTags = (tags: string[], oldFolderTags: string[], newFolderTags: string[]): string[] => {
    const { added, removed } = diffFolderTags(oldFolderTags, newFolderTags);
    if (added.length === 0 && removed.length === 0) return tags;
    const kept = tags.filter((t) => !removed.includes(t));
    return [...kept, ...added.filter((t) => !kept.includes(t))];
};

export type DiscoveredNoteClassification = "tracked" | "moved" | "adopted";

/**
 * Classifies a discovered Drive note file against its index entry, matching
 * by Drive file ID FIRST: the same file at a new path is a move, never a
 * delete + create (so tombstone logic must not fire for it). A file with no
 * index entry at all is adopted.
 */
export const classifyDiscoveredNote = (
    entry: PerNoteIndexEntry | undefined,
    discovered: { fileId: string; path: string }
): DiscoveredNoteClassification => {
    if (!entry) return "adopted";
    if (entry.fileId === discovered.fileId && (entry.path ?? "") === discovered.path) return "tracked";
    return "moved";
};

const parsePerNoteIndex = (raw: string): PerNoteIndex | null => {
    try {
        const parsed = JSON.parse(raw) as Partial<PerNoteIndex>;
        if (parsed.format !== "open-keep-per-note" || typeof parsed.notes !== "object" || parsed.notes === null) {
            return null;
        }
        return {
            format: "open-keep-per-note",
            version: 1,
            updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
            ...(parsed.migratedFromLegacy ? { migratedFromLegacy: true } : {}),
            counts: {
                notes: typeof parsed.counts?.notes === "number" ? parsed.counts.notes : Object.keys(parsed.notes).length,
                images: typeof parsed.counts?.images === "number" ? parsed.counts.images : 0,
            },
            notes: Object.fromEntries(
                Object.entries(parsed.notes as Record<string, Partial<PerNoteIndexEntry>>).map(([id, e]) => [
                    id,
                    {
                        title: typeof e?.title === "string" ? e.title : "",
                        updatedAt: typeof e?.updatedAt === "number" ? e.updatedAt : 0,
                        hash: typeof e?.hash === "string" ? e.hash : "",
                        ...(typeof e?.fileId === "string" ? { fileId: e.fileId } : {}),
                        ...(typeof e?.path === "string" ? { path: e.path } : {}),
                        ...(Array.isArray(e?.folderTags)
                            ? { folderTags: e.folderTags.filter((t): t is string => typeof t === "string") }
                            : {}),
                    },
                ])
            ),
            customTags: Array.isArray(parsed.customTags) ? parsed.customTags : [],
            tagChanges: normalizeTagChanges(parsed.tagChanges),
            tombstones: normalizeTombstones(parsed.tombstones),
            ...(typeof parsed.tombstonesPrunedBefore === "number" && { tombstonesPrunedBefore: parsed.tombstonesPrunedBefore }),
        };
    } catch {
        return null;
    }
};

// ---------------------------------------------------------------------------
// Drive plumbing (folder/file listing on top of lib/google-drive.ts helpers)
// ---------------------------------------------------------------------------

interface DriveChild {
    id: string;
    name: string;
    mimeType?: string;
}

const authHeaders = (): Record<string, string> => {
    const token = getGoogleAccessToken();
    if (!token) throw new Error("No access token found");
    return { Authorization: `Bearer ${token}` };
};

const listChildren = async (folderId: string): Promise<DriveChild[]> => {
    const children: DriveChild[] = [];
    let pageToken: string | undefined;
    do {
        const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
        const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
        const { body } = await driveRequest(
            "GET",
            `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType),nextPageToken&pageSize=1000${page}`,
            { headers: authHeaders() }
        );
        const parsed = JSON.parse(body) as { files?: DriveChild[]; nextPageToken?: string };
        children.push(...(parsed.files ?? []));
        pageToken = parsed.nextPageToken;
    } while (pageToken);
    return children;
};

const findSubfolder = async (parentId: string, name: string, siblings: DriveChild[]): Promise<string | null> => {
    // listChildren can't tell folders from files by name alone, so confirm via
    // a targeted query (also covers a same-named file, which must not match).
    const known = siblings.find((c) => c.name === name);
    if (!known) return null;
    const q = encodeURIComponent(
        `mimeType='${FOLDER_MIME}' and name='${name}' and '${parentId}' in parents and trashed=false`
    );
    const { body } = await driveRequest("GET", `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
        headers: authHeaders(),
    });
    const files = (JSON.parse(body).files ?? []) as DriveChild[];
    return files.length > 0 ? files[0].id : null;
};

const createSubfolder = async (parentId: string, name: string): Promise<string> => {
    const { body } = await driveRequest("POST", "https://www.googleapis.com/drive/v3/files?fields=id", {
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return (JSON.parse(body) as { id: string }).id;
};

const ensureSubfolder = async (parentId: string, name: string, siblings: DriveChild[]): Promise<string> =>
    (await findSubfolder(parentId, name, siblings)) ?? (await createSubfolder(parentId, name));

const downloadTextFile = async (fileId: string): Promise<string> => {
    const { body } = await driveRequest("GET", `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: authHeaders(),
    });
    return body;
};

const deleteFileQuietly = async (fileId: string): Promise<void> => {
    try {
        await driveRequest("DELETE", `https://www.googleapis.com/drive/v3/files/${fileId}`, { headers: authHeaders() });
    } catch (e) {
        console.warn("[Google Drive Per-Note Sync] Could not delete remote file, continuing:", e);
    }
};

/** Runs `work` over items in bounded batches (never one giant Promise.all). */
const inBatches = async <T>(items: T[], work: (item: T) => Promise<void>): Promise<void> => {
    for (let i = 0; i < items.length; i += TRANSFER_BATCH_SIZE) {
        await Promise.all(items.slice(i, i + TRANSFER_BATCH_SIZE).map(work));
    }
};

// ---------------------------------------------------------------------------
// Note / image file shapes
// ---------------------------------------------------------------------------

const noteFileName = (noteId: string): string =>
    `${/^[A-Za-z0-9._-]+$/.test(noteId) ? noteId : encodeURIComponent(noteId)}.json`;

const imageFileName = (imageId: string): string => imageId.split("/").pop() ?? imageId;

interface RemoteNoteFile {
    formatVersion: 1;
    note: Note;
    imageIds: string[];
}

const serializeNoteFile = (note: Note): string => {
    const imageIds = (note.images ?? []).filter(isValidImagePath);
    const payload: RemoteNoteFile = { formatVersion: 1, note: { ...note, images: imageIds }, imageIds };
    return JSON.stringify(payload);
};

const parseNoteFile = (raw: string): Note | null => {
    try {
        const parsed = JSON.parse(raw) as Partial<RemoteNoteFile>;
        if (!parsed.note || typeof parsed.note.id !== "string") return null;
        const imageIds = Array.isArray(parsed.imageIds)
            ? parsed.imageIds.filter(isValidImagePath)
            : (parsed.note.images ?? []).filter(isValidImagePath);
        return { ...parsed.note, images: imageIds };
    } catch {
        return null;
    }
};

// ---------------------------------------------------------------------------
// Upload/download of the per-note state
// ---------------------------------------------------------------------------

interface PerNoteFolders {
    rootId: string;
    notesDirId: string;
    imagesDirId: string;
}

/** A note file found by recursive discovery, with its folder path under notes/. */
export interface DiscoveredNoteFile {
    fileId: string;
    name: string;
    /** Folder segments under notes/ ([] = notes/ root, or loose in the Drive root folder). */
    segments: string[];
    /** True only for files sitting directly in notes/ (name-matching is safe there). */
    atNotesRoot: boolean;
}

/** Sanity bound on user folder nesting under notes/. */
const MAX_FOLDER_DEPTH = 10;

/**
 * Recursively discovers note files: everything under notes/ at any depth,
 * plus loose *.json note files directly in the "Open Keep Notes" root
 * (index.json, the legacy notes.json and the master-key file excluded).
 * Only folders the app can see are walked — under the drive.file scope
 * that means app-created folders; see the design doc's scope section.
 * Files are de-duplicated by Drive file ID (a file can have several
 * parents; the first location found wins).
 */
const discoverNoteFiles = async (folders: PerNoteFolders): Promise<DiscoveredNoteFile[]> => {
    const found: DiscoveredNoteFile[] = [];
    const seenFileIds = new Set<string>();
    const push = (child: DriveChild, segments: string[], atNotesRoot: boolean): void => {
        if (seenFileIds.has(child.id)) return;
        seenFileIds.add(child.id);
        found.push({ fileId: child.id, name: child.name, segments, atNotesRoot });
    };

    for (const child of await listChildren(folders.rootId)) {
        if (
            child.mimeType !== FOLDER_MIME &&
            child.name.endsWith(".json") &&
            child.name !== INDEX_FILE_NAME &&
            child.name !== NOTES_FILE_NAME &&
            child.name !== ENCRYPTED_KEY_FILE_NAME
        ) {
            push(child, [], false);
        }
    }

    const queue: { folderId: string; segments: string[] }[] = [{ folderId: folders.notesDirId, segments: [] }];
    const visitedFolders = new Set<string>();
    while (queue.length > 0) {
        const { folderId, segments } = queue.shift()!;
        if (visitedFolders.has(folderId) || segments.length > MAX_FOLDER_DEPTH) continue;
        visitedFolders.add(folderId);
        for (const child of await listChildren(folderId)) {
            if (child.mimeType === FOLDER_MIME) {
                // The images/ store is not a notes folder, even if a folder
                // with that name appears under notes/.
                if (segments.length === 0 && child.name === IMAGES_DIR_NAME) continue;
                queue.push({ folderId: child.id, segments: [...segments, child.name] });
            } else if (child.name.endsWith(".json")) {
                push(child, segments, segments.length === 0);
            }
        }
    }
    return found;
};

/** Locations map (for buildPerNoteIndex) from discovered files matched by root file name. */
const locationsFromDiscovery = (discovered: DiscoveredNoteFile[], notes: Note[]): Map<string, PerNoteLocation> => {
    const byName = new Map(
        discovered.filter((d) => d.atNotesRoot).map((d) => [d.name, d] as const)
    );
    const locations = new Map<string, PerNoteLocation>();
    for (const note of notes) {
        const file = byName.get(noteFileName(note.id));
        if (file) {
            locations.set(note.id, { fileId: file.fileId, path: file.segments.join("/"), folderTags: folderTagsForPath(file.segments) });
        }
    }
    return locations;
};

/**
 * Uploads every note in `data` plus every referenced image that Drive doesn't
 * already hold, then verifies by re-listing: every note must have a file, and
 * every image that could be read locally must have a blob. Throws on a
 * verification mismatch — callers must not write the index (the commit
 * marker) when this throws. Returns the verified image count.
 */
const uploadPerNoteState = async (
    folders: PerNoteFolders,
    data: SyncData,
    existing?: { noteFileIds?: Map<string, string>; imageFiles?: Map<string, string> }
): Promise<number> => {
    // Resolve files that already exist so uploads PATCH them in place:
    // caller-known file IDs (a note whose file the user moved into a Drive
    // subfolder is updated THERE, never duplicated at the root), then files
    // already sitting at the notes/ root matched by name (this also makes
    // a retried migration converge instead of duplicating).
    const before = await discoverNoteFiles(folders);
    const rootFileIdByName = new Map(before.filter((d) => d.atNotesRoot).map((d) => [d.name, d.fileId] as const));
    const fileIdFor = (note: Note): string | null =>
        existing?.noteFileIds?.get(note.id) ?? rootFileIdByName.get(noteFileName(note.id)) ?? null;

    await inBatches(data.notes, async (note) => {
        const name = noteFileName(note.id);
        await uploadFileContent(name, "application/json", folders.notesDirId, serializeNoteFile(note), fileIdFor(note));
    });

    const imageIds = referencedImageIds(data.notes);
    const existingBlobs = new Set((await listChildren(folders.imagesDirId)).map((f) => f.name));
    const uploadedOrPresent = new Set<string>();
    await inBatches(imageIds, async (imageId) => {
        const name = imageFileName(imageId);
        if (existingBlobs.has(name)) {
            uploadedOrPresent.add(imageId);
            return;
        }
        const resolved = await resolveImagesToBase64([imageId]);
        if (resolved.length === 0) {
            // Already unreadable locally before this sync (e.g. a broken import):
            // log and skip rather than block every future sync on it.
            console.warn(`[Google Drive Per-Note Sync] Image ${imageId} could not be read locally; skipping its blob`);
            return;
        }
        const base64 = resolved[0].data.includes(",") ? resolved[0].data.split(",")[1] : resolved[0].data;
        await uploadFileContent(name, "image/jpeg", folders.imagesDirId, base64, existing?.imageFiles?.get(name) ?? null);
        uploadedOrPresent.add(imageId);
    });

    // Verification (notes in = notes out, images in = images out), against a
    // fresh RECURSIVE discovery: a note whose file lives in a user folder
    // under notes/ verifies by file ID, a new note by its root file name.
    const after = await discoverNoteFiles(folders);
    const afterFileIds = new Set(after.map((d) => d.fileId));
    const afterRootNames = new Set(after.filter((d) => d.atNotesRoot).map((d) => d.name));
    const missingNotes = data.notes.filter((n) => {
        const fileId = fileIdFor(n);
        return fileId ? !afterFileIds.has(fileId) : !afterRootNames.has(noteFileName(n.id));
    });
    if (missingNotes.length > 0) {
        throw new Error(
            `Per-note sync verification failed: ${missingNotes.length} note file(s) missing from Drive. Sync was not marked complete; it will retry.`
        );
    }
    const blobFiles = new Set((await listChildren(folders.imagesDirId)).map((f) => f.name));
    const missingImages = Array.from(uploadedOrPresent).filter((id) => !blobFiles.has(imageFileName(id)));
    if (missingImages.length > 0) {
        throw new Error(
            `Per-note sync verification failed: ${missingImages.length} image file(s) missing from Drive. Sync was not marked complete; it will retry.`
        );
    }
    return uploadedOrPresent.size;
};

const writeIndex = async (folders: PerNoteFolders, index: PerNoteIndex, existingFileId: string | null): Promise<void> => {
    await uploadFileContent(INDEX_FILE_NAME, "application/json", folders.rootId, JSON.stringify(index), existingFileId);
};

/**
 * Downloads one remote note and any of its images that aren't already on this
 * device (an image id referenced by a local note is, by construction, already
 * stored locally — image ids are immutable). Returns null if the file is
 * missing or malformed.
 */
const downloadRemoteNote = async (
    noteFileId: string,
    imageFilesByName: Map<string, string>,
    localImageIds: Set<string>
): Promise<Note | null> => {
    const note = parseNoteFile(await downloadTextFile(noteFileId));
    if (!note) return null;
    const keptImages: string[] = [];
    for (const imageId of note.images ?? []) {
        if (localImageIds.has(imageId)) {
            keptImages.push(imageId);
            continue;
        }
        const blobId = imageFilesByName.get(imageFileName(imageId));
        if (!blobId) {
            console.warn(`[Google Drive Per-Note Sync] Image blob missing in Drive for ${imageId}; dropping that image from the downloaded note`);
            continue;
        }
        const base64 = await downloadTextFile(blobId);
        const restored = await restoreImagesFromBase64([{ id: imageId, data: base64 }]);
        if (restored.length > 0) keptImages.push(imageId);
    }
    return { ...note, images: keptImages };
};

// ---------------------------------------------------------------------------
// The sync entry point (same signature as the legacy syncNotesWithDrive)
// ---------------------------------------------------------------------------

export const syncNotesWithDrive = async (
    local: SyncData,
    { masterKeyPayload, forceResolution, lastSyncStartedAt }: SyncNotesOptions
): Promise<SyncMergeResult> => {
    return withStaleCacheRetry(async () => {
        const rootId = await resolveFolderId();
        const rootChildren = await listChildren(rootId);
        const byName = new Map(rootChildren.map((c) => [c.name, c.id]));
        const legacyFileId = byName.get(NOTES_FILE_NAME) ?? null;
        const indexFileId = byName.get(INDEX_FILE_NAME) ?? null;

        // Checked before anything is written, as the legacy sync does.
        if (forceResolution === "local" && local.notes.length === 0) {
            throw new Error("Refusing to overwrite cloud with an empty local set");
        }

        if (masterKeyPayload) {
            const keyFileId = await findChildFile(rootId, ENCRYPTED_KEY_FILE_NAME);
            await uploadMasterKey(rootId, masterKeyPayload, keyFileId);
        }

        const folders: PerNoteFolders = {
            rootId,
            notesDirId: await ensureSubfolder(rootId, NOTES_DIR_NAME, rootChildren),
            imagesDirId: await ensureSubfolder(rootId, IMAGES_DIR_NAME, rootChildren),
        };

        if (forceResolution === "local") {
            const imageCount = await uploadPerNoteState(folders, local);
            const locations = locationsFromDiscovery(await discoverNoteFiles(folders), local.notes);
            await writeIndex(folders, buildPerNoteIndex(local, Date.now(), imageCount, undefined, locations), indexFileId);
            return takeSide(local);
        }

        const index = indexFileId ? parsePerNoteIndex(await downloadTextFile(indexFileId)) : null;

        if (forceResolution === "cloud") {
            if (!index) {
                return takeSide(legacyFileId ? await downloadLegacyNotes(legacyFileId) : emptySyncData());
            }
            // Download everything discovery can see (recursively), applying
            // folder-derived tags from each file's location.
            const discovered = await discoverNoteFiles(folders);
            const entryByFileId = new Map(
                Object.values(index.notes).filter((e) => e.fileId).map((e) => [e.fileId!, e] as const)
            );
            const imageFiles = new Map((await listChildren(folders.imagesDirId)).map((f) => [f.name, f.id]));
            const remoteNotes: Note[] = [];
            await inBatches(discovered, async (file) => {
                const note = await downloadRemoteNote(file.fileId, imageFiles, new Set());
                if (!note) return;
                const oldFolderTags = entryByFileId.get(file.fileId)?.folderTags ?? [];
                remoteNotes.push({ ...note, tags: applyFolderTags(note.tags ?? [], oldFolderTags, folderTagsForPath(file.segments)) });
            });
            return takeSide({
                notes: remoteNotes,
                customTags: index.customTags,
                tombstones: index.tombstones,
                tombstonesPrunedBefore: index.tombstonesPrunedBefore,
                tagChanges: index.tagChanges,
            });
        }

        // --- Migration: no index yet. The legacy file (if any) is the remote
        // state; it is read through the existing legacy path and NEVER modified.
        if (!index) {
            const remote = legacyFileId ? await downloadLegacyNotes(legacyFileId) : emptySyncData();
            const merged = mergeSyncData({
                local,
                remote,
                lastSyncStartedAt,
                now: Date.now(),
                logTag: "[Google Drive Per-Note Sync] Migration merge.",
            });
            // Throws on verification failure — no index is written, so the
            // migration is not marked complete and the next sync retries.
            const imageCount = await uploadPerNoteState(folders, merged);
            const locations = locationsFromDiscovery(await discoverNoteFiles(folders), merged.notes);
            await writeIndex(folders, buildPerNoteIndex(merged, Date.now(), imageCount, legacyFileId !== null, locations), indexFileId);
            console.log(
                `[Google Drive Per-Note Sync] Migration complete: ${merged.notes.length} notes, ${imageCount} images. Legacy ${NOTES_FILE_NAME} left untouched as backup.`
            );
            return merged;
        }

        // --- Steady state: recursive discovery, diff against the index,
        // transfer only changes. Discovery runs FIRST and the index is
        // reconciled against it: locations are matched by Drive file ID
        // before anything is called deleted, files the index doesn't know
        // are adopted, and folder moves become folder-tag changes.
        const localById = new Map(local.notes.map((n) => [n.id, n]));
        const localImageIds = new Set(referencedImageIds(local.notes));
        const imageFiles = new Map((await listChildren(folders.imagesDirId)).map((f) => [f.name, f.id]));

        const discovered = await discoverNoteFiles(folders);
        const discoveredByFileId = new Map(discovered.map((d) => [d.fileId, d] as const));

        // Resolve each index entry's current location: by recorded file ID
        // first, then (for entries written before file IDs were recorded)
        // by file name at the notes/ root.
        const locationByNoteId = new Map<string, DiscoveredNoteFile>();
        const claimedFileIds = new Set<string>();
        for (const [id, entry] of Object.entries(index.notes)) {
            let loc = entry.fileId ? discoveredByFileId.get(entry.fileId) : undefined;
            if (!loc) {
                loc = discovered.find(
                    (d) => d.atNotesRoot && d.name === noteFileName(id) && !claimedFileIds.has(d.fileId)
                );
            }
            if (loc) {
                locationByNoteId.set(id, loc);
                claimedFileIds.add(loc.fileId);
            }
        }
        const adoptedFiles = discovered.filter((d) => !claimedFileIds.has(d.fileId));
        // Index entries whose file discovery cannot find anywhere: not a
        // deletion (only tombstones delete) — the note is kept and its file
        // is recreated at the notes/ root by the upload step below.
        const missingRemoteIds = new Set(
            Object.keys(index.notes).filter((id) => !locationByNoteId.has(id))
        );
        if (missingRemoteIds.size > 0) {
            console.warn(
                `[Google Drive Per-Note Sync] ${missingRemoteIds.size} indexed note file(s) not found in Drive; they will be re-uploaded`
            );
        }

        const folderTagsChanged = (id: string): boolean => {
            const loc = locationByNoteId.get(id);
            if (!loc) return false;
            const { added, removed } = diffFolderTags(index.notes[id].folderTags ?? [], folderTagsForPath(loc.segments));
            return added.length > 0 || removed.length > 0;
        };

        const { toDownload } = diffPerNoteIndex(index, local.notes);
        const downloadIds = new Set([...toDownload, ...Object.keys(index.notes).filter(folderTagsChanged)]);

        const downloadedById = new Map<string, Note>();
        await inBatches(Array.from(downloadIds), async (id) => {
            const loc = locationByNoteId.get(id);
            if (!loc) return;
            const note = await downloadRemoteNote(loc.fileId, imageFiles, localImageIds);
            if (note) downloadedById.set(id, note);
        });

        // Adopt files the index doesn't know (e.g. a note file the user
        // copied into a Drive folder): download, parse, apply folder tags.
        const adoptedLocByNoteId = new Map<string, DiscoveredNoteFile>();
        await inBatches(adoptedFiles, async (file) => {
            const note = await downloadRemoteNote(file.fileId, imageFiles, localImageIds);
            if (!note) return;
            downloadedById.set(note.id, {
                ...note,
                tags: applyFolderTags(note.tags ?? [], [], folderTagsForPath(file.segments)),
            });
            adoptedLocByNoteId.set(note.id, file);
            console.log(`[Google Drive Per-Note Sync] Adopted note file ${file.name} found in Drive at "${file.segments.join("/")}"`);
        });

        // Remote state for the merge: downloaded notes (with folder tags
        // applied from their Drive location), plus the local copy for ids
        // the index says are unchanged (identical by hash) — folder tags
        // applied there too, so a pure Drive move still lands.
        const withFolderTags = (note: Note, id: string): Note => {
            const loc = locationByNoteId.get(id) ?? adoptedLocByNoteId.get(id);
            if (!loc) return note;
            const tags = applyFolderTags(note.tags ?? [], index.notes[id]?.folderTags ?? [], folderTagsForPath(loc.segments));
            return tags === note.tags ? note : { ...note, tags };
        };
        const remoteNotes: Note[] = [];
        for (const id of Object.keys(index.notes)) {
            const downloaded = downloadedById.get(id);
            if (downloaded) remoteNotes.push(withFolderTags(downloaded, id));
            else {
                const localCopy = localById.get(id);
                if (localCopy && hashNoteContent(localCopy) === index.notes[id].hash) {
                    remoteNotes.push(withFolderTags(localCopy, id));
                }
            }
        }
        for (const [id, note] of downloadedById) {
            if (!(id in index.notes)) remoteNotes.push(note);
        }
        const remote: SyncData = {
            notes: remoteNotes,
            customTags: index.customTags,
            tombstones: index.tombstones,
            tombstonesPrunedBefore: index.tombstonesPrunedBefore,
            tagChanges: index.tagChanges,
        };

        // Conflict rule: keep both. A note changed on BOTH sides since the
        // index (base) was written gets its older copy preserved as a new
        // conflict-copy note before the merge picks the newest as main.
        const conflictCopies: Note[] = [];
        for (const [id, remoteNote] of downloadedById) {
            const localNote = localById.get(id);
            const base = index.notes[id];
            if (!localNote || !base) continue;
            const localHash = hashNoteContent(localNote);
            const remoteHash = hashNoteContent(remoteNote);
            if (localHash !== base.hash && remoteHash !== base.hash && localHash !== remoteHash) {
                const older = localNote.updatedAt <= remoteNote.updatedAt ? localNote : remoteNote;
                conflictCopies.push({
                    ...older,
                    id: `${older.id}-conflict-${older.updatedAt}`,
                    title: `${older.title} (conflict copy)`,
                    updatedAt: Date.now(),
                });
                console.log(`[Google Drive Per-Note Sync] Note ${id} changed on both sides; keeping the older copy as a conflict copy`);
            }
        }

        const merged = mergeSyncData({
            local: { ...local, notes: [...local.notes, ...conflictCopies] },
            remote,
            lastSyncStartedAt,
            now: Date.now(),
            logTag: "[Google Drive Per-Note Sync]",
        });

        // Folder tags are authoritative from Drive location: enforce them on
        // the merged notes too (a locally-edited winner of a merge must
        // still carry the tags of the folder its file lives in), and build
        // the locations map for the new index from actual discovery.
        const locations = new Map<string, PerNoteLocation>();
        merged.notes = merged.notes.map((note) => {
            const loc = locationByNoteId.get(note.id) ?? adoptedLocByNoteId.get(note.id);
            if (!loc) return note;
            locations.set(note.id, {
                fileId: loc.fileId,
                path: loc.segments.join("/"),
                folderTags: folderTagsForPath(loc.segments),
            });
            return withFolderTags(note, note.id);
        });

        // Upload only notes that differ from the index (uploadPerNoteState
        // also skips image blobs Drive already holds), plus notes whose
        // Drive file is missing, then verify. Known file IDs are passed so
        // updates PATCH the file in its current Drive folder.
        const noteFileIds = new Map(
            Array.from(locations.entries()).filter(([, l]) => l.fileId).map(([id, l]) => [id, l.fileId!] as const)
        );
        const changedNotes = merged.notes.filter(
            (n) => index.notes[n.id]?.hash !== hashNoteContent(n) || missingRemoteIds.has(n.id)
        );
        if (changedNotes.length > 0) {
            await uploadPerNoteState(folders, { ...merged, notes: changedNotes }, { noteFileIds, imageFiles });
        }

        // Best-effort removal of note files for tombstoned notes, by the
        // file ID discovery actually found (moved files included).
        const mergedIds = new Set(merged.notes.map((n) => n.id));
        await inBatches(
            merged.tombstones.filter((t) => !mergedIds.has(t.id)),
            async (t) => {
                const fileId = locationByNoteId.get(t.id)?.fileId ?? noteFileIds.get(t.id);
                if (fileId) await deleteFileQuietly(fileId);
            }
        );

        // Fill in file IDs for notes newly created at the notes/ root by
        // this sync, so the index reflects where every file actually is.
        const afterDiscovery = await discoverNoteFiles(folders);
        for (const [id, file] of locationsFromDiscovery(afterDiscovery, merged.notes)) {
            if (!locations.has(id)) locations.set(id, file);
        }

        const imageCount = referencedImageIds(merged.notes).length;
        await writeIndex(folders, buildPerNoteIndex(merged, Date.now(), imageCount, undefined, locations), indexFileId);
        return merged;
    });
};
