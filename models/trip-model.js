const { Schema, model } = require('mongoose')

const LocationModel = require('./location-model')

const LocationSchema = LocationModel.schema

const TripSchema = new Schema({
    name: { type: String },
    slug: { type: String, index: true },
    slugAliases: { type: [String], index: true, default: undefined },
    start: { type: Number },
    end: { type: Number },
    timezoneOffset: { type: Number },
    maxPeople: { type: Number },
    duration: { type: String },
    images: { type: Array },
    // Оригинальные URL фото из фотобанка, обрезанные копии которых использованы в туре
    // (нужно для корректного usageCount при удалении тура)
    usedPhotobankUrls: { type: [String], default: [] },
    pdfs: { type: Array },
    tripRoute: { type: String },
    distance: { type: String },
    cost: { type: Array },
    offer: { type: String },
    description: { type: String },
    dayByDayDescription: { type: [String] },
    rejected: { type: Boolean, default: false },

    startLocation: { type: Object },
    includedLocations: {
        type: Object,
    },
    locationNames: [LocationSchema],

    tripType: { type: String },
    fromAge: { type: String },
    // меняет только пользователь
    isHidden: { type: Boolean, default: false },
    // меняет модератор
    isModerated: { type: Boolean, default: false },
    billsList: { type: [Schema.Types.ObjectId], ref: 'Bill' },
    author: { type: Schema.Types.ObjectId, ref: 'User' },
    bonuses: Array,
    loyalty: {
        enabled: { type: Boolean, default: false },
        type: { type: String, enum: ['discount', 'free_services'], default: 'discount' },
        discount: {
            minProfit: { type: Number, default: null },
            fixationDay: { type: Number, default: null },
            baseDiscountPercent: { type: Number, default: null },
            isFixed: { type: Boolean, default: false },
            fixedDiscountPerPerson: { type: Number, default: 0 },
            currentDiscountPerPerson: { type: Number, default: 0 },
            maxDiscountPerPerson: { type: Number, default: 0 },
            paymentOrder: {
                type: String,
                enum: ['20/80', '30/70', '40/60', '50/50', '60/40', '70/30', '80/20'],
                default: '50/50',
            },
        },
        freeServices: {
            levels: {
                type: [
                    {
                        peopleCount: { type: Number, default: null },
                        service: { type: String, default: '' },
                        _id: false,
                    }
                ],
                default: [],
            },
        },
    },

    moderationMessage: { type: String, },
    partner: { type: String, },
    canSellPartnerTour: { type: Boolean, default: false },
    children:
        [
            {
                _id: {
                    type: Schema.Types.ObjectId, ref: 'Trip'
                },
                start: Number,
                end: Number
            }
        ],
    parent: { type: Schema.Types.ObjectId, ref: 'Trip' },
    returnConditions: String,
    includedInPrice: String,
    paidExtra: String,
    travelRequirement: String,
    transports: {
        type: [Object]
    },
    createdDay: { type: Number },
    userComment: { type: String },
    places: [{
        type: Schema.Types.ObjectId, ref: 'Place', required: false,
    }],
    tinkoffContract: {
        ShopCode: Number,
        Name: String,
        Inn: String,
        Phones: Array,
    },
    isCatalog: { type: Boolean, default: false },
    calculator: { type: Schema.Types.ObjectId, ref: 'TripCalc', required: false, default: null },
    additionalServices: {
        type: [
            { name: String, price: Number }
        ],
        default: [],
        required: false
    },
    tripRegion: String,

    /**
     * Акция «оплата по СБП через ЮKassa».
     * Запрос и решение разведены намеренно: раньше автор включал акцию сам,
     * а модератор её только видел. Теперь автор может лишь попросить.
     */
    /** Автор запросил акцию — меняется из формы тура */
    privetMirYookassaRequested: { type: Boolean, default: false },
    /** Акция разрешена. Ставится ТОЛЬКО модератором, из формы тура не принимается */
    privetMirYookassaEnabled: { type: Boolean, default: false },
    /** Кто и когда решил, и что ответил автору при отказе */
    privetMirYookassaDecision: {
        decidedAt: Date,
        decidedBy: String,
        comment: String,
    },
})
TripSchema.index({ start: 1 });
TripSchema.index({ author: 1, start: 1, _id: 1 });
module.exports = model('Trip', TripSchema);
