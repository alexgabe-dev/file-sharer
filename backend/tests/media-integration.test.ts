import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { MediaProcessor } from '../src/media/processor'
import { FileStorage } from '../src/storage/file-storage'
import { openDatabase } from '../src/db/database'
import { migrate } from '../src/db/migrate'
import { binaryAvailable, runBinary } from '../src/media/exec'

test('video poster and metadata (requires system ffmpeg/ffprobe)', async (t) => {
  if (!(await binaryAvailable('ffmpeg')) || !(await binaryAvailable('ffprobe'))) {
    t.skip('ffmpeg/ffprobe not installed')
    return
  }

  const root = mkdtempSync(join(tmpdir(), 'media-int-'))
  const databasePath = join(root, 'test.db')
  const db = openDatabase(databasePath)
  migrate(db, join(process.cwd(), 'backend/migrations'))
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('space-1', 'token-1', 'Test', now, now)
  const storage = new FileStorage(root)

  const srcPath = storage.tempFilePath('src')
  const gen = await runBinary('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=10', '-pix_fmt', 'yuv420p', '-f', 'mp4', '-y', srcPath], { timeoutMs: 20000 })
  assert.equal(gen.code, 0)
  const data = readFileSync(srcPath)
  rmSync(srcPath, { force: true })

  const storageKey = `objects/${randomUUID()}`
  storage.writeObject(storageKey, data)
  const publicId = randomUUID()
  db.prepare("INSERT INTO files (id, public_id, space_id, original_name, storage_key, mime_type, size_bytes, uploaded_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'processing')")
    .run(randomUUID(), publicId, 'space-1', 'clip.mp4', storageKey, 'video/mp4', data.length, now)

  const processor = new MediaProcessor(db, storage, {
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    mediaProcessingTimeoutMs: 30000,
    processingMaxAttempts: 2,
    thumbnailMaxDimension: 512,
    maxProcessableImagePixels: 50_000_000,
    maxProcessableVideoDurationSeconds: 86_400,
  })

  const retryable = await processor.process(publicId)
  assert.equal(retryable, false)

  const row = db.prepare('SELECT status, width, height, duration_seconds, thumbnail_storage_key FROM files WHERE public_id = ?').get(publicId) as { status: string; width: number | null; height: number | null; duration_seconds: number | null; thumbnail_storage_key: string | null }
  assert.equal(row.status, 'ready')
  assert.equal(row.width, 320)
  assert.equal(row.height, 240)
  assert.ok(row.duration_seconds !== null && row.duration_seconds > 0)
  assert.ok(row.thumbnail_storage_key)
  const thumbMeta = await sharp(storage.resolveInternalPath(row.thumbnail_storage_key)).metadata()
  assert.equal(thumbMeta.format, 'webp')
  db.close()
})

