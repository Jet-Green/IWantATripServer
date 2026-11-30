const ApiError = require('../exceptions/api-error')

module.exports = function (err, req, res, next) {
    if (req.method === 'PUT' && /^\/location\/city-summary\/[^/]+\/?$/.test(req.originalUrl.split('?')[0]) && err.type === 'entity.parse.failed') {
        return res.status(400).json({ message: 'Invalid summary JSON', errors: [] })
    }
    if (err instanceof ApiError) {
        return res.status(err.status).json({ message: err.message, errors: err.errors });
    }

    return res.status(500).json({ message: 'Непредвиденная ошибка' })
}
