/**
 * Deletes page copies left behind by old builds. Runs after every successful deploy
 * (see package.json "cf:ship" and "cf:deploy").
 *
 * Each build stores its rendered pages in R2 under incremental-cache/<build id>/ and never
 * reads another build's folder, so old folders only take up space. This keeps:
 *   - the build that was just deployed
 *   - the build before it, so a rollback in the Cloudflare dashboard is still fast
 * and removes the rest. Articles live in Sanity and are not touched.
 *
 * It never fails a deploy: the site is already live by now, so any problem is only logged and
 * the next deploy tries again. Sites on KV (CF_CACHE=kv) are skipped.
 *
 *   npx tsx scripts/clean-old-cache.ts --dry-run   list what would be deleted, delete nothing
 *   npx tsx scripts/clean-old-cache.ts --local     use the local R2 simulator (for testing)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPlatformProxy } from 'wrangler'

const PREFIX = 'incremental-cache/'
const BINDING = 'NEXT_INC_CACHE_R2_BUCKET'
const OLD_BUILDS_TO_KEEP = 1
const DELETE_BATCH = 1000 // most keys R2 accepts in one delete call
const TIME_LIMIT_MS = 3 * 60 * 1000

type StoredObject = { key: string; size: number; uploaded: Date }
type Bucket = {
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: StoredObject[]; truncated: boolean; cursor?: string }>
  delete(keys: string[]): Promise<void>
}
type Build = { id: string; keys: string[]; bytes: number; newest: number }

const dryRun = process.argv.includes('--dry-run')
const local = process.argv.includes('--local')

async function listBuilds(bucket: Bucket): Promise<Map<string, Build>> {
  const builds = new Map<string, Build>()
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: PREFIX, cursor })
    for (const object of page.objects) {
      const [id, ...rest] = object.key.slice(PREFIX.length).split('/')
      if (!id || rest.length === 0) continue // not a build folder: leave it alone
      const build = builds.get(id) ?? { id, keys: [], bytes: 0, newest: 0 }
      build.keys.push(object.key)
      build.bytes += object.size
      build.newest = Math.max(build.newest, new Date(object.uploaded).getTime())
      builds.set(id, build)
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return builds
}

async function main() {
  const root = process.cwd()
  const config = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')) as {
    r2_buckets?: { binding: string; bucket_name: string }[]
  }
  const bucketName = config.r2_buckets?.find((b) => b.binding === BINDING)?.bucket_name
  if (!bucketName) {
    console.log('Old page cache: this site does not use R2, nothing to clean')
    return
  }
  const current = readFileSync(join(root, '.next', 'BUILD_ID'), 'utf8').trim()

  // A config with only the bucket in it, so nothing else from the site is started.
  const configDir = mkdtempSync(join(tmpdir(), 'clean-old-cache-'))
  const configPath = join(configDir, 'wrangler.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      name: 'clean-old-cache',
      compatibility_date: '2026-08-01',
      r2_buckets: [{ binding: 'CACHE', bucket_name: bucketName, remote: !local }],
    }),
  )

  const proxy = await getPlatformProxy<{ CACHE: Bucket }>({
    configPath,
    persist: local ? { path: join(root, '.wrangler', 'state', 'v3') } : false,
  })
  try {
    const bucket = proxy.env.CACHE
    const builds = await listBuilds(bucket)

    // Without the live build in the list we cannot tell which folders are old.
    if (!current || !builds.has(current)) {
      console.warn(`Old page cache: build "${current}" not found in "${bucketName}", so nothing was deleted`)
      return
    }

    const old = [...builds.values()]
      .filter((build) => build.id !== current)
      .sort((a, b) => b.newest - a.newest)
      .slice(OLD_BUILDS_TO_KEEP)

    let bytes = 0
    for (const build of old) {
      if (!dryRun) {
        for (let i = 0; i < build.keys.length; i += DELETE_BATCH) {
          await bucket.delete(build.keys.slice(i, i + DELETE_BATCH))
        }
      }
      bytes += build.bytes
      console.log(`  ${dryRun ? 'would delete' : 'deleted'} build ${build.id} (${build.keys.length} files)`)
    }
    console.log(
      `Old page cache in "${bucketName}": ${builds.size} builds found, ${old.length} ${dryRun ? 'would be ' : ''}deleted, ${(bytes / 1e6).toFixed(1)} MB ${dryRun ? 'to free' : 'freed'}`,
    )
  } finally {
    await proxy.dispose()
    rmSync(configDir, { recursive: true, force: true })
  }
}

// A stuck connection must not hold up the deploy.
setTimeout(() => {
  console.warn('Old page cache: cleanup took too long and was stopped. The next deploy will try again.')
  process.exit(0)
}, TIME_LIMIT_MS).unref()

main()
  .catch((error) => {
    console.warn(`Old page cache: cleanup skipped (${error instanceof Error ? error.message : error}). The deploy itself is fine.`)
  })
  .finally(() => process.exit(0))
