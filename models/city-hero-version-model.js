const { Schema, model } = require('mongoose')
// Only previously observed committed heads are archived, never candidates.
const schema = new Schema({
    _id: String,
    cityId: { type: String, required: true },
    sequence: { type: Number, required: true },
    revision: { type: String, required: true },
    parentRevision: { type: String, required: true },
    createdAt: { type: Date, default: null },
    action: { type: String, required: true },
    state: { type: Schema.Types.Mixed, required: true },
    restoredFrom: String,
}, { versionKey: false })
schema.index({ cityId: 1, sequence: -1 }, { unique: true })
module.exports = model('CityHeroArchive', schema)
