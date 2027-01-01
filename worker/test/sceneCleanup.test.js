const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const path = require('node:path')
const test = require('node:test')

let cleanupModule
async function loadCleanupModule() {
  cleanupModule ||= await import('../src/sceneCleanup.ts')
  return cleanupModule
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createHarness(initialScenes, { failBatch = false, failBatchResult = false } = {}) {
  const scenes = [...initialScenes]
  const batches = []
  const kv = new Map()
  let shouldFailBatch = failBatch
  let shouldFailBatchResult = failBatchResult
  const env = {
    DB: {
      prepare(sql) {
        return {
          sql,
          values: [],
          bind(...values) {
            this.values = values
            return this
          },
          async all() {
            return { results: [...scenes] }
          },
        }
      },
      async batch(statements) {
        batches.push(statements.map(({ sql, values }) => ({ sql, values })))
        if (shouldFailBatch) {
          shouldFailBatch = false
          throw new Error('D1 batch failed')
        }
        if (shouldFailBatchResult) {
          shouldFailBatchResult = false
          return statements.map(() => ({ success: false }))
        }
        const sceneDelete = statements.find(({ sql }) => sql.includes('DELETE FROM scenes'))
        if (sceneDelete) {
          const index = scenes.findIndex(({ id }) => id === sceneDelete.values[0])
          if (index >= 0) scenes.splice(index, 1)
        }
        return statements.map(() => ({ success: true }))
      },
    },
    KV: {
      async get(key) {
        return kv.get(key) || null
      },
      async put(key, value) {
        kv.set(key, value)
      },
      async delete(key) {
        kv.delete(key)
      },
    },
    CLOUDINARY_KEY: 'test-key',
    CLOUDINARY_SECRET: 'test-secret',
  }
  const logger = { error() {}, log() {} }
  return { env, scenes, batches, kv, logger }
}

function successfulCloudinaryFetch() {
  return async (input, init) => {
    const url = new URL(input)
    if (url.pathname.includes('/resources/')) {
      return response({ deleted: { 'lixsketch/session-1/image': 'deleted' }, partial: false })
    }
    if (url.pathname.endsWith('/folders/search')) {
      return response({
        total_count: 1,
        folders: [{ path: 'lixsketch/session-1' }],
      })
    }
    return response({ deleted: ['lixsketch/session-1'] })
  }
}

test('successful Cloudinary deletion is followed by batched D1 cleanup', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  const calls = []
  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    calls.push({ url, init })
    const params = new URLSearchParams(init.body || '')
    if (url.pathname.includes('/resources/') && !params.has('next_cursor')) {
      return response({
        deleted: { 'lixsketch/session-1/image': 'deleted' },
        partial: true,
        next_cursor: 'cursor-2',
      })
    }
    if (url.pathname.includes('/resources/')) {
      return response({ deleted: {}, partial: false })
    }
    if (url.pathname.endsWith('/folders/search')) {
      return response({
        total_count: 1,
        folders: [{ path: 'lixsketch/session-1' }],
      })
    }
    return response({ deleted: ['lixsketch/session-1'] })
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 1, failed: 0 })
  assert.equal(calls.length, 4)
  assert.equal(calls[0].url.search, '')
  assert.equal(calls[0].init.method, 'DELETE')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.equal(new URLSearchParams(calls[0].init.body).get('prefix'), 'lixsketch/session-1/')
  assert.equal(new URLSearchParams(calls[1].init.body).get('next_cursor'), 'cursor-2')
  assert.equal(calls[2].init.method, 'GET')
  assert.match(calls[2].url.pathname, /\/folders\/search$/)
  assert.equal(calls[2].url.searchParams.get('expression'), 'path=lixsketch/session-1')
  assert.equal(calls[3].init.method, 'DELETE')
  assert.deepEqual(harness.batches[0].map(({ sql }) => sql.match(/DELETE FROM \w+/)[0]), [
    'DELETE FROM canvas_docs',
    'DELETE FROM image_assets',
    'DELETE FROM scenes',
  ])
  assert.deepEqual(harness.scenes, [])
  assert.equal(harness.kv.size, 0)
})

test('Cloudinary HTTP failure preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  const fetchImpl = async () => response({ error: { message: 'unavailable' } }, 503)

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
  assert.equal(harness.kv.size, 0)
})

test('Cloudinary error body preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return calls === 1
      ? response({ deleted: { 'lixsketch/session-1/image': 'deleted' }, partial: false })
      : response({ error: { message: 'folder could not be deleted' } })
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
  assert.equal(harness.kv.size, 0)
})

test('Cloudinary network failure preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) return response({ deleted: {}, partial: false })
    throw new Error('network unavailable')
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
  assert.equal(harness.kv.size, 0)
})

test('an exact folder search with no matches allows cleanup when the workspace has no assets', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  const calls = []
  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    calls.push({ url, init })
    if (url.pathname.includes('/resources/')) {
      return response({ deleted: {}, partial: false })
    }
    assert.equal(url.pathname, '/v1_1/elixpo/folders/search')
    assert.equal(url.searchParams.get('expression'), 'path=lixsketch/session-1')
    return response({ total_count: 0, folders: [] })
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 1, failed: 0 })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].init.method, 'GET')
  assert.equal(harness.batches.length, 1)
  assert.deepEqual(harness.scenes, [])
})

