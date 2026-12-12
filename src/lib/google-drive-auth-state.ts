// Copyright (c) 2026. Licensed under AGPLv3.

/** Shared auth state across hook instances to prevent concurrent Google sign-in loops. */
let ensureTokenPromise: Promise<string> | null = null;
let scopeBlockedUntil = 0;

const SCOPE_BLOCK_MS = 60_000;

export const isGoogleDriveAuthBusy = (): boolean => ensureTokenPromise !== null;

export const isGoogleDriveScopeBlocked = (): boolean => Date.now() < scopeBlockedUntil;

export const blockGoogleDriveScopeAuth = (): void => {
    scopeBlockedUntil = Date.now() + SCOPE_BLOCK_MS;
};

export const clearGoogleDriveScopeBlock = (): void => {
    scopeBlockedUntil = 0;
};

/**
 * Upper bound on one token-ensure run. The underlying sign-in promise can
 * never settle if its Android activity result is lost (the plugin only
 * settles its PluginCall from that round-trip); without a timeout the
 * singleton below then stays non-null forever, isGoogleDriveAuthBusy()
 * stays true, and every later sync queues behind a dead promise until the
 * app process is restarted. The race converts that wedge into a
 * recoverable "timed out" error: .finally clears the singleton either way.
 * The underlying task may still complete in the background afterwards;
 * its result is simply discarded, and the next ensure starts fresh.
 */
const ENSURE_TIMEOUT_MS = 90_000;

export const runGoogleDriveTokenEnsure = (task: () => Promise<string>): Promise<string> => {
    if (ensureTokenPromise) {
        return ensureTokenPromise;
    }

    ensureTokenPromise = Promise.race([
        task(),
        new Promise<string>((_, reject) =>
            setTimeout(
                () => reject(new Error("Google sign-in timed out — please try again")),
                ENSURE_TIMEOUT_MS
            )
        ),
    ]).finally(() => {
        ensureTokenPromise = null;
    });

    return ensureTokenPromise;
};
