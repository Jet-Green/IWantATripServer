const { randomUUID } = require('node:crypto')
const sharp = require('sharp')
const Hero = require('../models/city-hero-model')
const Location = require('../models/location-model')
const Version = require('../models/city-hero-version-model')
const ApiError = require('../exceptions/api-error')
const { createStorage, storageDir } = require('./city-hero-storage')
const mediaStorage = createStorage()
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
async function getAll() {
    const docs = await Hero.find({}).lean()
    return Object.fromEntries(docs.map(doc => [String(doc._id), serialize(doc)]))
}
const versionKey = (id, revision) => `${id.toLowerCase()}:${revision}`
const validRevision = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
function originalEntry() {
    return { revision: 'original', sequence: 0, createdAt: null, action: 'original', state: { deleted: true } }
}
function headEntry(head) {
    if (!head) return originalEntry()
    return { revision: head.revision, state: head.value,
        ...(head.history || { sequence: 1, parentRevision: 'original', action: 'legacy', createdAt: head.updatedAt || head.createdAt || null }) }
}
async function lookupVersion(id, head, revision) {
    if (revision === 'original') return originalEntry()
    if (head?.revision === revision) return headEntry(head)
    return Version.findById(versionKey(id, revision)).lean()
}
async function archiveHead(id, head) {
    if (!head) return
    const entry = { ...headEntry(head), _id: versionKey(id, head.revision), cityId: id.toLowerCase() }
    try { await Version.create(entry) }
    catch (error) {
        // Duplicate migration or lost acknowledgement: prove the immutable
        // previous head exists before permitting a CAS that depends on it.
        if (!await Version.findById(entry._id).lean()) throw error
    }
}
function checkId(id) {
    if (!/^[a-f0-9]{24}$/i.test(id)) fail('Invalid location id')
}
async function mutate(id, operation) {
    checkId(id)
    const { data, file, action, targetRevision } = operation
    let patch
    if (action === 'save') patch = validate(data, file)
    else {
        if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => key !== 'revision')) fail('Only revision is accepted')
        validate({ revision: data.revision, crop: { x: 50, y: 50 } })
    }
    if (!await Location.exists({ _id: id })) throw ApiError.NotFound('Location not found')
    const previous = await Hero.findById(id).lean()
    if ((previous?.revision || null) !== data.revision) throw new ApiError(409, 'City hero changed; reload before saving')
    const restored = action === 'restore' ? await lookupVersion(id, previous, targetRevision) : null
    if (action === 'restore' && !restored) throw ApiError.NotFound('City hero version not found')
    const visibility = action === 'hide' || action === 'show'
    if (visibility && Boolean(previous?.value.hidden) === (action === 'hide')) return previous ? serialize(previous) : { revision: null }
    // Archive only an observed successful head. Losing operations cannot insert
    // a candidate revision into history. Failure here precedes file creation.
    await archiveHead(id, previous)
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
        newUrl = await mediaStorage.upload(buffer)
    }
    const revision = randomUUID()
    const hidden = previous?.value.hidden === true ? { hidden: true } : {}
    let value
    if (restored) value = { ...restored.state }
    else if (visibility) {
        value = { ...(previous?.value || { deleted: true }) }
        if (action === 'hide') value.hidden = true
        else delete value.hidden
    } else if (action === 'reset') value = { deleted: true, ...hidden }
    else value = { ...(file || previous?.value.deleted ? {} : previous?.value), ...patch, ...hidden }
    if (newUrl) value.image_url = newUrl
    const history = { sequence: headEntry(previous).sequence + 1,
        parentRevision: previous?.revision || 'original', createdAt: new Date(), action,
        ...(restored ? { restoredFrom: targetRevision } : {}) }
    let rejected = false
    try {
        let saved
        if (!previous) saved = await Hero.create({ _id: id, revision, value, history })
        else saved = await Hero.findOneAndUpdate({ _id: id, revision: data.revision }, { $set: { revision, value, history } }, { new: true }).lean()
        if (!saved) { rejected = true; throw new ApiError(409, 'City hero changed; reload before saving') }
        return serialize(saved)
    } catch (error) {
        if (error.code === 11000) rejected = true
        try {
            const current = await Hero.findById(id).lean()
            // A later writer archives our successful head before replacing it,
            // allowing a direct lookup to resolve a lost acknowledgement.
            if (await lookupVersion(id, current, revision)) return { ...value, revision }
            if (newUrl && rejected) await mediaStorage.removeRejected(newUrl)
        } catch { /* retain candidate file while the DB outcome is unknown */ }
        if (error.code === 11000) throw new ApiError(409, 'City hero changed; reload before saving')
        throw error
    }
}
async function save(id, data, file, deleting = false) {
    return mutate(id, { data, file, action: deleting ? 'reset' : 'save' })
}
function publicEntry(entry) {
    return { revision: entry.revision, createdAt: entry.createdAt, action: entry.action,
        state: { ...entry.state, ...(entry.revision === 'original' ? {} : { revision: entry.revision }) },
        ...(entry.restoredFrom ? { restoredFrom: entry.restoredFrom } : {}) }
}
async function history(id, before) {
    checkId(id)
    if (before !== undefined && before !== 'original' && !validRevision(before)) fail('Invalid history cursor')
    if (!await Location.exists({ _id: id })) throw ApiError.NotFound('Location not found')
    const head = await Hero.findById(id).lean()
    const current = headEntry(head)
    const cursor = before === undefined ? current : await lookupVersion(id, head, before)
    if (!cursor || cursor.sequence > current.sequence) fail('Unknown history cursor')
    const entries = before === undefined ? [current] : []
    if (cursor.sequence > 0) {
        // Read one extra to determine pagination. Strictly below the captured
        // head/cursor excludes a head archived concurrently during this read.
        const archived = await Version.find({ cityId: id.toLowerCase(), sequence: { $lt: cursor.sequence } }).sort({ sequence: -1 }).limit(26 - entries.length).lean()
        entries.push(...archived)
        if (entries.length <= 25) entries.push(originalEntry())
    }
    const more = entries.length > 25
    const versions = entries.slice(0, 25).map(publicEntry)
    return { versions, nextBefore: more ? versions.at(-1).revision : null, currentRevision: head?.revision || null }
}
async function restore(id, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['revision', 'targetRevision'].includes(key)) || !(data.targetRevision === 'original' || validRevision(data.targetRevision))) fail('Invalid restore request')
    return mutate(id, { data: { revision: data.revision }, action: 'restore', targetRevision: data.targetRevision })
}
async function setVisibility(id, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['revision', 'hidden'].includes(key)) || typeof data.hidden !== 'boolean') fail('Visibility requires hidden boolean and revision')
    return mutate(id, { data: { revision: data.revision }, action: data.hidden ? 'hide' : 'show' })
}
module.exports = { getAll, save, history, restore, setVisibility, storageDir }