test('SVG and TIFF get a thumbnail and a large rendered preview', async () => {
  const root = mkdtempSync(join(tmpdir(), 'media-svg-'))
  const db = openDatabase(join(root, 'test.db'))
  migrate(db, join(process.cwd(), 'backend/migrations'))
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('space-1', 'token-1', 'Test', now, now)
  const storage = new FileStorage(root)
  const processor = new MediaProcessor(db, storage, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', mediaProcessingTimeoutMs: 30000, processingMaxAttempts: 2, thumbnailMaxDimension: 512, maxProcessableImagePixels: 50_000_000, maxProcessableVideoDurationSeconds: 86_400 })
  const add = (name: string, mime: string, data: Buffer) => {
    const storageKey = `objects/${randomUUID()}`; storage.writeObject(storageKey, data); const publicId = randomUUID()
    db.prepare("INSERT INTO files (id, public_id, space_id, original_name, storage_key, mime_type, size_bytes, uploaded_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'processing')").run(randomUUID(), publicId, 'space-1', name, storageKey, mime, data.length, now)
    return publicId
  }
  // A small icon: the thumbnail is rendered at full thumbnail size, not 24px.
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="24" height="12"><rect width="24" height="12" fill="#ff5c35"/><image href="file:///etc/passwd" width="10" height="10"/></svg>')
  const svgId = add('logo.svg', 'image/svg+xml', svg)
  assert.equal(await processor.process(svgId), false)
  const svgRow = db.prepare('SELECT status, width, height, thumbnail_storage_key, preview_storage_key FROM files WHERE public_id = ?').get(svgId) as { status: string; width: number; height: number; thumbnail_storage_key: string; preview_storage_key: string }
  assert.equal(svgRow.status, 'ready')
  assert.deepEqual([svgRow.width, svgRow.height], [24, 12])
  const thumb = await sharp(storage.resolveInternalPath(svgRow.thumbnail_storage_key)).metadata()
  assert.equal(thumb.width, 512)
  const preview = await sharp(storage.resolveInternalPath(svgRow.preview_storage_key)).metadata()
  assert.equal(preview.format, 'webp')
  assert.ok((preview.width ?? 0) >= 800, 'small vector art is rendered large for viewing')

  const tiff = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } }).tiff().toBuffer()
  const tiffId = add('scan.tif', 'image/tiff', tiff)
  assert.equal(await processor.process(tiffId), false)
  const tiffRow = db.prepare('SELECT status, width, preview_storage_key FROM files WHERE public_id = ?').get(tiffId) as { status: string; width: number; preview_storage_key: string | null }
  assert.equal(tiffRow.status, 'ready'); assert.equal(tiffRow.width, 64); assert.ok(tiffRow.preview_storage_key)

  // Browser-displayable images need no separate preview.
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#000' } }).png().toBuffer()
  const pngId = add('a.png', 'image/png', png)
  await processor.process(pngId)
  assert.equal((db.prepare('SELECT preview_storage_key FROM files WHERE public_id = ?').get(pngId) as { preview_storage_key: string | null }).preview_storage_key, null)
  rmSync(root, { recursive: true, force: true })
})

test('BMP is thumbnailed through ffmpeg when Sharp cannot decode it (requires ffmpeg)', async (t) => {
  if (!(await binaryAvailable('ffmpeg'))) { t.skip('ffmpeg not installed'); return }
  const root = mkdtempSync(join(tmpdir(), 'media-bmp-'))
  const db = openDatabase(join(root, 'test.db'))
  migrate(db, join(process.cwd(), 'backend/migrations'))
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('space-1', 'token-1', 'Test', now, now)
  const storage = new FileStorage(root)
  const bmpPath = `${storage.tempFilePath('bmp')}.bmp`
  const gen = await runBinary('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=red:s=40x30', '-frames:v', '1', '-y', bmpPath], { timeoutMs: 20000 })
  assert.equal(gen.code, 0)
  const data = readFileSync(bmpPath); rmSync(bmpPath, { force: true })
  const storageKey = `objects/${randomUUID()}`; storage.writeObject(storageKey, data); const publicId = randomUUID()
  db.prepare("INSERT INTO files (id, public_id, space_id, original_name, storage_key, mime_type, size_bytes, uploaded_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'processing')").run(randomUUID(), publicId, 'space-1', 'kep.bmp', storageKey, 'image/bmp', data.length, now)
  const processor = new MediaProcessor(db, storage, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', mediaProcessingTimeoutMs: 30000, processingMaxAttempts: 2, thumbnailMaxDimension: 512, maxProcessableImagePixels: 50_000_000, maxProcessableVideoDurationSeconds: 86_400 })
  assert.equal(await processor.process(publicId), false)
  const row = db.prepare('SELECT status, width, thumbnail_storage_key, preview_storage_key FROM files WHERE public_id = ?').get(publicId) as { status: string; width: number; thumbnail_storage_key: string | null; preview_storage_key: string | null }
  assert.equal(row.status, 'ready'); assert.equal(row.width, 40); assert.ok(row.thumbnail_storage_key)
  assert.equal(row.preview_storage_key, null)
  rmSync(root, { recursive: true, force: true })
})
