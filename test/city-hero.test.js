const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const mongoose = require('mongoose')
const express = require('express')
const jwt = require('jsonwebtoken')
const sharp = require('sharp')
// Real HTTP + temporary MongoDB. Does not load .env or start the production app.
test('city hero real API, authorization, media and concurrency', { timeout: 60000 }, async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'city-hero-test-'))
    const probe = net.createServer()
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    process.env.NODE_ENV = 'test'
    process.env.CITY_HERO_STORAGE = 'local'
    process.env.CITY_HERO_UPLOAD_DIR = path.join(tmp, 'media')
    process.env.JWT_ACCESS_SECRET = randomUUID()
    const mongo = spawn('mongod', ['--dbpath', tmp, '--port', String(port), '--bind_ip', '127.0.0.1', '--noauth', '--quiet'], { stdio: 'ignore' })
    let server
    t.after(async () => {
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
        await mongoose.disconnect()
        const stopped = new Promise(resolve => mongo.once('exit', resolve))
        mongo.kill('SIGTERM'); await stopped
        await fs.rm(tmp, { recursive: true, force: true })
    })
    await mongoose.connect(`mongodb://127.0.0.1:${port}/city_hero_fixture`, { serverSelectionTimeoutMS: 15000 })
    const User = require('../models/user-model'), Location = require('../models/location-model'), Hero = require('../models/city-hero-model')
    const service = require('../service/city-hero-service')
    const Version = require('../models/city-hero-version-model')
    await Hero.init()
    await Version.init()
    const admin = await User.create({ email: 'admin@example.test', fullname: 'Fixture', password: 'fixture', roles: ['admin'] })
    const user = await User.create({ email: 'user@example.test', fullname: 'Fixture', password: 'fixture', roles: ['user'] })
    const city = await Location.create({ name: 'Fixture City', coordinates: [1, 2] }), id = String(city._id)
    const token = jwt.sign({ email: admin.email }, process.env.JWT_ACCESS_SECRET)
    const normal = jwt.sign({ email: user.email, roles: ['admin'] }, process.env.JWT_ACCESS_SECRET)
    const app = express()
    app.use('/images/city-hero', express.static(service.storageDir))
    app.use('/location/city-hero', require('../routers/city-hero-router'))
    app.use(require('../middleware/error-middleware'))
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    const base = `http://127.0.0.1:${server.address().port}`
    const request = async (method, data, opts = {}) => {
        let body
        const headers = { authorization: `Bearer ${opts.token || token}` }
        if (method === 'POST') {
            body = new FormData(); body.set('data', typeof data === 'string' ? data : JSON.stringify(data))
            if (opts.image) body.set('image', new Blob([opts.image], { type: opts.type || 'image/png' }), 'fixture.png')
        } else if (data) { body = JSON.stringify(data); headers['content-type'] = 'application/json' }
        const response = await fetch(`${base}/location/city-hero${method === 'GET' ? '' : '/' + (opts.id || id)}`, { method, headers, body })
        return { status: response.status, body: await response.json() }
    }
    const history = async (cityId = id, before, auth = token) => {
        const response = await fetch(`${base}/location/city-hero/${cityId}/history${before ? '?before=' + before : ''}`, { headers: { authorization: `Bearer ${auth}` } })
        return { status: response.status, body: await response.json() }
    }
    const restore = async (targetRevision, current = revision, cityId = id) => {
        const response = await fetch(`${base}/location/city-hero/${cityId}/restore`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ revision: current, targetRevision }) })
        return { status: response.status, body: await response.json() }
    }
    const visibility = async (cityId, data, auth = token) => {
        const response = await fetch(`${base}/location/city-hero/${cityId}/visibility`, { method: 'PUT', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(data) })
        return { status: response.status, body: await response.json() }
    }
    const metadata = { title: 'Fixture photo', author: 'Fixture author', author_url: 'https://example.test/author', source_page: 'https://example.test/photo', license: 'CC BY 4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/', rights_note: 'Fixture permission' }
    const image = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'red' } }).png().toBuffer()
    let revision, firstUrl
    await t.test('public GET and real JWT/database roles; revoked admin rejected', async () => {
        assert.deepEqual((await request('GET')).body, {})
        assert.equal((await fetch(`${base}/location/city-hero/${id}`, { method: 'POST' })).status, 401)
        assert.equal((await request('POST', { revision: null, crop: { x: 1, y: 1 } }, { token: normal })).status, 401)
        await User.updateOne({ _id: admin._id }, { $set: { roles: ['user'] } })
        assert.equal((await request('DELETE', { revision: null })).status, 401)
        await User.updateOne({ _id: admin._id }, { $set: { roles: ['admin'] } })
    })
    await t.test('crop-only partial persists, default zoom and public map', async () => {
        const response = await request('POST', { revision: null, crop: { x: 15, y: 80 }, mobile_crop: { x: 70, y: 30, zoom: 2 } })
        assert.equal(response.status, 200)
        assert.deepEqual(response.body.crop, { x: 15, y: 80, zoom: 1 })
        assert.equal(response.body.image_url, undefined)
        revision = response.body.revision
        assert.equal((await Hero.findById(id)).revision, revision)
        assert.deepEqual((await request('GET')).body[id], response.body)
    })
    await t.test('validation rejects bad id, absent city, JSON, revision, crop, URL and image', async () => {
        for (const data of [{ crop: { x: 1, y: 1 } }, { revision, crop: { x: -1, y: 1 } }, { revision, crop: { x: 1, y: 1, zoom: 4 } }, { revision, author_url: 'javascript:alert(1)' }, { revision, source_page: 'https://a:b@example.test' }, { revision, image_url: 'https://example.test/a' }, '{invalid']) assert.equal((await request('POST', data)).status, 400)
        assert.equal((await request('POST', { revision, crop: { x: 1, y: 1 } }, { id: 'bad' })).status, 400)
        assert.equal((await request('POST', { revision: null, crop: { x: 1, y: 1 } }, { id: 'a'.repeat(24) })).status, 404)
        assert.equal((await request('POST', { revision }, { image })).status, 400)
        assert.equal((await request('POST', { revision, ...metadata }, { image: Buffer.from('bad') })).status, 400)
        assert.equal((await request('POST', { revision, ...metadata }, { image, type: 'image/svg+xml' })).status, 400)
        assert.equal((await request('POST', { revision, ...metadata }, { image: Buffer.alloc(12 * 1024 * 1024 + 1) })).status, 400)
    })
    await t.test('valid upload decodes WebP, empty metadata preserves existing', async () => {
        const result = await request('POST', { revision, ...metadata, crop: { x: 50, y: 50, zoom: 1.5 } }, { image })
        assert.equal(result.status, 200, JSON.stringify(result.body))
        revision = result.body.revision; firstUrl = result.body.image_url
        const photo = await fetch(base + firstUrl)
        assert.equal(photo.status, 200)
        assert.equal((await sharp(Buffer.from(await photo.arrayBuffer())).metadata()).format, 'webp')
        const edit = await request('POST', { revision, title: '', crop: { x: 20, y: 70 } })
        assert.equal(edit.body.title, metadata.title); assert.equal(edit.body.image_url, firstUrl)
        revision = edit.body.revision
    })
    await t.test('exact 12 MiB valid image plus JSON accepted at multipart boundary', async () => {
        const padded = Buffer.alloc(12 * 1024 * 1024)
        image.copy(padded)
        const result = await request('POST', { revision, ...metadata }, { image: padded })
        assert.equal(result.status, 200, JSON.stringify(result.body))
        revision = result.body.revision; firstUrl = result.body.image_url
        assert.equal((await fetch(base + firstUrl)).status, 200)
    })
    await t.test('explicit optional empties clear inherited values; omission and required empties preserve', async () => {
        const result = await request('POST', { revision, author_url: '', rights_note: '', title: '' })
        assert.equal(result.status, 200)
        assert.equal(result.body.author_url, ''); assert.equal(result.body.rights_note, '')
        assert.equal(result.body.title, metadata.title)
        revision = result.body.revision
        assert.equal((await Hero.findById(id)).value.author_url, '')
        const next = await request('POST', { revision, crop: { x: 20, y: 30 } })
        assert.equal(next.body.author_url, ''); assert.equal(next.body.rights_note, '')
        revision = next.body.revision
        assert.equal((await request('GET')).body[id].author_url, '')
    })
    await t.test('racing replacements: one winner, stale delete rejected, archived files retained', async () => {
        const { author_url, rights_note, ...newMetadata } = metadata
        const results = await Promise.all([1, 2].map(i => request('POST', { revision, ...newMetadata, title: `Replacement ${i}` }, { image })))
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
        const saved = results.find(r => r.status === 200).body
        assert.notEqual(saved.image_url, firstUrl)
        assert.equal(saved.author_url, undefined); assert.equal(saved.rights_note, undefined)
        assert.equal((await fetch(base + firstUrl)).status, 200)
        assert.equal((await fs.readdir(service.storageDir)).length, 3)
        assert.equal((await request('DELETE', { revision })).status, 409)
        revision = saved.revision
    })
    await t.test('lost database acknowledgement retains committed file; GET resolves unknown result', async () => {
        const original = Hero.findOneAndUpdate
        Hero.findOneAndUpdate = (...args) => ({ lean: async () => {
            await original.apply(Hero, args).lean()
            throw new Error('fixture: committed write, acknowledgement lost')
        } })
        let result
        try { result = await request('POST', { revision, ...metadata }, { image }) }
        finally { Hero.findOneAndUpdate = original }
        assert.equal(result.status, 200)
        const saved = (await request('GET')).body[id]
        assert.notEqual(saved.revision, revision)
        assert.equal((await fetch(base + saved.image_url)).status, 200)
        assert.equal((await fs.readdir(service.storageDir)).length, 4)
        revision = saved.revision

    })
    await t.test('bundled override may explicitly clear inherited optional attribution', async () => {
        const bundled = await Location.create({ name: 'Bundled fixture', coordinates: [3, 4] })
        const result = await request('POST', { revision: null, author_url: '', rights_note: '', crop: { x: 50, y: 50 } }, { id: String(bundled._id) })
        assert.equal(result.status, 200)
        assert.equal(result.body.author_url, ''); assert.equal(result.body.rights_note, '')
        assert.equal(result.body.image_url, undefined)
    })
    await t.test('concurrent first creation uses unique location key', async () => {
        const second = await Location.create({ name: 'Second fixture', coordinates: [3, 4] })
        const results = await Promise.all([1, 2].map(x => request('POST', { revision: null, crop: { x, y: 1 } }, { id: String(second._id) })))
        assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
        assert.equal(await Hero.countDocuments({ _id: second._id }), 1)
    })
    await t.test('delete tombstone prevents replay and ABA on recreation', async () => {
        const result = await request('DELETE', { revision })
        assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(result.body.deleted, true)
        assert.equal((await fs.readdir(service.storageDir)).length, 4)
        assert.deepEqual((await request('GET')).body[id], result.body)
        assert.equal((await request('DELETE', { revision })).status, 409)
        assert.equal((await request('POST', { revision: null, crop: { x: 1, y: 1 } })).status, 409)
        const recreated = await request('POST', { revision: result.body.revision, crop: { x: 5, y: 10 } })
        assert.equal(recreated.status, 200); assert.equal(recreated.body.deleted, undefined); assert.equal(recreated.body.image_url, undefined)
    })
    await t.test('history authorization, snapshots, non-destructive restore, original and stale rejection', async () => {
        assert.equal((await history(id, undefined, normal)).status, 401)
        const listed = await history()
        assert.equal(listed.status, 200)
        const entries = listed.body.versions
        assert.equal(listed.body.nextBefore, null)
        assert.equal(listed.body.currentRevision, (await request('GET')).body[id].revision)
        assert.deepEqual(entries.at(-1), { revision: 'original', createdAt: null, action: 'original', state: { deleted: true } })
        const target = entries.find(v => v.state.image_url && v.state.rights_note === metadata.rights_note && v.state.crop)
        const current = listed.body.currentRevision
        const restored = await restore(target.revision, current)
        assert.equal(restored.status, 200)
        const { revision: oldRevision, ...snapshot } = target.state
        const { revision: newRevision, ...actual } = restored.body
        assert.notEqual(newRevision, oldRevision)
        assert.deepEqual(actual, snapshot)
        assert.equal((await fetch(base + actual.image_url)).status, 200)
        assert.equal((await restore('original', current)).status, 409)
        const updated = await history()
        assert.equal(updated.body.versions[0].restoredFrom, target.revision)
        assert.equal(updated.body.versions[0].action, 'restore')
        const original = await restore('original', newRevision)
        assert.equal(original.status, 200)
        assert.equal(original.body.deleted, true)
        assert.equal((await restore(randomUUID(), original.body.revision)).status, 404)
        assert.equal((await history(id, 'invalid')).status, 400)
        assert.equal((await history(id, randomUUID())).status, 400)
        assert.equal((await history(id, 'original')).body.versions.length, 0)
    })
    await t.test('legacy snapshot migration, exclusive pagination and no per-city history limit', async () => {
        const legacy = await Location.create({ name: 'Legacy fixture', coordinates: [3, 4] })
        const legacyId = String(legacy._id), legacyRevision = randomUUID()
        const state = { image_url: firstUrl, ...metadata, crop: { x: 12, y: 34, zoom: 2 }, mobile_crop: { x: 45, y: 67, zoom: 1 } }
        await Hero.create({ _id: legacy._id, revision: legacyRevision, value: state })
        const initial = await history(legacyId)
        assert.equal(initial.body.versions[0].action, 'legacy')
        let current = legacyRevision
        for (let i = 0; i < 30; i++) {
            const result = await request('POST', { revision: current, crop: { x: i, y: 50 } }, { id: legacyId })
            assert.equal(result.status, 200)
            current = result.body.revision
        }
        const first = await history(legacyId)
        assert.equal(first.body.versions.length, 25)
        assert.equal(first.body.nextBefore, first.body.versions.at(-1).revision)
        const second = await history(legacyId, first.body.nextBefore)
        assert.equal(second.body.versions.length, 7)
        assert.equal(second.body.nextBefore, null)
        assert.equal(new Set([...first.body.versions, ...second.body.versions].map(v => v.revision)).size, 32)
        const back = await restore(legacyRevision, current, legacyId)
        const { revision: ignored, ...restoredState } = back.body
        assert.deepEqual(restoredState, state)
    })
    await t.test('unknown CAS failure does not archive a candidate revision or change head/history', async () => {
        const current = (await request('GET')).body[id]
        const before = await history()
        const originalUpdate = Hero.findOneAndUpdate
        Hero.findOneAndUpdate = () => ({ lean: async () => { throw new Error('fixture: DB unavailable before CAS') } })
        try { assert.equal((await request('POST', { revision: current.revision, crop: { x: 1, y: 2 } })).status, 500) }
        finally { Hero.findOneAndUpdate = originalUpdate }
        assert.deepEqual((await history()).body, before.body)
        assert.deepEqual((await request('GET')).body[id], current)
        const staged = await Version.find({ action: 'save', 'state.crop.x': 1, 'state.crop.y': 2 }).lean()
        assert.equal(staged.length, 0)
    })

    await t.test('snapshot persistence failure prevents a head update', async () => {
        const previous = (await request('GET')).body[id]
        await request('POST', { revision: previous.revision, crop: { x: 20, y: 21 } })
        const current = (await request('GET')).body[id]
        const originalCreate = Version.create
        Version.create = async () => { throw new Error('fixture: snapshot storage unavailable') }
        try { assert.equal((await request('POST', { revision: current.revision, crop: { x: 12, y: 13 } })).status, 500) }
        finally { Version.create = originalCreate }
        assert.deepEqual((await request('GET')).body[id], current)
    })
    await t.test('lost acknowledgement resolved after another successful writer has advanced head', async () => {
        const current = (await request('GET')).body[id]
        const originalUpdate = Hero.findOneAndUpdate
        let intercept = true, newer
        Hero.findOneAndUpdate = (...args) => ({ lean: async () => {
            const saved = await originalUpdate.apply(Hero, args).lean()
            if (intercept) {
                intercept = false
                newer = await service.save(id, { revision: saved.revision, crop: { x: 88, y: 99 } })
                throw new Error('fixture: acknowledgement lost after next writer')
            }
            return saved
        } })
        let result
        try { result = await request('POST', { revision: current.revision, crop: { x: 77, y: 66 } }) }
        finally { Hero.findOneAndUpdate = originalUpdate }
        assert.equal(result.status, 200)
        assert.deepEqual(result.body.crop, { x: 77, y: 66, zoom: 1 })
        assert.deepEqual((await request('GET')).body[id], newer)
        assert.notEqual(result.body.revision, newer.revision)
        assert.equal((await history()).body.versions[1].revision, result.body.revision)
    })

    await t.test('1000 versions use bounded indexed queries for every page and oldest restore', async () => {
        const fixture = await Location.create({ name: 'Large history fixture', coordinates: [3, 4] })
        const cityId = String(fixture._id), revisions = Array.from({ length: 1000 }, randomUUID)
        const date = new Date()
        await Version.insertMany(revisions.slice(0, -1).map((revision, i) => ({ _id: `${cityId}:${revision}`, cityId, sequence: i + 1, revision, parentRevision: i ? revisions[i - 1] : 'original', createdAt: date, action: 'save', state: { crop: { x: i % 100, y: 50, zoom: 1 } } })))
        await Hero.create({ _id: fixture._id, revision: revisions.at(-1), value: { crop: { x: 99, y: 50, zoom: 1 } }, history: { sequence: 1000, parentRevision: revisions.at(-2), createdAt: date, action: 'save' } })
        let queries = 0, cursor, all = []
        mongoose.set('debug', () => { queries++ })
        try {
            do {
                const result = await service.history(cityId, cursor)
                all.push(...result.versions)
                cursor = result.nextBefore
            } while (cursor)
            assert.equal(all.length, 1001)
            assert.equal(new Set(all.map(v => v.revision)).size, 1001)
            assert.ok(queries <= 165, `all pages: ${queries} queries`)
            queries = 0
            const restored = await service.restore(cityId, { revision: revisions.at(-1), targetRevision: revisions[0] })
            assert.deepEqual(restored.crop, { x: 0, y: 50, zoom: 1 })
            assert.ok(queries <= 6, `oldest restore: ${queries} queries`)
        } finally { mongoose.set('debug', false) }
    })
    await t.test('history captures head consistently when a concurrent writer archives it', async () => {
        const before = await service.history(id)
        const originalRead = Hero.findById
        let intercept = true
        Hero.findById = (...args) => ({ lean: async () => {
            const head = await originalRead.apply(Hero, args).lean()
            if (intercept) {
                intercept = false
                await service.save(id, { revision: head.revision, crop: { x: 22, y: 33 } })
            }
            return head
        } })
        try { assert.deepEqual(await service.history(id), before) }
        finally { Hero.findById = originalRead }
    })
    await t.test('unknown upload retains candidate file but never creates a candidate archive', async () => {
        const current = (await request('GET')).body[id]
        const files = await fs.readdir(service.storageDir)
        const originalUpdate = Hero.findOneAndUpdate
        Hero.findOneAndUpdate = () => ({ lean: async () => { throw new Error('fixture: unknown upload CAS outcome') } })
        try { assert.equal((await request('POST', { revision: current.revision, ...metadata }, { image })).status, 500) }
        finally { Hero.findOneAndUpdate = originalUpdate }
        const after = await fs.readdir(service.storageDir)
        assert.equal(after.length, files.length + 1)
        const candidateUrl = '/images/city-hero/' + after.find(file => !files.includes(file))
        assert.equal(await Version.countDocuments({ 'state.image_url': candidateUrl }), 0)
        assert.deepEqual((await request('GET')).body[id], current)
    })

    await t.test('visibility authorization, strict validation, pristine show and first-write CAS', async () => {
        const fixture = await Location.create({ name: 'Visibility fixture', coordinates: [3, 4] })
        const cityId = String(fixture._id)
        assert.equal((await fetch(`${base}/location/city-hero/${cityId}/visibility`, { method: 'PUT' })).status, 401)
        assert.equal((await visibility(cityId, { hidden: true, revision: null }, normal)).status, 401)
        await User.updateOne({ _id: admin._id }, { $set: { roles: ['user'] } })
        assert.equal((await visibility(cityId, { hidden: true, revision: null })).status, 401)
        await User.updateOne({ _id: admin._id }, { $set: { roles: ['admin'] } })
        for (const data of [null, [], true, 'text', {}, { hidden: true }, { hidden: 'true', revision: null }, { hidden: 1, revision: null }, { hidden: false, revision: 'bad' }, { hidden: false, revision: null, crop: {} }]) {
            assert.equal((await visibility(cityId, data)).status, 400)
        }
        for (const body of ['{invalid', JSON.stringify({ hidden: true, revision: null, padding: 'x'.repeat(17000) })]) {
            const response = await fetch(`${base}/location/city-hero/${cityId}/visibility`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body })
            assert.equal(response.status, 400)
        }
        assert.equal((await visibility('bad', { hidden: true, revision: null })).status, 400)
        assert.equal((await visibility('a'.repeat(24), { hidden: true, revision: null })).status, 404)
        assert.deepEqual(await visibility(cityId, { hidden: false, revision: null }), { status: 200, body: { revision: null } })
        assert.equal(await Hero.countDocuments({ _id: cityId }), 0)
        assert.equal(await Version.countDocuments({ cityId }), 0)
        const results = await Promise.all([1, 2].map(() => visibility(cityId, { hidden: true, revision: null })))
        assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
        const saved = results.find(result => result.status === 200).body
        assert.equal(saved.hidden, true)
        assert.equal(saved.deleted, true)
        assert.deepEqual((await request('GET')).body[cityId], saved)
        assert.equal((await history(cityId)).body.versions[0].action, 'hide')
        const before = await history(cityId)
        assert.deepEqual((await visibility(cityId, { hidden: true, revision: saved.revision })).body, saved)
        assert.deepEqual(await history(cityId), before)
        assert.equal(await Version.countDocuments({ cityId }), 0)
        assert.equal((await visibility(cityId, { hidden: true, revision: null })).status, 409)
        const shown = await visibility(cityId, { hidden: false, revision: saved.revision })
        assert.deepEqual(shown.body, { deleted: true, revision: shown.body.revision })
        const hiddenAgain = await visibility(cityId, { hidden: true, revision: shown.body.revision })
        assert.deepEqual(hiddenAgain.body, { deleted: true, hidden: true, revision: hiddenAgain.body.revision })
        assert.deepEqual((await history(cityId)).body.versions.map(entry => entry.action), ['hide', 'show', 'hide', 'original'])
    })
    await t.test('visibility preserves full state; file/edit/reset preserve hidden and restore snapshot visibility', async () => {
        const fixture = await Location.create({ name: 'Visibility lifecycle fixture', coordinates: [3, 4] })
        const cityId = String(fixture._id)
        const uploaded = await request('POST', { revision: null, ...metadata, crop: { x: 12, y: 34, zoom: 2 }, mobile_crop: { x: 56, y: 78 } }, { id: cityId, image })
        assert.equal(uploaded.status, 200)
        const files = await fs.readdir(service.storageDir)
        const hidden = await visibility(cityId, { hidden: true, revision: uploaded.body.revision })
        assert.deepEqual(hidden.body, { ...uploaded.body, hidden: true, revision: hidden.body.revision })
        assert.deepEqual(await fs.readdir(service.storageDir), files)
        const raced = await Promise.all([1, 2].map(() => visibility(cityId, { hidden: false, revision: hidden.body.revision })))
        assert.deepEqual(raced.map(result => result.status).sort(), [200, 409])
        const shown = raced.find(result => result.status === 200).body
        assert.deepEqual(shown, { ...uploaded.body, revision: shown.revision })
        const before = await history(cityId)
        assert.equal(before.body.versions[0].action, 'show')
        assert.deepEqual((await visibility(cityId, { hidden: false, revision: shown.revision })).body, shown)
        assert.deepEqual(await history(cityId), before)
        const rehidden = await visibility(cityId, { hidden: true, revision: shown.revision })
        const edited = await request('POST', { revision: rehidden.body.revision, crop: { x: 9, y: 10 } }, { id: cityId })
        assert.equal(edited.body.hidden, true)
        assert.equal(edited.body.image_url, uploaded.body.image_url)
        const replaced = await request('POST', { revision: edited.body.revision, ...metadata }, { id: cityId, image })
        assert.equal(replaced.body.hidden, true)
        assert.notEqual(replaced.body.image_url, uploaded.body.image_url)
        const reset = await request('DELETE', { revision: replaced.body.revision }, { id: cityId })
        assert.deepEqual(reset.body, { deleted: true, hidden: true, revision: reset.body.revision })
        const recreated = await request('POST', { revision: reset.body.revision, crop: { x: 11, y: 22 } }, { id: cityId })
        assert.equal(recreated.body.hidden, true)
        assert.equal(recreated.body.deleted, undefined)
        const shownSnapshot = await restore(uploaded.body.revision, recreated.body.revision, cityId)
        assert.deepEqual(shownSnapshot.body, { ...uploaded.body, revision: shownSnapshot.body.revision })
        const hiddenSnapshot = await restore(hidden.body.revision, shownSnapshot.body.revision, cityId)
        assert.deepEqual(hiddenSnapshot.body, { ...hidden.body, revision: hiddenSnapshot.body.revision })
        const resetAgain = await request('DELETE', { revision: hiddenSnapshot.body.revision }, { id: cityId })
        const shownTombstone = await visibility(cityId, { hidden: false, revision: resetAgain.body.revision })
        assert.deepEqual(shownTombstone.body, { deleted: true, revision: shownTombstone.body.revision })
        const hiddenTombstone = await visibility(cityId, { hidden: true, revision: shownTombstone.body.revision })
        assert.deepEqual(hiddenTombstone.body, { deleted: true, hidden: true, revision: hiddenTombstone.body.revision })
        assert.equal((await visibility(cityId, { hidden: false, revision: null })).status, 409)
        const original = await restore('original', hiddenTombstone.body.revision, cityId)
        assert.deepEqual(original.body, { deleted: true, revision: original.body.revision })
        assert.equal((await fetch(base + uploaded.body.image_url)).status, 200)
    })
    await t.test('visibility lost acknowledgement recovers successful state without duplicate version', async () => {
        const fixture = await Location.create({ name: 'Visibility acknowledgement fixture', coordinates: [3, 4] })
        const cityId = String(fixture._id)
        const hidden = await visibility(cityId, { hidden: true, revision: null })
        const originalUpdate = Hero.findOneAndUpdate
        Hero.findOneAndUpdate = (...args) => ({ lean: async () => {
            await originalUpdate.apply(Hero, args).lean()
            throw new Error('fixture: visibility committed, acknowledgement lost')
        } })
        let shown
        try { shown = await visibility(cityId, { hidden: false, revision: hidden.body.revision }) }
        finally { Hero.findOneAndUpdate = originalUpdate }
        assert.equal(shown.status, 200)
        assert.equal(shown.body.hidden, undefined)
        assert.deepEqual((await request('GET')).body[cityId], shown.body)
        assert.deepEqual((await history(cityId)).body.versions.map(entry => entry.action), ['show', 'hide', 'original'])
    })

})
