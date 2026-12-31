import { collectAssetRefs } from '@elixpo/lixsketch/src/core/ScenePersistence.js'

const DEFAULT_DB_NAME = 'lixsketch-local'
const STORE_NAME = 'kv'
const REVISION_PREFIX = 'scene-revision:'
const COMMITTED_PREFIX = 'scene-committed:'
const PENDING_PREFIX = 'scene-pending:'
const PENDING_WRITE_TTL_MS = 60 * 60 * 1000
const pendingKey = (key, revision) => `${PENDING_PREFIX}${encodeURIComponent(key)}:${revision}`

/**
 * IndexedDB adapter for local scene persistence. Scene revisions live beside
 * scene and asset records so token reservation and conditional commits can be
 * coordinated by IndexedDB transactions across tabs.
 */
export function createIndexedDbSceneKV({ dbName = DEFAULT_DB_NAME } = {}) {
  let dbPromise = null
  let databaseConnection = null

  const db = () => {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName, 1)
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(STORE_NAME)) {
            request.result.createObjectStore(STORE_NAME)
          }
        }
        request.onsuccess = () => {
          databaseConnection = request.result
          resolve(databaseConnection)
        }
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(new Error('IndexedDB open blocked'))
      })
    }
    return dbPromise
  }

  const transact = async (action) => {
    const database = await db()
    return new Promise((resolve, reject) => {
      const tx = database.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      let result
      let hasResult = false
      const setResult = (value) => { result = value; hasResult = true }
      tx.oncomplete = () => resolve(hasResult ? result : undefined)
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
      try {
        action(store, setResult)
      } catch (error) {
        try { tx.abort() } catch {}
        reject(error)
      }
    })
  }

  return {
    async get(key) {
      const database = await db()
      return new Promise((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).get(key)
        tx.oncomplete = () => resolve(request.result)
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
      })
    },
    async set(key, value) {
      await transact((store) => { store.put(value, key) })
    },
    async delete(key) {
      await transact((store) => { store.delete(key) })
    },
    async keys() {
      const database = await db()
      return new Promise((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).getAllKeys()
        tx.oncomplete = () => resolve(request.result || [])
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
      })
    },
    async getSceneRevision(key) {
      const database = await db()
      return new Promise((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).get(`${REVISION_PREFIX}${key}`)
        tx.oncomplete = () => resolve(request.result)
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
      })
    },
    async reserveSceneRevision(key) {
      return transact((store, setResult) => {
        const revisionKey = `${REVISION_PREFIX}${key}`
        const request = store.get(revisionKey)
        request.onsuccess = () => {
          const current = Number.isSafeInteger(request.result) ? request.result : 0
          const revision = current + 1
          store.put(revision, revisionKey)
          store.put({ key, revision, updatedAt: Date.now(), state: 'preparing' }, pendingKey(key, revision))
          setResult(revision)
        }
      })
    },
    async commitSceneIfCurrent(key, revision, record, assets, shouldCommit = () => true) {
      return transact((store, setResult) => {
        const committedKey = `${COMMITTED_PREFIX}${key}`
        const request = store.get(committedKey)
        request.onsuccess = () => {
          if (!shouldCommit() || (request.result || 0) >= revision) {
            setResult(false)
            return
          }
          const assetEntries = Array.from(assets.entries())
          const existingAssets = new Map()
          let remaining = assetEntries.length
          const finalize = () => {
            if (!shouldCommit()) { setResult(false); return }
            for (const [id, value] of assetEntries) {
              if (existingAssets.get(id) == null) store.put(value, `asset:${id}`)
            }
            store.put({ ...record, revision }, `scene:${key}`)
            store.put(revision, committedKey)
            store.put({ key, revision, state: 'committed', updatedAt: Date.now() }, pendingKey(key, revision))
            setResult(true)
          }
          if (remaining === 0) { finalize(); return }
          for (const [id] of assetEntries) {
            const assetRequest = store.get(`asset:${id}`)
            assetRequest.onsuccess = () => {
              existingAssets.set(id, assetRequest.result)
              remaining -= 1
              if (remaining === 0) finalize()
            }
          }
        }
      })
    },
    async removeSceneIfCurrent(key, revision) {
      return transact((store, setResult) => {
        const committedKey = `${COMMITTED_PREFIX}${key}`
        const request = store.get(committedKey)
        request.onsuccess = () => {
          if ((request.result || 0) >= revision) {
            setResult(false)
            return
          }
          store.delete(`scene:${key}`)
          store.put(revision, committedKey)
          setResult(true)
        }
      })
    },
    async finishSceneRevision(key, revision, { published = false } = {}) {
      await transact((store) => {
        const markerKey = pendingKey(key, revision)
        if (published) store.put({ key, revision, state: 'published', updatedAt: Date.now() }, markerKey)
        else store.delete(markerKey)
      })
    },
    async gcSceneAssets(keepKeys = []) {
      return transact((store, setResult) => {
        const keep = new Set(keepKeys.map((key) => `scene:${key}`))
        const referenced = new Set()
        const scenesToDelete = []
        const assetKeys = []
        const pendingScenes = new Set()
        const expiredPendingKeys = []
        const publishedPendingKeys = []
        let removed = 0
        const request = store.openCursor()
        request.onsuccess = () => {
          const cursor = request.result
          if (cursor) {
            const key = cursor.key
            if (typeof key === 'string' && key.startsWith('scene:')) {
              if (keep.has(key) || pendingScenes.has(key)) {
                try {
                  for (const id of collectAssetRefs(JSON.parse(cursor.value.json))) referenced.add(id)
                } catch {}
              } else scenesToDelete.push(key)
            } else if (typeof key === 'string' && key.startsWith(PENDING_PREFIX)) {
              const pending = cursor.value
              if (pending && Date.now() - pending.updatedAt <= PENDING_WRITE_TTL_MS) {
                pendingScenes.add(`scene:${pending.key}`)
                if (pending.state === 'published') publishedPendingKeys.push(key)
              } else expiredPendingKeys.push(key)
            } else if (typeof key === 'string' && key.startsWith('asset:')) {
              assetKeys.push(key)
            }
            cursor.continue()
            return
          }
          for (const key of scenesToDelete) store.delete(key)
          for (const key of expiredPendingKeys) store.delete(key)
          for (const key of publishedPendingKeys) store.delete(key)
          for (const key of assetKeys) {
            if (!referenced.has(key.slice('asset:'.length))) {
              store.delete(key)
              removed += 1
            }
          }
          setResult(removed)
        }
      })
    },
    close() {
      databaseConnection?.close()
      databaseConnection = null
      dbPromise = null
    },
  }
}
