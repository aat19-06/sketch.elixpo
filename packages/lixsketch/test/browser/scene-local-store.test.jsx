import { describe, expect, it, vi } from 'vitest'

import { createAsyncSceneStore } from '../../src/core/ScenePersistence.js'
import { createIndexedDbSceneKV } from '../../../../src/utils/indexedDbSceneKV.js'
import { gcLocalScenes, readSceneLocal, saveSceneLocal, saveSceneLocalSync } from '../../../../src/utils/sceneLocalStore.js'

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

  it('keeps a synchronous fallback readable if it races async pointer publication', async () => {
    const key = `lixsketch-autosave-issue-462-race-${crypto.randomUUID()}`
    const older = makeScene('async snapshot')
    const newer = makeScene('synchronous fallback')
    const originalSet = Storage.prototype.setItem
    let injected = false
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (storageKey, value) {
      if (storageKey === key && value.startsWith('idb:') && !injected) {
        injected = true
        saveSceneLocalSync(key, newer)
      }
      return originalSet.call(this, storageKey, value)
    })

    try {
      const result = await saveSceneLocal(key, older)
      expect(injected).toBe(true)
      expect(result.stale).toBe(true)
      expect(localStorage.getItem(key)).toMatch(/^idb:/)
      expect((await readSceneLocal(key)).scene).toEqual(newer)
    } finally {
      setSpy.mockRestore()
      localStorage.removeItem(key)
      const encodedKey = encodeURIComponent(key)
      for (const storageKey of Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(Boolean)) {
        if (storageKey.startsWith(`lixsketch-sync-head:${encodedKey}`)
          || storageKey.startsWith(`lixsketch-sync-item:${encodedKey}:`)) localStorage.removeItem(storageKey)
      }
      const cleanupKV = createIndexedDbSceneKV()
      try { await cleanupKV.delete(`scene:${key}`) } finally { cleanupKV.close() }
    }
  })

  it('protects a committed scene when GC uses a pointer snapshot captured before publication', async () => {
    const key = `lixsketch-autosave-issue-462-gc-${crypto.randomUUID()}`
    const scene = makeScene('scene with asset', [{
      type: 'image',
      href: `data:image/png;base64,${'g'.repeat(1500)}`,
    }])
    const originalSet = Storage.prototype.setItem
    let gcRun
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (storageKey, value) {
      if (storageKey === key && value.startsWith('idb:') && !gcRun) gcRun = gcLocalScenes()
      return originalSet.call(this, storageKey, value)
    })

    try {
      await saveSceneLocal(key, scene)
      await gcRun
      expect((await readSceneLocal(key)).scene).toEqual(scene)
    } finally {
      setSpy.mockRestore()
      localStorage.removeItem(key)
      const encodedKey = encodeURIComponent(key)
      for (const storageKey of Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(Boolean)) {
        if (storageKey.startsWith(`lixsketch-sync-head:${encodedKey}`)
          || storageKey.startsWith(`lixsketch-sync-item:${encodedKey}:`)) localStorage.removeItem(storageKey)
      }
      const cleanupKV = createIndexedDbSceneKV()
      try { await cleanupKV.delete(`scene:${key}`) } finally { cleanupKV.close() }
    }
  })

  it('falls back when an IDB pointer write fails and rejects if no local copy can be written', async () => {
    const key = `lixsketch-autosave-issue-462-pointer-error-${crypto.randomUUID()}`
    const scene = makeScene('recoverable fallback')
    const originalSet = Storage.prototype.setItem
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (storageKey, value) {
      if (storageKey === key && value.startsWith('idb:')) throw new DOMException('blocked pointer', 'QuotaExceededError')
      return originalSet.call(this, storageKey, value)
    })

    try {
      const result = await saveSceneLocal(key, scene)
      expect(result.via).toBe('localStorage')
      expect((await readSceneLocal(key)).scene).toEqual(scene)
    } finally {
      setSpy.mockRestore()
      localStorage.removeItem(key)
      const encodedKey = encodeURIComponent(key)
      for (const storageKey of Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(Boolean)) {
        if (storageKey.startsWith(`lixsketch-sync-head:${encodedKey}`)
          || storageKey.startsWith(`lixsketch-sync-item:${encodedKey}:`)) localStorage.removeItem(storageKey)
      }
      const cleanupKV = createIndexedDbSceneKV()
      try { await cleanupKV.delete(`scene:${key}`) } finally { cleanupKV.close() }
    }

    const blockedKey = `lixsketch-autosave-issue-462-no-pointer-${crypto.randomUUID()}`
    const blockedSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (storageKey, value) {
      if (storageKey.includes(encodeURIComponent(blockedKey)) || storageKey === blockedKey) {
        throw new DOMException('storage unavailable', 'QuotaExceededError')
      }
      return originalSet.call(this, storageKey, value)
    })
    try {
      await expect(saveSceneLocal(blockedKey, makeScene('not recoverable'))).rejects.toThrow()
      expect(await readSceneLocal(blockedKey)).toBeNull()
    } finally {
      blockedSpy.mockRestore()
      localStorage.removeItem(blockedKey)
    }
  })
})
