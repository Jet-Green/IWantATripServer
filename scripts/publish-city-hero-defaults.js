#!/usr/bin/env node
const fs = require('node:fs/promises')
const path = require('node:path')
const sharp = require('sharp')
const { createStorage, cloudConfig } = require('../service/city-hero-storage')
async function readManifest(manifestPath) {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    if (!Array.isArray(manifest) || !manifest.length) throw new Error('Manifest must be a nonempty array')
    const directory = await fs.realpath(path.dirname(manifestPath))
    const files = new Map()
    for (const entry of manifest) {
        const name = entry?.file
        if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.webp$/.test(name)) throw new Error('Unsafe manifest filename')
        if (files.has(name)) continue
        const filename = path.join(directory, name)
        const stat = await fs.lstat(filename)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 12 * 1024 * 1024 || await fs.realpath(filename) !== filename) throw new Error(`Unsafe image file: ${name}`)
        const buffer = await fs.readFile(filename)
        const metadata = await sharp(buffer, { limitInputPixels: 40000000 }).metadata()
        if (metadata.format !== 'webp' || (metadata.pages || 1) > 1) throw new Error(`Invalid WebP: ${name}`)
        // Decode completely before any cloud write; metadata alone misses truncated pixels.
        await sharp(buffer, { limitInputPixels: 40000000 }).raw().toBuffer()
        files.set(name, buffer)
    }
    return files
}
async function publishDefaults(manifestPath, { env = process.env, client, dryRun = false } = {}) {
    const files = await readManifest(manifestPath)
    const { baseUrl } = cloudConfig(env)
    const storage = dryRun ? null : createStorage({ env: { ...env, CITY_HERO_STORAGE: 's3' }, client })
    const results = []
    for (const [file, buffer] of files) {
        const key = `city-hero/defaults/${file}`
        results.push({ file, ...(dryRun ? { status: 'validated', url: `${baseUrl}/${key}` } : await storage.publish(key, buffer)) })
    }
    return results
}
async function main() {
    const args = process.argv.slice(2)
    let manifest, envFile, dryRun = false
    while (args.length) {
        const flag = args.shift()
        if (flag === '--manifest' && args[0]) manifest = args.shift()
        else if (flag === '--env' && args[0]) envFile = args.shift()
        else if (flag === '--dry-run') dryRun = true
        else throw new Error('Usage: --manifest /path/to/manifest.json [--env /path/to/production.env] [--dry-run]')
    }
    if (!manifest) throw new Error('--manifest is required')
    if (envFile) {
        const result = require('dotenv').config({ path: path.resolve(envFile) })
        if (result.error) throw new Error('Cannot load requested environment file')
    }
    const results = await publishDefaults(path.resolve(manifest), { dryRun })
    process.stdout.write(`${JSON.stringify({ count: results.length, results }, null, 2)}\n`)
}
if (require.main === module) main().catch(error => {
    // Provider errors can contain credentials/request data: emit only curated errors.
    const safe = /^(?:Usage:|--manifest|Cannot load|Manifest must|Unsafe |Invalid WebP:|City hero |Existing city hero |Production requires)/.test(error.message)
    console.error(safe ? error.message : 'City hero publication failed; check manifest, environment and bucket access')
    process.exitCode = 1
})
module.exports = { readManifest, publishDefaults }