test('a Cloudinary folder search 404 preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  const fetchImpl = async (input) => {
    if (new URL(input).pathname.includes('/resources/')) {
      return response({ deleted: {}, partial: false })
    }
    return response({ error: { message: 'Resource not found' } }, 404)
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
})

test('an empty folder result with a positive total count preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  const fetchImpl = async (input) => {
    if (new URL(input).pathname.includes('/resources/')) {
      return response({ deleted: {}, partial: false })
    }
    return response({ total_count: 1, folders: [] })
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
})

test('Cloudinary folder deletion failure preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  let calls = 0
  const fetchImpl = async (input, init) => {
    calls++
    if (calls === 1) return response({ deleted: {}, partial: false })
    if (new URL(input).pathname.endsWith('/folders/search')) {
      return response({
        total_count: 1,
        folders: [{ path: 'lixsketch/session-1' }],
      })
    }
    return response({ error: { message: 'Cloudinary unavailable' } }, 503)
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
})

test('a malformed folder deletion success response preserves D1 records', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }])
  const fetchImpl = async (input) => {
    const url = new URL(input)
    if (url.pathname.includes('/resources/')) {
      return response({ deleted: {}, partial: false })
    }
    if (url.pathname.endsWith('/folders/search')) {
      return response({
        total_count: 1,
        folders: [{ path: 'lixsketch/session-1' }],
      })
    }
    return response({ deleted: { 'lixsketch/session-1': true } })
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.batches.length, 0)
  assert.equal(harness.scenes.length, 1)
})

test('D1 batch failure retains metadata and a later run retries without repeating Cloudinary deletion', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }], { failBatch: true })
  let fetchCalls = 0
  const cloudinaryFetch = successfulCloudinaryFetch()
  const fetchImpl = async (input, init) => {
    fetchCalls++
    return cloudinaryFetch(input, init)
  }

  const first = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(first, { deleted: 0, failed: 1 })
  assert.equal(harness.scenes.length, 1)
  assert.equal(harness.kv.get('scheduled-cleanup:cloudinary-deleted:scene-1'), 'done')
  assert.equal(fetchCalls, 3)

  const second = await runScheduledSceneCleanup(harness.env, {
    fetchImpl: async () => { throw new Error('Cloudinary should not be called again') },
    logger: harness.logger,
  })

  assert.deepEqual(second, { deleted: 1, failed: 0 })
  assert.equal(harness.scenes.length, 0)
  assert.equal(harness.batches.length, 2)
  assert.equal(harness.kv.size, 0)
})

test('a D1 batch result that does not confirm success retains metadata', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([{ id: 'scene-1', session_id: 'session-1' }], { failBatchResult: true })

  const result = await runScheduledSceneCleanup(harness.env, {
    fetchImpl: successfulCloudinaryFetch(),
    logger: harness.logger,
  })

  assert.deepEqual(result, { deleted: 0, failed: 1 })
  assert.equal(harness.scenes.length, 1)
  assert.equal(harness.kv.get('scheduled-cleanup:cloudinary-deleted:scene-1'), 'done')
})

test('one failed session does not block cleanup of another stale session', async () => {
  const { runScheduledSceneCleanup } = await loadCleanupModule()
  const harness = createHarness([
    { id: 'scene-a', session_id: 'session-a' },
    { id: 'scene-b', session_id: 'session-b' },
  ])
  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    const params = new URLSearchParams(init.body || '')
    if (params.get('prefix') === 'lixsketch/session-a/') {
      return response({ error: { message: 'service unavailable' } }, 503)
    }
    if (url.pathname.includes('/resources/')) return response({ deleted: {}, partial: false })
    if (url.pathname.endsWith('/folders/search')) {
      return response({
        total_count: 1,
        folders: [{ path: 'lixsketch/session-b' }],
      })
    }
    return response({ deleted: ['lixsketch/session-b'] })
  }

  const result = await runScheduledSceneCleanup(harness.env, { fetchImpl, logger: harness.logger })

  assert.deepEqual(result, { deleted: 1, failed: 1 })
  assert.deepEqual(harness.scenes, [{ id: 'scene-a', session_id: 'session-a' }])
  assert.equal(harness.batches.length, 1)
  assert.equal(harness.batches[0][2].values[0], 'scene-b')
})

test('the unauthenticated manual cleanup endpoint is not exposed', async () => {
  const source = await readFile(path.join(__dirname, '../src/index.ts'), 'utf8')
  assert.doesNotMatch(source, /\/api\/scenes\/cleanup/)
  assert.doesNotMatch(source, /handleSceneCleanup/)
})

test('deleteCloudinaryFolder rejects malformed and unsuccessful deletion results', async () => {
  const { deleteCloudinaryFolder } = await loadCleanupModule()
  await assert.rejects(
    deleteCloudinaryFolder('session-1', { CLOUDINARY_KEY: 'key', CLOUDINARY_SECRET: 'secret' }, async () => response({})),
    /invalid result/,
  )
})
