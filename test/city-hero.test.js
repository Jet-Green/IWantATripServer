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
    await Hero.init()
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
    await t.test('racing replacements: one winner, stale delete rejected, old file cleaned', async () => {
        const { author_url, rights_note, ...newMetadata } = metadata
        const results = await Promise.all([1, 2].map(i => request('POST', { revision, ...newMetadata, title: `Replacement ${i}` }, { image })))
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
        const saved = results.find(r => r.status === 200).body
        assert.notEqual(saved.image_url, firstUrl)
        assert.equal(saved.author_url, undefined); assert.equal(saved.rights_note, undefined)
        assert.equal((await fetch(base + firstUrl)).status, 404)
        assert.equal((await fs.readdir(service.storageDir)).length, 1)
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
        assert.equal((await fs.readdir(service.storageDir)).length, 1)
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
        assert.equal((await fs.readdir(service.storageDir)).length, 0)
        assert.deepEqual((await request('GET')).body[id], result.body)
        assert.equal((await request('DELETE', { revision })).status, 409)
        assert.equal((await request('POST', { revision: null, crop: { x: 1, y: 1 } })).status, 409)
        const recreated = await request('POST', { revision: result.body.revision, crop: { x: 5, y: 10 } })
        assert.equal(recreated.status, 200); assert.equal(recreated.body.deleted, undefined); assert.equal(recreated.body.image_url, undefined)
    })
})
