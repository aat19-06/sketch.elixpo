/**
 * Browser-local scene storage for the autosave buffer.
 *
 * Primary store: IndexedDB (no 5 MB quota, async, body stored uncompressed
 * so there is no LZ pass on the main thread). Inline image data URLs are
 * stored once per content hash.
 *
 * localStorage still owns the *pointer* `lixsketch-autosave-<sessionId>`:
 *   - `idb:<savedAt>:<bytes>`  → newest copy is in IndexedDB
 *   - `lzs:…` or raw JSON      → newest copy is this localStorage body
 *                                (legacy entries, template instantiation,
 *                                private-mode fallback, unload flush)
 * Removing the key (workspace delete / new workspace) therefore still
 * discards the local scene, and `hasLocalSavedWorkspace()` keeps working.
 */
import LZString from 'lz-string'
import {
  IDB_MARKER_PREFIX,
  comparableSceneJSON,
  createAsyncSceneStore,
  createLocalSceneStore,
  hashString,
} from '@elixpo/lixsketch/src/core/ScenePersistence.js'
import { createIndexedDbSceneKV } from './indexedDbSceneKV'
import { removeSyncedScenes } from '@/utils/localSceneSync'

const ASSET_PREFIX = 'lixsketch-asset-'
const FALLBACK_HEAD_PREFIX = 'lixsketch-sync-head:'
const FALLBACK_ITEM_PREFIX = 'lixsketch-sync-item:'

let _syncStore = null
let _asyncStore = null
let _asyncUnavailable = false

const encodedSceneKey = (key) => encodeURIComponent(key)
const fallbackHeadKey = (key) => `${FALLBACK_HEAD_PREFIX}${encodedSceneKey(key)}`
const fallbackItemKey = (key, id) => `${FALLBACK_ITEM_PREFIX}${encodedSceneKey(key)}:${id}`

function currentFallbackId(key) {
  try { return localStorage.getItem(fallbackHeadKey(key)) } catch { return null }
}

function saveFallbackSnapshot(key, raw) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const previousId = currentFallbackId(key)
  const previous = localStorage.getItem(key)
  const previousFingerprint = previous == null ? null : `${previous.length}:${hashString(previous)}`
  localStorage.setItem(fallbackItemKey(key, id), JSON.stringify({ raw, previousFingerprint }))
  localStorage.setItem(fallbackHeadKey(key), id)
  if (previousId) localStorage.removeItem(fallbackItemKey(key, previousId))
  return id
}

function readFallbackSnapshot(key, id = currentFallbackId(key)) {
  if (!id) return null
  try {
    const value = localStorage.getItem(fallbackItemKey(key, id))
    if (value == null) return null
    try {
      const snapshot = JSON.parse(value)
      if (typeof snapshot?.raw === 'string') return snapshot
    } catch {}
    return { raw: value, previousFingerprint: null }
  } catch { return null }
}

function getSyncStore() {
  if (!_syncStore) {
    const storage = {
      getItem: (key) => localStorage.getItem(key),
      setItem: (key, value) => {
        if (key === 'lixsketch-autosave'
          || (key.startsWith('lixsketch-autosave-') && !key.startsWith('lixsketch-autosave-meta'))) {
          saveFallbackSnapshot(key, value)
        }
        localStorage.setItem(key, value)
      },
      removeItem: (key) => localStorage.removeItem(key),
      key: (index) => localStorage.key(index),
      get length() { return localStorage.length },
    }
    _syncStore = createLocalSceneStore({
      storage,
      compress: LZString.compressToUTF16,
      decompress: LZString.decompressFromUTF16,
      assetPrefix: ASSET_PREFIX,
    })
  }
  return _syncStore
}

function getAsyncStore() {
  if (_asyncUnavailable) return null
  if (!_asyncStore) {
    const kv = typeof indexedDB === 'undefined' ? null : createIndexedDbSceneKV()
    if (!kv) { _asyncUnavailable = true; return null }
    _asyncStore = createAsyncSceneStore({ kv })
  }
  return _asyncStore
}

function isQuotaError(err) {
  return err && (err.name === 'QuotaExceededError' || err.code === 22)
}

