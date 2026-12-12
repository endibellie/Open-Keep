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
    migratedFromLegacy?: boolean
): PerNoteIndex => {
    const notes: Record<string, PerNoteIndexEntry> = {};
    for (const note of data.notes) {
        notes[note.id] = { title: note.title, updatedAt: note.updatedAt, hash: hashNoteContent(note) };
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
            notes: parsed.notes as Record<string, PerNoteIndexEntry>,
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
            `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name),nextPageToken&pageSize=1000${page}`,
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
    existing?: { noteFiles?: Map<string, string>; imageFiles?: Map<string, string> }
): Promise<number> => {
    await inBatches(data.notes, async (note) => {
        const name = noteFileName(note.id);
        // Pass the existing file id when there is one: uploadFileContent
        // PATCHes it instead of creating a duplicate file.
        await uploadFileContent(name, "application/json", folders.notesDirId, serializeNoteFile(note), existing?.noteFiles?.get(name) ?? null);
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

    // Verification (notes in = notes out, images in = images out).
    const noteFiles = new Set((await listChildren(folders.notesDirId)).map((f) => f.name));
    const missingNotes = data.notes.filter((n) => !noteFiles.has(noteFileName(n.id)));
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
            await writeIndex(folders, buildPerNoteIndex(local, Date.now(), imageCount), indexFileId);
            return takeSide(local);
        }

        const index = indexFileId ? parsePerNoteIndex(await downloadTextFile(indexFileId)) : null;

        if (forceResolution === "cloud") {
            if (!index) {
                return takeSide(legacyFileId ? await downloadLegacyNotes(legacyFileId) : emptySyncData());
            }
            const noteFiles = new Map((await listChildren(folders.notesDirId)).map((f) => [f.name, f.id]));
            const imageFiles = new Map((await listChildren(folders.imagesDirId)).map((f) => [f.name, f.id]));
            const remoteNotes: Note[] = [];
            await inBatches(Object.keys(index.notes), async (id) => {
                const fileId = noteFiles.get(noteFileName(id));
                if (!fileId) return;
                const note = await downloadRemoteNote(fileId, imageFiles, new Set());
                if (note) remoteNotes.push(note);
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
            await writeIndex(folders, buildPerNoteIndex(merged, Date.now(), imageCount, legacyFileId !== null), indexFileId);
            console.log(
                `[Google Drive Per-Note Sync] Migration complete: ${merged.notes.length} notes, ${imageCount} images. Legacy ${NOTES_FILE_NAME} left untouched as backup.`
            );
            return merged;
        }

        // --- Steady state: diff against the index, transfer only changes.
        const localById = new Map(local.notes.map((n) => [n.id, n]));
        const localImageIds = new Set(referencedImageIds(local.notes));
        const { toDownload } = diffPerNoteIndex(index, local.notes);

        const noteFiles = new Map((await listChildren(folders.notesDirId)).map((f) => [f.name, f.id]));
        const imageFiles = new Map((await listChildren(folders.imagesDirId)).map((f) => [f.name, f.id]));

        const downloadedById = new Map<string, Note>();
        await inBatches(toDownload, async (id) => {
            const fileId = noteFiles.get(noteFileName(id));
            if (!fileId) return;
            const note = await downloadRemoteNote(fileId, imageFiles, localImageIds);
            if (note) downloadedById.set(id, note);
        });

        // Remote state for the merge: downloaded notes, plus the local copy
        // for ids the index says are unchanged (identical by hash).
        const remoteNotes: Note[] = [];
        for (const id of Object.keys(index.notes)) {
            const downloaded = downloadedById.get(id);
            if (downloaded) remoteNotes.push(downloaded);
            else {
                const localCopy = localById.get(id);
                if (localCopy && hashNoteContent(localCopy) === index.notes[id].hash) remoteNotes.push(localCopy);
            }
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

        // Upload only notes that differ from the index (uploadPerNoteState
        // also skips image blobs Drive already holds), then verify.
        const changedNotes = merged.notes.filter((n) => index.notes[n.id]?.hash !== hashNoteContent(n));
        if (changedNotes.length > 0) {
            await uploadPerNoteState(folders, { ...merged, notes: changedNotes }, { noteFiles, imageFiles });
        }

        // Best-effort removal of note files for tombstoned notes.
        const mergedIds = new Set(merged.notes.map((n) => n.id));
        await inBatches(
            merged.tombstones.filter((t) => !mergedIds.has(t.id)),
            async (t) => {
                const fileId = noteFiles.get(noteFileName(t.id));
                if (fileId) await deleteFileQuietly(fileId);
            }
        );

        const imageCount = referencedImageIds(merged.notes).length;
        await writeIndex(folders, buildPerNoteIndex(merged, Date.now(), imageCount), indexFileId);
        return merged;
    });
};
