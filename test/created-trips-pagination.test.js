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

test('created trips: logical pages through HTTP/JWT and isolated MongoDB', { timeout: 60000 }, async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'created-trips-test-'))
    const probe = net.createServer()
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    process.env.JWT_ACCESS_SECRET = randomUUID()
    const mongo = spawn('mongod', ['--dbpath', tmp, '--port', String(port), '--bind_ip', '127.0.0.1', '--noauth', '--quiet'], { stdio: 'ignore' })
    let server
    t.after(async () => {
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
        await mongoose.disconnect()
        if (mongo.exitCode === null) {
            const stopped = new Promise(resolve => mongo.once('exit', resolve))
            mongo.kill('SIGTERM'); await stopped
        }
        await fs.rm(tmp, { recursive: true, force: true })
    })
    await mongoose.connect(`mongodb://127.0.0.1:${port}/created_trips_fixture`, { serverSelectionTimeoutMS: 15000 })
    const Trip = require('../models/trip-model')
    const Calc = require('../models/trip-calc-model')
    const User = require('../models/user-model')
    const service = require('../service/trips-service')
    const user = await User.create({ email: 'paging@example.test', password: 'fixture', fullname: 'Fixture' })
    const other = await User.create({ email: 'other@example.test', password: 'fixture', fullname: 'Fixture' })
    const token = jwt.sign({ _id: String(user._id) }, process.env.JWT_ACCESS_SECRET)
    const app = express()
    app.use(express.json())
    app.use('/trip', require('../routers/trip-router'))
    app.use(require('../middleware/error-middleware'))
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); })
    const request = async (body = {}, auth = token) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/trip/created-trips-info`, {
            method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
            body: JSON.stringify({ _id: String(user._id), query: {}, search: '', page: 1, ...body }),
        })
        return { status: response.status, body: await response.json() }
    }
    const fixture = async rows => {
        const trips = await Trip.insertMany(rows)
        await User.updateOne({ _id: user._id }, { trips: trips.map(trip => trip._id) })
        return trips
    }
    const ids = rows => rows.map(row => String(row._id))

    await t.test('45 departures return pages 1,2,3 once each, then empty', async () => {
        const trips = await fixture(Array.from({ length: 45 }, (_, i) => ({ name: `Departure ${i}`, start: i, end: i + 1, isModerated: true })))
        const received = []
        for (let page = 1; page <= 4; page++) {
            const { status, body } = await request({ page })
            assert.equal(status, 200)
            assert.equal(body.currentPage, page)
            assert.equal(body.hasMore, page < 3)
            assert.deepEqual(ids(body.result), ids(trips.slice((page - 1) * 15, page * 15)))
            received.push(...ids(body.result))
        }
        assert.equal(new Set(received).size, 45)
        assert.deepEqual(received, ids(trips))
    })

    await t.test('hasMore comes from record 16, including an exact full last page', async () => {
        for (const count of [0, 15, 16, 30]) {
            await fixture(Array.from({ length: count }, (_, start) => ({ name: 'Boundary', start })))
            const first = (await request()).body
            assert.equal(first.result.length, Math.min(15, count))
            assert.equal(first.hasMore, count > 15)
            const second = (await request({ page: 2 })).body
            assert.equal(second.result.length, Math.max(0, count - 15))
            assert.equal(second.currentPage, 2)
            assert.equal(second.hasMore, false)
        }
    })

    await t.test('sparse literal matches are paged after search; Mongoose casts tab filters', async () => {
        const trips = await fixture(Array.from({ length: 96 }, (_, i) => ({
            name: i % 3 === 0 ? `North [a].* ${i}` : `North aXXXX ${i}`, start: i, isModerated: true,
        })))
        const expected = trips.filter((_, i) => i % 3 === 0)
        for (const page of [1, 2, 3]) {
            const response = await request({ search: '  NORTH [a].*  ', page, query: { isModerated: { $eq: 'true' }, start: { $gte: '0' } } })
            assert.equal(response.status, 200)
            assert.deepEqual(ids(response.body.result), ids(expected.slice((page - 1) * 15, page * 15)))
            assert.equal(response.body.currentPage, page)
            assert.equal(response.body.hasMore, page < 3)
        }
        assert.deepEqual((await request({ search: 'absent' })).body, { result: [], currentPage: 1, hasMore: false })
        assert.equal((await request({ search: '[' })).body.result.length, 15)
    })

    await t.test('children use current parent name and fields; population is batched and response stays rich', async () => {
        const parent = await Trip.create({ name: 'Current [parent]', description: 'Description', tripRoute: 'Route', tripType: 'Walk', startLocation: { name: 'City' }, partner: 'Partner', offer: 'Offer', start: 999 })
        const calc = await Calc.create({ name: 'Calculator', tourePrice: 123.45 })
        const children = await fixture(Array.from({ length: 31 }, (_, i) => ({ name: 'Old name', start: i, parent: parent._id, calculator: calc._id })))
        let reads = 0
        mongoose.set('debug', () => { reads++ })
        let response
        try { response = await request({ search: 'current [parent]', page: 2, query: { parent: String(parent._id) } }) }
        finally { mongoose.set('debug', false) }
        assert.equal(response.status, 200)
        assert.ok(reads <= 5, `Expected batched DB reads, got ${reads}`)
        assert.deepEqual(ids(response.body.result), ids(children.slice(15, 30)))
        assert.equal(response.body.hasMore, true)
        for (const trip of response.body.result) {
            for (const field of ['name', 'description', 'tripRoute', 'tripType', 'startLocation', 'partner', 'offer']) {
                assert.deepEqual(trip[field], parent.toObject()[field])
            }
            assert.equal(trip.parent._id, String(parent._id))
            assert.equal(trip.calculator.tourePrice, 123.45)
            assert.ok(Array.isArray(trip.cost))
        }
        assert.deepEqual((await request({ search: 'Old name' })).body.result, [])
        assert.equal((await request()).body.result[0].name, parent.name)
        const documents = await service.createdTripsInfo(user._id, {}, 'current', 1)
        assert.ok(documents.result[0] instanceof mongoose.Document)
        assert.ok(documents.result[0].parent instanceof mongoose.Document)
        await Trip.findByIdAndUpdate(parent._id, { name: 'Renamed' })
        assert.deepEqual((await request({ search: 'current' })).body.result, [])
        assert.equal((await request({ search: 'renamed' })).body.result.length, 15)
    })

    await t.test('missing parents fall back to own name; equal start dates sort by _id', async () => {
        const trips = await fixture(Array.from({ length: 20 }, () => ({ _id: new mongoose.Types.ObjectId(), name: 'Fallback', start: 10, parent: new mongoose.Types.ObjectId() })).reverse())
        const expected = ids(trips).sort()
        for (const search of ['', 'fallback']) {
            const one = (await request({ search })).body
            const two = (await request({ search, page: 2 })).body
            assert.deepEqual([...ids(one.result), ...ids(two.result)], expected)
            assert.equal(one.result[0].parent, null)
        }
    })

    await t.test('tab filters and user ownership cannot be replaced by query._id', async () => {
        const trips = await fixture([
            { name: 'Tab', start: 20, isModerated: true },
            { name: 'Tab', start: 20, isModerated: false, rejected: false },
            { name: 'Tab', start: 1, isModerated: true },
            { name: 'Tab', start: 20, isCatalog: true },
        ])
        const foreign = await Trip.create({ name: 'Tab', start: 20 })
        await User.updateOne({ _id: other._id }, { trips: [foreign._id] })
        for (const search of ['', 'tab']) {
            for (const [query, expected] of [
                [{ isModerated: { $eq: true }, start: { $gte: 10 } }, [trips[0]]],
                [{ isModerated: false, rejected: false, isCatalog: false }, [trips[1]]],
                [{ start: { $lte: 10 } }, [trips[2]]],
                [{ isCatalog: true }, [trips[3]]],
            ]) assert.deepEqual(ids((await request({ query, search })).body.result), ids(expected))
            assert.deepEqual((await request({ query: { _id: String(foreign._id) }, search })).body.result, [])
        }
        assert.equal((await request({}, '')).status, 401)
        assert.equal((await request({ _id: String(other._id) })).status, 401)
        assert.equal((await request({ _id: { $ne: null } })).status, 401)
        for (const page of [0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER]) assert.equal((await request({ page })).status, 400)
        for (const body of [{ search: {} }, { query: [] }, { query: null }]) assert.equal((await request(body)).status, 400)
        const noTrips = await service.createdTripsInfo(other._id, {}, '', 100)
        assert.deepEqual(noTrips, { result: [], currentPage: 100, hasMore: false })
    })

    await t.test('recover authored departures without legacy links, preserve shared links and account isolation', async () => {
        await User.updateOne({ _id: user._id }, { trips: [] })
        const now = Date.now()
        const active = { isModerated: true, start: { $gte: now } }
        const authored = []
        for (let i = 0; i < 16; i++) {
            authored.push(await service.insertOne({ name: 'Recovery departure', author: user._id, start: now + i, end: now + i + 1, isModerated: true }))
        }
        const parent = await service.insertOne({ name: 'Recovery parent', author: user._id, start: 0, end: 1, isModerated: true })
        const [childId] = await service.createManyByDates({ parentId: parent._id, dates: [{ author: user._id, start: now + 30, end: now + 31 }] })
        const child = await Trip.findById(childId)
        const foreign = await service.insertOne({ name: 'Recovery foreign', author: other._id, start: now + 32, end: now + 33, isModerated: true })
        assert.deepEqual((await User.findById(user._id)).trips, [])

        for (const search of ['', 'recovery']) {
            const first = (await request({ query: active, search })).body
            const second = (await request({ query: active, search, page: 2 })).body
            assert.deepEqual([...ids(first.result), ...ids(second.result)], ids([...authored, child]))
            assert.equal(first.hasMore, true)
            assert.equal(second.hasMore, false)
            assert.equal(second.currentPage, 2)
            assert.equal(second.result[1].name, parent.name)
            // Client-supplied author/_id filters must not grant access.
            assert.deepEqual((await request({ query: { author: String(other._id) }, search })).body.result, [])
            assert.deepEqual((await request({ query: { _id: String(foreign._id) }, search })).body.result, [])
        }
        const shared = await service.insertOne({ name: 'Recovery shared', author: other._id, start: now + 31, end: now + 32, isModerated: true })
        // String IDs are the historical User.trips representation; duplicates
        // between an explicit link and author must still produce only one row.
        const links = [String(shared._id), String(authored[0]._id)]
        await User.updateOne({ _id: user._id }, { trips: links })
        for (const search of ['', 'recovery']) {
            const first = (await request({ query: active, search })).body
            const second = (await request({ query: active, search, page: 2 })).body
            assert.deepEqual([...ids(first.result), ...ids(second.result)], ids([...authored, child, shared]))
        }
        assert.deepEqual((await User.findById(user._id)).trips, links)
        const otherToken = jwt.sign({ _id: String(other._id) }, process.env.JWT_ACCESS_SECRET)
        const others = (await request({ _id: String(other._id), search: 'recovery', query: active }, otherToken)).body
        assert.deepEqual(ids(others.result), ids([shared, foreign]))

        // A signed token for a deleted account must not expose orphaned trips.
        const absentId = new mongoose.Types.ObjectId()
        await Trip.create({ name: 'Recovery orphan', author: absentId, start: now, isModerated: true })
        const absentToken = jwt.sign({ _id: String(absentId) }, process.env.JWT_ACCESS_SECRET)
        for (const search of ['', 'recovery']) {
            assert.deepEqual((await request({ _id: String(absentId), query: active, search }, absentToken)).body,
                { result: [], currentPage: 1, hasMore: false })
        }
        await Trip.deleteOne({ _id: authored[0]._id })
        const afterDelete = await service.createdTripsInfo(user._id, active, 'recovery', 1)
        assert.ok(!ids(afterDelete.result).includes(String(authored[0]._id)))
    })
})
