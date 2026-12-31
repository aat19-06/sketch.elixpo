import { describe, expect, it } from 'vitest'

import { createAsyncSceneStore } from '../../src/core/ScenePersistence.js'
import { createIndexedDbSceneKV } from '../../../../src/utils/indexedDbSceneKV.js'
import { readSceneLocal, saveSceneLocal } from '../../../../src/utils/sceneLocalStore.js'

function makeScene(name, shapes = []) {
  return { format: 'lixsketch', version: 1, sessionID: name, name, shapes }
}

describe('IndexedDB scene persistence ordering', () => {
  it('keeps a newer scene when separate stores share the same database', async () => {
    const dbName = `lixsketch-issue-462-${crypto.randomUUID()}`
    const olderKV = createIndexedDbSceneKV({ dbName })
    const newerKV = createIndexedDbSceneKV({ dbName })
    const originalGet = olderKV.get.bind(olderKV)
    let releaseAssetLookup
    let notifyAssetLookupStarted
    const assetLookupStarted = new Promise((resolve) => { notifyAssetLookupStarted = resolve })
    const delayedAssetLookup = new Promise((resolve) => { releaseAssetLookup = resolve })
    let delayed = false
    olderKV.get = async (key) => {
      if (key.startsWith('asset:') && !delayed) {
        delayed = true
        notifyAssetLookupStarted()
        await delayedAssetLookup
      }
      return originalGet(key)
    }
    const olderStore = createAsyncSceneStore({ kv: olderKV })
    const newerStore = createAsyncSceneStore({ kv: newerKV })
    const older = makeScene('older', [{
      type: 'image',
      href: `data:image/png;base64,${'x'.repeat(1500)}`,
    }])
    const newer = makeScene('newer')

    try {
      const olderWrite = olderStore.write('shared', older)
      await assetLookupStarted
      const newerResult = await newerStore.write('shared', newer)
      expect(newerResult.stale).toBe(false)

      releaseAssetLookup()
      const olderResult = await olderWrite
      expect(olderResult.stale).toBe(true)
      expect((await newerStore.read('shared')).scene).toEqual(newer)
    } finally {
      releaseAssetLookup()
      olderKV.close()
      newerKV.close()
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(dbName)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(new Error('IndexedDB cleanup was blocked'))
      })
    }
  })

  it('sets usable local pointers for successful writes to different keys', async () => {
    const suffix = crypto.randomUUID()
    const firstKey = `lixsketch-autosave-issue-462-a-${suffix}`
    const secondKey = `lixsketch-autosave-issue-462-b-${suffix}`
    const first = makeScene('first')
    const second = makeScene('second')

    try {
      const [firstResult, secondResult] = await Promise.all([
        saveSceneLocal(firstKey, first),
        saveSceneLocal(secondKey, second),
      ])

      expect(firstResult.stale).toBe(false)
      expect(secondResult.stale).toBe(false)
      expect(localStorage.getItem(firstKey)).toMatch(/^idb:/)
      expect(localStorage.getItem(secondKey)).toMatch(/^idb:/)
      expect((await readSceneLocal(firstKey)).scene).toEqual(first)
      expect((await readSceneLocal(secondKey)).scene).toEqual(second)
    } finally {
      localStorage.removeItem(firstKey)
      localStorage.removeItem(secondKey)
      const cleanupKV = createIndexedDbSceneKV()
      try {
        await cleanupKV.delete(`scene:${firstKey}`)
        await cleanupKV.delete(`scene:${secondKey}`)
      } finally {
        cleanupKV.close()
      }
    }
  })
})