function setPointer(key, value) {
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

/**
 * Async save (normal autosave path). Returns { skipped, json, via }.
 * `json` must be JSON.stringify(scene) when supplied.
 */
export async function saveSceneLocal(key, scene, json = JSON.stringify(scene)) {
  const asyncStore = getAsyncStore()
  let heldRevision
  if (asyncStore) {
    const pointer = localStorage.getItem(key)
    let fallbackId = currentFallbackId(key)
    // If the pointer is not ours (legacy body, or removed), we must write
    // even when the in-memory snapshot matches.
    if (!pointer || !pointer.startsWith(IDB_MARKER_PREFIX)) {
      asyncStore.forget(key)
      if (pointer) {
        try { fallbackId = saveFallbackSnapshot(key, pointer) } catch {
          // Leave the old pointer intact when there is no room to protect it.
          return saveSceneLocalSync(key, scene, json)
        }
      }
    }
    try {
      const result = await asyncStore.write(key, scene, json, {
        holdForPublication: true,
        acknowledgedFallbackId: fallbackId,
      })
      if (!result.skipped && result.revision !== undefined) heldRevision = result.revision
      if (!result.skipped && !result.stale) {
        // A synchronous unload flush in another tab can update this shared
        // pointer while the IndexedDB write is in flight. Do not replace it
        // with a pointer to the older async snapshot.
        const currentPointer = localStorage.getItem(key)
        if (currentPointer !== pointer) {
          if (!currentPointer?.startsWith(IDB_MARKER_PREFIX) || currentFallbackId(key) !== fallbackId) {
            await asyncStore.finishWrite(key, result.revision)
            heldRevision = undefined
            return { ...result, stale: true, via: 'indexeddb' }
          }
          const currentRecord = await asyncStore.read(key)
          if (currentRecord?.revision !== result.revision) {
            await asyncStore.finishWrite(key, result.revision)
            heldRevision = undefined
            return { ...result, stale: true, via: 'indexeddb' }
          }
        } else if (!setPointer(key, `${IDB_MARKER_PREFIX}${result.savedAt}:${result.bytes}`)) {
          throw new Error('IndexedDB scene committed, but its localStorage pointer could not be saved')
        }
        const racedFallbackId = currentFallbackId(key)
        await asyncStore.finishWrite(key, result.revision, { published: true })
        heldRevision = undefined
        if (fallbackId && fallbackId === racedFallbackId) localStorage.removeItem(fallbackItemKey(key, fallbackId))
        if (racedFallbackId !== fallbackId) return { ...result, stale: true, via: 'indexeddb' }
      } else if (!result.skipped && result.revision !== undefined) {
        await asyncStore.finishWrite(key, result.revision)
        heldRevision = undefined
      }
      return { ...result, via: 'indexeddb' }
    } catch (err) {
      if (heldRevision !== undefined) {
        try { await asyncStore.finishWrite(key, heldRevision) } catch {}
      }
      console.warn('[AutoSave] IndexedDB write failed, using localStorage:', err)
      _asyncUnavailable = true
    }
  }
  return saveSceneLocalSync(key, scene, json)
}

/**
 * Synchronous save — used on pagehide/beforeunload (an async IndexedDB
 * write may never commit there) and when IndexedDB is unavailable.
 */
export function saveSceneLocalSync(key, scene, json = JSON.stringify(scene)) {
  const asyncStore = _asyncStore
  const pointer = localStorage.getItem(key)
  if (asyncStore && pointer?.startsWith(IDB_MARKER_PREFIX)
    && !asyncStore.hasPendingWrite(key)
    && asyncStore.lastJSON(key) === comparableSceneJSON(json)) {
    return { skipped: true, json, via: 'indexeddb' }
  }
  // Any in-flight IndexedDB write is now older than this body; stop it from
  // re-pointing the key at IndexedDB when it completes.
  asyncStore?.bumpGeneration()
  asyncStore?.forget(key)
  const store = getSyncStore()
  if (!pointer || pointer.startsWith(IDB_MARKER_PREFIX)) store.forget(key)
  try {
    return { ...store.write(key, scene, json), via: 'localStorage' }
  } catch (err) {
    if (!isQuotaError(err)) throw err
    // Last resort: drop other sessions' synced buffers and retry once.
    removeSyncedScenes(key.slice('lixsketch-autosave-'.length))
    store.forget(key)
    return { ...store.write(key, scene, json), via: 'localStorage' }
  }
}

/** Read the newest local copy. Resolves { scene, savedAt, source } or null. */
export async function readSceneLocal(key) {
  let pointer
  try { pointer = localStorage.getItem(key) } catch { return null }
  if (!pointer) return null
  const readSyncPointer = (raw) => {
    const fallbackId = currentFallbackId(key)
    if (fallbackId) {
      const snapshot = readFallbackSnapshot(key, fallbackId)
      const fingerprint = `${raw.length}:${hashString(raw)}`
      if (snapshot && (raw === snapshot.raw || fingerprint === snapshot.previousFingerprint)) {
        const scene = getSyncStore().readRaw(snapshot.raw)
        if (scene) return { scene, savedAt: 0, source: 'localStorage-fallback' }
      }
    }
    const scene = getSyncStore().readRaw(raw)
    return scene ? { scene, savedAt: 0, source: 'localStorage' } : null
  }
  if (!pointer.startsWith(IDB_MARKER_PREFIX)) return readSyncPointer(pointer)

  const asyncStore = getAsyncStore()
  if (!asyncStore) return null
  try {
    const record = await asyncStore.read(key)
    const latestPointer = localStorage.getItem(key)
    if (!latestPointer) return null
    if (!latestPointer.startsWith(IDB_MARKER_PREFIX)) return readSyncPointer(latestPointer)
    const fallbackId = currentFallbackId(key)
    if (fallbackId && record?.acknowledgedFallbackId !== fallbackId) {
      const fallback = getSyncStore().readRaw(readFallbackSnapshot(key, fallbackId)?.raw)
      if (fallback) return { scene: fallback, savedAt: 0, source: 'localStorage-fallback' }
    }
    if (!record) return null
    asyncStore.remember(key, JSON.stringify(record.scene), record.revision)
    return { scene: record.scene, savedAt: record.savedAt, source: 'indexeddb' }
  } catch (err) {
    console.warn('[AutoSave] IndexedDB read failed:', err)
    return null
  }
}

/** Approximate stored size for the properties modal. */
export function localSceneBytes(key) {
  try {
    const pointer = localStorage.getItem(key)
    if (!pointer) return 0
    if (pointer.startsWith(IDB_MARKER_PREFIX)) {
      const bytes = Number(pointer.slice(IDB_MARKER_PREFIX.length).split(':')[1])
      return Number.isFinite(bytes) ? bytes : 0
    }
    return pointer.length * 2
  } catch {
    return 0
  }
}

/**
 * Garbage-collect local storage: IndexedDB scenes whose localStorage
 * pointer is gone, and assets no surviving scene references.
 */
export async function gcLocalScenes() {
  const idbKeys = []
  const syncKeys = []
  const fallbackRawValues = []
  const fallbackItemsToKeep = new Set()
  const fallbackHeadsToRemove = []
  let hasSyncAssets = false
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k) continue
      if (k.startsWith(ASSET_PREFIX)) { hasSyncAssets = true; continue }
      if (k.startsWith(FALLBACK_HEAD_PREFIX)) {
        const value = localStorage.getItem(k)
        if (value) {
          const sceneKey = decodeURIComponent(k.slice(FALLBACK_HEAD_PREFIX.length))
          if (localStorage.getItem(sceneKey) == null) fallbackHeadsToRemove.push(k)
          else fallbackItemsToKeep.add(fallbackItemKey(sceneKey, value))
        }
        continue
      }
      if (!k.startsWith('lixsketch-autosave-') || k.startsWith('lixsketch-autosave-meta')) continue
      const value = localStorage.getItem(k)
      if (value?.startsWith(IDB_MARKER_PREFIX)) idbKeys.push(k)
      else if (value) syncKeys.push(k)
    }
    fallbackHeadsToRemove.forEach((key) => localStorage.removeItem(key))
    const storageKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(Boolean)
    for (const k of storageKeys) {
      if (!k.startsWith(FALLBACK_ITEM_PREFIX)) continue
      const value = localStorage.getItem(k)
      if (fallbackItemsToKeep.has(k)) {
        try { fallbackRawValues.push(JSON.parse(value).raw) } catch { fallbackRawValues.push(value) }
      }
      else localStorage.removeItem(k)
    }
    if (hasSyncAssets) {
      const store = getSyncStore()
      store.gcAssets([
        ...syncKeys.map((k) => store.read(k)),
        ...fallbackRawValues.map((raw) => store.readRaw(raw)),
      ].filter(Boolean))
    }
  } catch {}
  const asyncStore = getAsyncStore()
  if (!asyncStore) return
  try { await asyncStore.gc(idbKeys) } catch {}
}
