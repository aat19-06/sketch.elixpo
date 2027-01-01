interface CleanupEnv {
  DB: D1Database;
  KV: KVNamespace;
  CLOUDINARY_KEY: string;
  CLOUDINARY_SECRET: string;
}

interface CloudinaryResponse {
  [key: string]: unknown;
}

interface CleanupScene {
  id: string;
  session_id: string;
}

interface CleanupDependencies {
  fetchImpl?: typeof fetch;
  logger?: Pick<Console, 'error' | 'log'>;
}

const CLOUDINARY_NAME = 'elixpo';
const CLOUDINARY_DONE = 'done';

export async function runScheduledSceneCleanup(
  env: CleanupEnv,
  { fetchImpl = fetch, logger = console }: CleanupDependencies = {},
): Promise<{ deleted: number; failed: number }> {
  const staleScenes = await env.DB.prepare(
    `SELECT id, session_id FROM scenes
     WHERE last_accessed_at < datetime('now', '-1 month')
        OR (last_accessed_at IS NULL AND created_at < datetime('now', '-1 month'))`
  ).all<CleanupScene>();

  let deleted = 0;
  let failed = 0;

  for (const scene of staleScenes.results || []) {
    const markerKey = `scheduled-cleanup:cloudinary-deleted:${scene.id}`;
    try {
      if (await env.KV.get(markerKey) !== CLOUDINARY_DONE) {
        await deleteCloudinaryFolder(scene.session_id, env, fetchImpl);
        await env.KV.put(markerKey, CLOUDINARY_DONE);
      }

      const batchResults = await env.DB.batch([
        env.DB.prepare(`DELETE FROM canvas_docs WHERE session_id = ?`).bind(scene.session_id),
        env.DB.prepare(`DELETE FROM image_assets WHERE session_id = ?`).bind(scene.session_id),
        env.DB.prepare(`DELETE FROM scenes WHERE id = ?`).bind(scene.id),
      ]);
      if (
        !Array.isArray(batchResults) ||
        batchResults.length !== 3 ||
        batchResults.some((result) => result.success !== true)
      ) {
        throw new Error('D1 cleanup batch did not confirm every deletion');
      }
      deleted++;

      try {
        await env.KV.delete(markerKey);
      } catch (error) {
        logger.error(`[Scheduled Cleanup] Failed to clear cleanup marker for ${scene.session_id}:`, error);
      }
    } catch (error) {
      failed++;
      logger.error(`[Scheduled Cleanup] Failed to clean ${scene.session_id}:`, error);
    }
  }

  if (deleted || failed) {
    logger.log(`[Scheduled Cleanup] Deleted ${deleted} stale workspaces; ${failed} failed`);
  }
  return { deleted, failed };
}

export async function deleteCloudinaryFolder(
  sessionId: string,
  env: Pick<CleanupEnv, 'CLOUDINARY_KEY' | 'CLOUDINARY_SECRET'>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const folder = `lixsketch/${sessionId}`;
  const resourcePrefix = `${folder}/`;
  let nextCursor: string | undefined;
  const authorization = `Basic ${btoa(`${env.CLOUDINARY_KEY}:${env.CLOUDINARY_SECRET}`)}`;

  do {
    const params = new URLSearchParams({ prefix: resourcePrefix });
    if (nextCursor) params.set('next_cursor', nextCursor);

    const response = await fetchImpl(
      `https://api.cloudinary.com/v1_1/${CLOUDINARY_NAME}/resources/image/upload`,
      {
        method: 'DELETE',
        headers: {
          Authorization: authorization,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      }
    );
    const body = await readCloudinaryResponse(response, 'resource deletion');
    const deleted = body.deleted;
    if (!deleted || typeof deleted !== 'object' || Array.isArray(deleted)) {
      throw new Error('Cloudinary resource deletion returned an invalid result');
    }
    if (Object.values(deleted).some((result) => result !== 'deleted' && result !== 'not_found')) {
      throw new Error('Cloudinary did not confirm every resource deletion');
    }

    if (body.partial === true) {
      if (typeof body.next_cursor !== 'string' || !body.next_cursor) {
        throw new Error('Cloudinary returned a partial deletion without a cursor');
      }
      nextCursor = body.next_cursor;
    } else if (body.partial === undefined || body.partial === false) {
      nextCursor = undefined;
    } else {
      throw new Error('Cloudinary resource deletion returned an invalid partial flag');
    }
  } while (nextCursor);

  const folderPath = folder.split('/').map(encodeURIComponent).join('/');
  const folderUrl = `https://api.cloudinary.com/v1_1/${CLOUDINARY_NAME}/folders/${folderPath}`;
  const searchUrl = new URL(`https://api.cloudinary.com/v1_1/${CLOUDINARY_NAME}/folders/search`);
  searchUrl.searchParams.set('expression', `path=${folder}`);
  searchUrl.searchParams.set('max_results', '500');
  let searchCursor: string | undefined;
  const seenCursors = new Set<string>();
  let folderExists = false;
  let totalFolders: number | undefined;
  let foldersRead = 0;

  do {
    if (searchCursor) searchUrl.searchParams.set('next_cursor', searchCursor);
    const folderLookup = await fetchImpl(searchUrl, {
      method: 'GET',
      headers: { Authorization: authorization },
    });
    const folderLookupBody = await readCloudinaryResponse(folderLookup, 'folder lookup');
    if (
      !Array.isArray(folderLookupBody.folders) ||
      typeof folderLookupBody.total_count !== 'number' ||
      !Number.isInteger(folderLookupBody.total_count) ||
      folderLookupBody.total_count < 0
    ) {
      throw new Error('Cloudinary folder lookup returned an invalid result');
    }
    if (totalFolders !== undefined && totalFolders !== folderLookupBody.total_count) {
      throw new Error('Cloudinary folder lookup returned an inconsistent total count');
    }
    totalFolders = folderLookupBody.total_count;
    foldersRead += folderLookupBody.folders.length;

    for (const result of folderLookupBody.folders) {
      if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.path !== 'string') {
        throw new Error('Cloudinary folder lookup returned an invalid folder');
      }
      if (result.path === folder) folderExists = true;
    }

    const next = folderLookupBody.next_cursor;
    if (next === undefined || next === null || next === '') {
      searchCursor = undefined;
    } else if (typeof next !== 'string' || seenCursors.has(next)) {
      throw new Error('Cloudinary folder lookup returned an invalid cursor');
    } else {
      seenCursors.add(next);
      searchCursor = next;
    }
  } while (searchCursor);

  if (foldersRead !== totalFolders) {
    throw new Error('Cloudinary folder lookup did not return every matching folder');
  }
  if (!folderExists) return;

  const folderResponse = await fetchImpl(folderUrl, {
    method: 'DELETE',
    headers: { Authorization: authorization },
  });
  const folderBody = await readCloudinaryResponse(folderResponse, 'folder deletion');
  if (!Array.isArray(folderBody.deleted) || !folderBody.deleted.includes(folder)) {
    throw new Error('Cloudinary did not confirm folder deletion');
  }
}

async function readCloudinaryResponse(
  response: Response,
  operation: string,
): Promise<CloudinaryResponse> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Cloudinary ${operation} returned invalid JSON`);
  }

  if (!response.ok) {
    throw new Error(`Cloudinary ${operation} failed with HTTP ${response.status}`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`Cloudinary ${operation} returned an invalid response`);
  }

  const result = body as CloudinaryResponse;
  if ('error' in result) {
    throw new Error(`Cloudinary ${operation} returned an error`);
  }
  return result;
}
