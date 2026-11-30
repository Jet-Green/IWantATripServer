const Router = require('express').Router
const authMiddleware = require('../middleware/auth-middleware')
const MULTER = require('multer')

const locationController = require('../controllers/location-controller')

const router = Router()
const summaryService = require('../service/city-summary-service')
const adminMiddleware = require('../middleware/admin-middleware')

router.get('/get-by-id/:id', async (req, res, next) => {
    try { res.set('Cache-Control', 'no-store').json(await summaryService.getById(req.params.id)) }
    catch (error) { next(error) }
})
router.put('/city-summary/:id', (req, res, next) => {
    adminMiddleware(req, res, error => {
        // Keep legacy photo routes' statuses intact while exposing HTTP 403 here.
        if (error?.message === 'Нет прав администратора') error.status = 403
        next(error)
    })
}, async (req, res, next) => {
    try { res.json(await summaryService.save(req.params.id, req.body)) }
    catch (error) { next(error) }
})

router.get('/get-all', locationController.getAll)
router.get('/search', locationController.searchLocation)
router.post('/select-user-location', locationController.selectUserLocation)
router.post('/create-location',authMiddleware,locationController.createLocation)
router.post('/upload-image', MULTER().any(), authMiddleware, locationController.uploadImage)
router.post('/delete-photo',authMiddleware,locationController.deletePhotoFromLocation)


module.exports = router

module.exports = router
