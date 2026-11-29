const router = require('express').Router()
const express = require('express')
const multer = require('multer')
const adminMiddleware = require('../middleware/admin-middleware')
const ApiError = require('../exceptions/api-error')
const service = require('../service/city-hero-service')
// Busboy emits its limit event at equality: reserve one byte/part and enforce
// the inclusive 12 MiB payload ceiling again in the service.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 + 1, files: 1, fields: 1, fieldSize: 16384, parts: 3 } }).single('image')
router.get('/', async (req, res, next) => {
    try { res.set('Cache-Control', 'no-store').json(await service.getAll()) } catch (error) { next(error) }
})
router.get('/:id/history', adminMiddleware, async (req, res, next) => {
    try { res.set('Cache-Control', 'no-store').json(await service.history(req.params.id, req.query.before)) } catch (error) { next(error) }
})
router.put('/:id/visibility', adminMiddleware, (req, res, next) => {
    express.json({ limit: '16kb' })(req, res, error => next(error ? ApiError.BadRequest('Invalid visibility JSON') : undefined))
}, async (req, res, next) => {
    try { res.json(await service.setVisibility(req.params.id, req.body)) } catch (error) { next(error) }
})
router.post('/:id/restore', adminMiddleware, express.json({ limit: '16kb' }), async (req, res, next) => {
    try { res.json(await service.restore(req.params.id, req.body)) } catch (error) { next(error) }
})
router.post('/:id', adminMiddleware, (req, res, next) => upload(req, res, error => {
    if (error) return next(ApiError.BadRequest(error.message))
    next()
}), async (req, res, next) => {
    try {
        let data
        try { data = JSON.parse(req.body.data) } catch { throw ApiError.BadRequest('data must contain valid JSON') }
        res.json(await service.save(req.params.id, data, req.file))
    } catch (error) { next(error) }
})
router.delete('/:id', adminMiddleware, express.json({ limit: '16kb' }), async (req, res, next) => {
    try { res.json(await service.save(req.params.id, req.body, null, true)) } catch (error) { next(error) }
})
module.exports = router
