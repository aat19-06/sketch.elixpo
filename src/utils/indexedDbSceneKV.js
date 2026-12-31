import { collectAssetRefs } from '@elixpo/lixsketch/src/core/ScenePersistence.js'

const DEFAULT_DB_NAME = 'lixsketch-local'
const STORE_NAME = 'kv'
const REVISION_PREFIX = 'scene-revision:'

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
          setResult(revision)
        }
      })
    },
    async commitSceneIfCurrent(key, revision, record, assets) {
      return transact((store, setResult) => {
        const request = store.get(`${REVISION_PREFIX}${key}`)
        request.onsuccess = () => {
          if (request.result !== revision) {
            setResult(false)
            return
          }
          for (const [id, value] of assets) {
            const assetKey = `asset:${id}`
            const assetRequest = store.get(assetKey)
            assetRequest.onsuccess = () => {
              if (assetRequest.result == null) store.put(value, assetKey)
            }
          }
          store.put({ ...record, revision }, `scene:${key}`)
          setResult(true)
        }
      })
    },
    async removeSceneIfCurrent(key, revision) {
      return transact((store, setResult) => {
        const request = store.get(`${REVISION_PREFIX}${key}`)
        request.onsuccess = () => {
          if (request.result !== revision) {
            setResult(false)
            return
          }
          store.delete(`scene:${key}`)
          setResult(true)
        }
      })
    },
    async gcSceneAssets(keepKeys = []) {
      return transact((store, setResult) => {
        const keep = new Set(keepKeys.map((key) => `scene:${key}`))
        const referenced = new Set()
        const scenesToDelete = []
        const assetKeys = []
        let removed = 0
        const request = store.openCursor()
        request.onsuccess = () => {
          const cursor = request.result
          if (cursor) {
            const key = cursor.key
            if (typeof key === 'string' && key.startsWith('scene:')) {
              if (!keep.has(key)) {
                scenesToDelete.push(key)
              } else {
                try {
                  for (const id of collectAssetRefs(JSON.parse(cursor.value.json))) referenced.add(id)
                } catch {}
              }
            } else if (typeof key === 'string' && key.startsWith('asset:')) {
              assetKeys.push(key)
            }
            cursor.continue()
            return
          }
          for (const key of scenesToDelete) store.delete(key)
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
