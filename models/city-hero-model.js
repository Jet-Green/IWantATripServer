const { Schema, model } = require('mongoose')
// Tombstones retain revision so a stale first-write cannot resurrect deleted data.
module.exports = model('CityHero', new Schema({
    _id: { type: Schema.Types.ObjectId, ref: 'Location' },
    revision: { type: String, required: true },
    history: { type: Schema.Types.Mixed },
    value: { type: Schema.Types.Mixed, required: true },
}, { timestamps: true }))
