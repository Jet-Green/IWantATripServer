const path = require('node:path')
const fs = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const sharp = require('sharp')
const Hero = require('../models/city-hero-model')
const Location = require('../models/location-model')
const ApiError = require('../exceptions/api-error')
const storageDir = path.resolve(process.env.CITY_HERO_UPLOAD_DIR || path.join(__dirname, '../uploads/city-hero'))
const fields = ['title', 'author', 'author_url', 'source_page', 'license', 'license_url', 'rights_note']
const required = ['title', 'author', 'source_page', 'license', 'license_url']
const fail = message => { throw ApiError.BadRequest(message) }
function validate(data, file) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('data must be an object')
    if (!Object.hasOwn(data, 'revision') || !(data.revision === null || (typeof data.revision === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.revision)))) fail('revision is required')
    const allowed = [...fields, 'revision', 'crop', 'mobile_crop']
    if (Object.keys(data).some(key => !allowed.includes(key))) fail('Unknown metadata field')
    const out = {}
    for (const key of fields) {
        if (data[key] === undefined) continue
        if (typeof data[key] !== 'string' || data[key].length > (key === 'rights_note' ? 1500 : 2000)) fail(`Invalid ${key}`)
        const value = data[key].trim()
        if (!value) {
            if (['author_url', 'rights_note'].includes(key)) out[key] = ''
            continue
        }
        if (key.endsWith('_url') || key === 'source_page') {
            let url
            try { url = new URL(value) } catch { fail(`Invalid ${key}`) }
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname.includes('.')) fail(`Invalid ${key}`)
        }
        out[key] = value
    }
    for (const key of ['crop', 'mobile_crop']) {
        if (data[key] === undefined) continue
        const crop = data[key]
        if (!crop || typeof crop !== 'object' || Array.isArray(crop) || Object.keys(crop).some(key => !['x', 'y', 'zoom'].includes(key)) || !['x', 'y'].every(axis => typeof crop[axis] === 'number' && Number.isFinite(crop[axis]) && crop[axis] >= 0 && crop[axis] <= 100)) fail(`Invalid ${key}`)
        const zoom = crop.zoom === undefined ? 1 : crop.zoom
        if (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom < 1 || zoom > 3) fail(`Invalid ${key}.zoom`)
        out[key] = { x: crop.x, y: crop.y, zoom }
    }
    if (file && required.some(key => !out[key])) fail('New images require title, author, source_page, license and license_url')
    if (!file && !Object.keys(out).length) fail('No changes supplied')
    return out
}
function serialize(doc) { return { ...doc.value, revision: doc.revision } }
async function removeImage(url) {
    if (!/^\/images\/city-hero\/[a-f0-9-]{36}\.webp$/.test(url || '')) return
    await fs.unlink(path.join(storageDir, path.basename(url))).catch(() => {})
}
async function getAll() {
    const docs = await Hero.find({}).lean()
    return Object.fromEntries(docs.map(doc => [String(doc._id), serialize(doc)]))
}
async function save(id, data, file, deleting = false) {
    if (!/^[a-f0-9]{24}$/i.test(id)) fail('Invalid location id')
    let patch
    if (deleting) {
        if (!data || Object.keys(data).some(key => key !== 'revision')) fail('Only revision is accepted')
        validate({ revision: data.revision, crop: { x: 50, y: 50 } })
    } else patch = validate(data, file)
    if (!await Location.exists({ _id: id })) throw ApiError.NotFound('Location not found')
    const previous = await Hero.findById(id).lean()
    if ((previous?.revision || null) !== data.revision) throw new ApiError(409, 'City hero changed; reload before saving')
    let newUrl
    if (file) {
        if (file.buffer.length > 12 * 1024 * 1024) fail('File too large')
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) fail('Supported images: JPEG, PNG, WebP')
        let buffer
        try {
            const input = sharp(file.buffer, { limitInputPixels: 40000000, animated: false })
            const metadata = await input.metadata()
            if (!['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages || 1) > 1) fail('Unsupported image')
            buffer = await input.rotate().resize({ width: 3200, height: 2400, fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toBuffer()
        } catch { fail('Invalid or oversized image') }
        await fs.mkdir(storageDir, { recursive: true })
        newUrl = `/images/city-hero/${randomUUID()}.webp`
        await fs.writeFile(path.join(storageDir, path.basename(newUrl)), buffer, { flag: 'wx' })
    }
    const revision = randomUUID()
    const value = deleting ? { deleted: true } : { ...(file || previous?.value.deleted ? {} : previous?.value), ...patch }
    if (newUrl) value.image_url = newUrl
    try {
        let saved
        if (!previous) saved = await Hero.create({ _id: id, revision, value })
        else saved = await Hero.findOneAndUpdate({ _id: id, revision: data.revision }, { $set: { revision, value } }, { new: true }).lean()
        if (!saved) throw new ApiError(409, 'City hero changed; reload before saving')
        if (previous?.value.image_url && (newUrl || deleting)) await removeImage(previous.value.image_url)
        return serialize(saved)
    } catch (error) {
        // Resolve an uncertain acknowledgement by its unique revision before a
        // caller considers retrying. A stale read cannot prove failure: an
        // operation may still commit, so retain its file unless CAS rejected it.
        try {
            const current = await Hero.findById(id).lean()
            if (current?.revision === revision) {
                if (previous?.value.image_url && (newUrl || deleting)) await removeImage(previous.value.image_url)
                return serialize(current)
            }
            if (newUrl && (error.status === 409 || error.code === 11000) && current?.value.image_url !== newUrl) await removeImage(newUrl)
        } catch { /* preserve candidate file while the DB outcome is unknown */ }
        if (error.code === 11000) throw new ApiError(409, 'City hero changed; reload before saving')
        throw error
    }
}
module.exports = { getAll, save, storageDir }
