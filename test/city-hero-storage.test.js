const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const sharp = require('sharp')
const { createStorage } = require('../service/city-hero-storage')
const { publishDefaults } = require('../scripts/publish-city-hero-defaults')
const env = { CITY_HERO_STORAGE: 's3', YC_BUCKET_NAME: 'fixture-media', YC_KEY_ID: 'fixture', YC_SECRET: 'fixture' }
function fixture() {
    const objects = new Map(), puts = []
    let unknown = false, failRead = false, denied = false
    return { objects, puts, setUnknown() { unknown = true }, setFailRead() { failRead = true }, setDenied() { denied = true },
        getObject({ Key }) { return { promise: async () => { if (failRead) throw new Error('Unavailable'); if (!objects.has(Key)) throw Object.assign(new Error('missing'), { code: 'NoSuchKey' }); return { Body: objects.get(Key) } } } },
        putObject(params) {
            const request = { httpRequest: { headers: {} }, on(event, cb) { assert.equal(event, 'build'); cb(); return request },
                async promise() {
                    assert.equal(request.httpRequest.headers['If-None-Match'], '*')
                    puts.push(params)
                    if (denied) throw new Error('denied')
                    if (objects.has(params.Key)) throw Object.assign(new Error('race'), { statusCode: 412 })
                    objects.set(params.Key, params.Body)
                    if (unknown) throw new Error('lost acknowledgement')
                    return {}
                } }
            return request
        }
    }
}
test('production defaults S3 and fails closed without config or with local mode', () => {
    assert.throws(() => createStorage({ env: {}, production: true }), /requires YC_BUCKET_NAME/)
    assert.throws(() => createStorage({ env: { CITY_HERO_STORAGE: 'local' }, production: true }), /requires/)
    assert.throws(() => createStorage({ env: { CITY_HERO_STORAGE: 's3' } }), /requires YC_BUCKET_NAME/)
    assert.throws(() => createStorage({ env: { ...env, YC_BUCKET_NAME: '../unsafe' } }), /requires/)
    assert.throws(() => createStorage({ env: { CITY_HERO_STORAGE: 'typo' } }), /requires/)
    const client = fixture()
    assert.ok(createStorage({ env: { ...env, CITY_HERO_STORAGE: undefined }, production: true, client }))
})
test('S3 uploads use immutable unique safe keys, absolute HTTPS and preserve candidates', async () => {
    const client = fixture(), storage = createStorage({ env, client })
    const first = await storage.upload(Buffer.from('encoded fixture')), second = await storage.upload(Buffer.from('encoded fixture'))
    assert.match(first, /^https:\/\/storage.yandexcloud.net\/fixture-media\/city-hero\/uploads\/[a-f0-9-]{36}\.webp$/)
    assert.notEqual(first, second)
    assert.equal(client.puts[0].ContentType, 'image/webp')
    assert.match(client.puts[0].CacheControl, /immutable/)
    assert.match(client.puts[0].Metadata.sha256, /^[a-f0-9]{64}$/)
    await storage.removeRejected(first)
    assert.equal(client.objects.size, 2)
    await assert.rejects(storage.publish('city-hero/defaults/../escape.webp', Buffer.from('x')), /Invalid/)
})
test('lost write acknowledgement resolves by bytes; failures do not yield URL or blind retry', async () => {
    const client = fixture(); client.setUnknown()
    assert.match(await createStorage({ env, client }).upload(Buffer.from('fixture')), /^https:/)
    assert.equal(client.puts.length, 1)
    const unavailable = fixture(); unavailable.setFailRead()
    await assert.rejects(createStorage({ env, client: unavailable }).upload(Buffer.from('fixture')))
    assert.equal(unavailable.puts.length, 0)
    const denied = fixture(); denied.setDenied()
    await assert.rejects(createStorage({ env, client: denied }).upload(Buffer.from('fixture')), /not confirmed/)
    assert.equal(denied.puts.length, 1)
})
test('defaults validate all before writes, rerun by bytes, reject conflicts, traversal and symlinks', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'city-hero-publish-'))
    t.after(() => fs.rm(directory, { recursive: true, force: true }))
    const manifest = path.join(directory, 'manifest.json')
    const image = await sharp({ create: { width: 8, height: 6, channels: 3, background: 'red' } }).webp().toBuffer()
    await fs.writeFile(path.join(directory, 'fixture.webp'), image)
    await fs.writeFile(manifest, JSON.stringify([{ file: 'fixture.webp' }, { file: 'fixture.webp' }]))
    const client = fixture()
    const dry = await publishDefaults(manifest, { env, client, dryRun: true })
    assert.equal(dry.length, 1); assert.equal(dry[0].status, 'validated'); assert.equal(client.puts.length, 0)
    const first = await publishDefaults(manifest, { env, client })
    assert.equal(first[0].url, 'https://storage.yandexcloud.net/fixture-media/city-hero/defaults/fixture.webp')
    assert.equal((await publishDefaults(manifest, { env, client }))[0].status, 'unchanged')
    assert.equal(client.puts.length, 1)
    client.objects.set('city-hero/defaults/fixture.webp', Buffer.from('different'))
    await assert.rejects(publishDefaults(manifest, { env, client }), /differs/)
    assert.equal(client.puts.length, 1)
    await fs.writeFile(manifest, JSON.stringify([{ file: 'fixture.webp' }, { file: '../outside.webp' }]))
    await assert.rejects(publishDefaults(manifest, { env, client }), /Unsafe/)
    assert.equal(client.puts.length, 1)
    await fs.symlink(path.join(directory, 'fixture.webp'), path.join(directory, 'link.webp'))
    await fs.writeFile(manifest, JSON.stringify([{ file: 'link.webp' }]))
    await assert.rejects(publishDefaults(manifest, { env, client }), /Unsafe/)
    await fs.writeFile(path.join(directory, 'invalid.webp'), 'not webp')
    await fs.writeFile(manifest, JSON.stringify([{ file: 'new.webp' }, { file: 'invalid.webp' }]))
    await fs.writeFile(path.join(directory, 'new.webp'), image)
    await assert.rejects(publishDefaults(manifest, { env, client }))
    assert.equal(client.puts.length, 1)
})
test('concurrent different defaults never overwrite the winning bytes', async () => {
    const client = fixture(), storage = createStorage({ env, client })
    const key = 'city-hero/defaults/race.webp'
    const results = await Promise.allSettled([storage.publish(key, Buffer.from('a')), storage.publish(key, Buffer.from('b'))])
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal(client.objects.get(key).toString(), 'a')
})
test('real SDK sends signed conditional PUT and immutable WebP headers to isolated HTTP provider', async t => {
    const http = require('node:http')
    const AWS = require('aws-sdk')
    const objects = new Map(), calls = []
    const server = http.createServer(async (request, response) => {
        calls.push({ method: request.method, headers: request.headers })
        if (request.method === 'GET') {
            if (!objects.has(request.url)) { response.writeHead(404, { 'Content-Type': 'application/xml' }); response.end('<Error><Code>NoSuchKey</Code></Error>'); return }
            response.end(objects.get(request.url)); return
        }
        assert.equal(request.method, 'PUT')
        assert.equal(request.headers['if-none-match'], '*')
        assert.equal(request.headers['content-type'], 'image/webp')
        assert.match(request.headers.authorization, /SignedHeaders=[^,]*if-none-match/)
        assert.match(request.headers['cache-control'], /immutable/)
        const chunks = []; for await (const chunk of request) chunks.push(chunk)
        objects.set(request.url, Buffer.concat(chunks)); response.end()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const client = new AWS.S3({ endpoint: `http://127.0.0.1:${server.address().port}`, region: 'ru-central1', signatureVersion: 'v4', s3ForcePathStyle: true,
        accessKeyId: 'fixture', secretAccessKey: 'fixture', maxRetries: 0 })
    const storage = createStorage({ env, client })
    const bytes = Buffer.from('fixture provider body')
    assert.match(await storage.upload(bytes), /^https:/)
    assert.equal(calls.map(call => call.method).join(','), 'GET,PUT,GET')
    assert.ok([...objects.values()][0].equals(bytes))
})
