const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const storageDir = path.resolve(process.env.CITY_HERO_UPLOAD_DIR || path.join(__dirname, '../uploads/city-hero'))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function cloudConfig(env) {
    const bucket = (env.YC_BUCKET_NAME || '').trim()
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || !env.YC_KEY_ID?.trim() || !env.YC_SECRET?.trim()) throw new Error('City hero S3 requires YC_BUCKET_NAME, YC_KEY_ID and YC_SECRET')
    return { bucket, baseUrl: `https://storage.yandexcloud.net/${bucket}` }
}
function createStorage({ env = process.env, client, production = env.NODE_ENV === 'production' || process.argv.includes('production') } = {}) {
    const mode = env.CITY_HERO_STORAGE || (production ? 's3' : 'local')
    if (!['local', 's3'].includes(mode) || (production && mode !== 's3')) throw new Error('Production requires CITY_HERO_STORAGE=s3')
    if (mode === 'local') return {
        async upload(buffer) {
            await fs.mkdir(storageDir, { recursive: true })
            const file = `${randomUUID()}.webp`
            await fs.writeFile(path.join(storageDir, file), buffer, { flag: 'wx' })
            return `/images/city-hero/${file}`
        },
        async removeRejected(url) {
            if (/^\/images\/city-hero\/[a-f0-9-]{36}\.webp$/.test(url || '')) await fs.unlink(path.join(storageDir, path.basename(url))).catch(() => {})
        }
    }
    const { bucket, baseUrl } = cloudConfig(env)
    const s3 = client || new (require('aws-sdk').S3)({ endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1', signatureVersion: 'v4', s3ForcePathStyle: true,
        accessKeyId: env.YC_KEY_ID.trim(), secretAccessKey: env.YC_SECRET.trim(), maxRetries: 0, httpOptions: { connectTimeout: 10000, timeout: 60000 } })
    async function existing(key) {
        try { return Buffer.from((await s3.getObject({ Bucket: bucket, Key: key }).promise()).Body) }
        catch (error) { if (error.code === 'NoSuchKey' || error.statusCode === 404) return null; throw error }
    }
    async function publish(key, buffer) {
        if (!/^city-hero\/(?:uploads\/[a-f0-9-]{36}|defaults\/[a-zA-Z0-9][a-zA-Z0-9_-]*)\.webp$/.test(key)) throw new Error('Invalid city hero object key')
        const previous = await existing(key)
        if (previous) {
            if (!previous.equals(buffer)) throw new Error(`Existing city hero object differs: ${key}`)
            return { url: `${baseUrl}/${key}`, status: 'unchanged' }
        }
        try {
            const request = s3.putObject({ Bucket: bucket, Key: key, Body: buffer, ContentType: 'image/webp', CacheControl: 'public, max-age=31536000, immutable', Metadata: { sha256: digest(buffer) } })
            // SDK v2 has no modeled IfNoneMatch parameter for PutObject.
            request.on('build', () => { request.httpRequest.headers['If-None-Match'] = '*' })
            await request.promise()
        } catch (error) {
            // Never retry an unknown write blindly. Resolve from actual bytes.
            const observed = await existing(key).catch(() => null)
            if (!observed || !observed.equals(buffer)) throw new Error(`City hero object write not confirmed: ${key}`)
        }
        const observed = await existing(key)
        if (!observed || !observed.equals(buffer)) throw new Error(`City hero object verification failed: ${key}`)
        return { url: `${baseUrl}/${key}`, status: 'published' }
    }
    return { publish, async upload(buffer) { return (await publish(`city-hero/uploads/${randomUUID()}.webp`, buffer)).url },
        // Keep all cloud candidates: no delete permission or uncertain-outcome cleanup.
        async removeRejected() {} }
}
module.exports = { createStorage, cloudConfig, storageDir }
