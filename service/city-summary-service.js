const mongoose = require('mongoose')
const Location = require('../models/location-model')
const ApiError = require('../exceptions/api-error')

function validateId(id) {
    if (!mongoose.isObjectIdOrHexString(id)) throw ApiError.BadRequest('Invalid city id')
}

async function getById(id) {
    validateId(id)
    const city = await Location.findById(id)
    if (!city) throw ApiError.NotFound('City not found')
    return city
}

async function save(id, data) {
    validateId(id)
    if (!data || Array.isArray(data) || typeof data !== 'object' ||
        Object.keys(data).some(key => !['summary', 'expectedSummary'].includes(key)) ||
        typeof data.summary !== 'string' || typeof data.expectedSummary !== 'string' ||
        Array.from(data.summary).length > 600 || Array.from(data.expectedSummary).length > 600) {
        throw ApiError.BadRequest('summary and expectedSummary must be strings of at most 600 Unicode characters')
    }
    // Existing cities may predate the field. Compare and write atomically so a
    // concurrent editor cannot silently overwrite a newer value.
    const expected = data.expectedSummary === ''
        ? { $or: [{ summary: '' }, { summary: { $exists: false } }] }
        : { summary: data.expectedSummary }
    const city = await Location.findOneAndUpdate(
        { _id: id, ...expected }, { $set: { summary: data.summary } },
        { new: true, runValidators: true }
    )
    if (city) return { summary: city.summary }
    if (!await Location.exists({ _id: id })) throw ApiError.NotFound('City not found')
    throw new ApiError(409, 'Описание города уже изменено. Обновите страницу и повторите правку.')
}

module.exports = { getById, save }
