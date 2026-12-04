const TripModel = require("../models/trip-model.js");
const TripCalcModel = require("../models/trip-calc-model.js");
const UserModel = require("../models/user-model.js");
const BillModel = require("../models/bill-model.js");
const LocationModel = require("../models/location-model.js");
const PhotobankPhoto = require("../models/photobank-photo-model");

// Учёт использования фото из фотобанка (публикация/счётчики использования)
const {
  PUBLIC_PHOTOBANK_FILTER,
  incrementPhotobankUsage,
  decrementPhotobankUsage,
  syncPhotobankUsageDiff,
} = require("./photos-service");

const ApiError = require("../exceptions/api-error.js");
const tokenService = require("../service/token-service");

const multer = require("../middleware/multer-middleware");
const UserService = require("./user-service");

const { sendMail } = require("../middleware/mailer");

const LocationService = require("./location-service.js");

const { generateUniqueSlug } = require("./slug-util.js");

const _ = require("lodash");

const sanitizeHtml = require('sanitize-html');
const { default: mongoose } = require("mongoose");
function sanitize(input) {
  return sanitizeHtml(input, {
    allowedTags: ['b', 'i', 'em', 'strong', 'a', 'p', 'ul', 'ol', 'li', 'br'],
    allowedAttributes: {
      'a': ['href', 'target', 'rel'], // Разрешаем только ссылки и их атрибуты
      'img': ['src', 'alt', 'title', 'width', 'height'] // Разрешаем изображения и их атрибуты
    },
    allowedSchemes: ['http', 'https', 'data'], // Запрещаем потенциально опасные схемы (например, javascript:)
    allowedSchemesByTag: {
      img: ['http', 'https', 'data'] // Специально для тегов <img>
    },
    // Предотвращаем JavaScript-инъекции
    enforceHtmlBoundary: true
  })
}

function assertValidTripDates(start, end) {
  if (typeof start !== 'number' || typeof end !== 'number' || isNaN(start) || isNaN(end)) {
    throw ApiError.BadRequest('Не заданы даты начала и окончания тура');
  }
  if (end < start) {
    throw ApiError.BadRequest('Дата окончания тура не может быть раньше даты начала');
  }
}

// Подсчёт фактических участников по всем датам тура
async function getActualParticipants(trip) {
  const tripIds = [trip._id]
  if (trip.children && trip.children.length) {
    for (const child of trip.children) {
      tripIds.push(child._id || child)
    }
  } else if (trip.parent) {
    const parent = await TripModel.findById(trip.parent, { children: 1 })
    if (parent && parent.children) {
      for (const child of parent.children) {
        const childId = child._id || child
        if (String(childId) !== String(trip._id)) {
          tripIds.push(childId)
        }
      }
    }
  }
  const bills = await BillModel.find({ tripId: { $in: tripIds } }, { cart: 1 })
  let count = 0
  for (const bill of bills) {
    for (const item of bill.cart || []) {
      count += Number(item.count || 0)
    }
  }
  return count
}

// Расчёт clearProfit при заданном кол-ве туристов (формула PriceCalc)
// fallbackPrice — цена за человека из trip.cost, используется если в калькуляторе tourePrice не задана
function computeClearProfit(calc, tourists, fallbackPrice = 0) {
  const individualCost = (calc.individualCost || []).reduce(
    (sum, item) => sum + Number(item.price || 0), 0
  )
  const groupCost = (calc.groupCost || []).reduce(
    (sum, item) => sum + Number(item.price || 0), 0
  )
  let transportCostValue = 0
  if (calc.transportCost && calc.transportCost.length) {
    const sorted = [...calc.transportCost].sort((a, b) => a.price - b.price)
    for (const t of sorted) {
      if (t.capacity >= tourists) {
        transportCostValue = Number(t.price || 0)
        break
      }
    }
  }
  const commissionState = Number(calc.commissionState || 0)
  const tourePrice = Number(calc.tourePrice || 0) || fallbackPrice
  const cost = individualCost * tourists + groupCost + transportCostValue
  const totalPrice = Math.round(tourists * tourePrice)
  const profit = Math.round(totalPrice - cost)
  const commission = Math.round((totalPrice * commissionState) / 100)
  return Math.round(profit - commission)
}

function computeBaseDiscountPerPerson(pricePerPerson, baseDiscountPercent) {
  const normalizedPrice = Number(pricePerPerson)
  const normalizedPercent = Number(baseDiscountPercent)
  if (!Number.isFinite(normalizedPrice) || normalizedPrice <= 0) {
    return 0
  }
  if (!Number.isFinite(normalizedPercent) || normalizedPercent <= 0) {
    return 0
  }
  return Math.max(0, Math.round((normalizedPrice * normalizedPercent) / 100))
}

function resolvePricePerPersonForDiscount(trip, calc) {
  const calculatorPrice = Number(calc?.tourePrice || 0)
  if (Number.isFinite(calculatorPrice) && calculatorPrice > 0) {
    return calculatorPrice
  }

  if (trip?.cost && trip.cost.length > 0) {
    const firstPositiveCost = trip.cost
      .map(c => Number(c.price || 0))
      .find(price => Number.isFinite(price) && price > 0)
    if (Number.isFinite(firstPositiveCost) && firstPositiveCost > 0) {
      return firstPositiveCost
    }
  }

  return 0
}

// Расчёт фиксированной скидки (формула как в виджете calculateDiscount)
async function calculateFixedDiscount(trip) {
  const minProfit = trip.loyalty.discount.minProfit
  const baseDiscountPercent = trip.loyalty.discount.baseDiscountPercent
  const hasMinProfit = minProfit !== null && minProfit !== undefined && Number.isFinite(Number(minProfit))
  const hasBaseDiscount = baseDiscountPercent && baseDiscountPercent > 0

  if (!hasMinProfit && !hasBaseDiscount) {
    return 0
  }
  let calc = null
  if (trip.calculator) {
    const calcId = trip.calculator._id || trip.calculator
    calc = await TripCalcModel.findById(calcId)
  }
  const canUseMinProfit = hasMinProfit && Boolean(calc)
  const pricePerPerson = resolvePricePerPersonForDiscount(trip, calc)

  // Лимит: суммарная скидка не более secondPaymentFraction от цены
  const paymentOrder = trip.loyalty.discount.paymentOrder || '50/50'
  const [firstPart] = paymentOrder.split('/').map(Number)
  const secondPaymentFraction = (100 - firstPart) / 100
  const maxTotalDiscount = Math.round(pricePerPerson * secondPaymentFraction)

  // Базовая скидка — процент от цены, но не более лимита
  const baseDiscount = hasBaseDiscount
    ? Math.min(computeBaseDiscountPerPerson(pricePerPerson, baseDiscountPercent), maxTotalDiscount)
    : 0

  // Остаток лимита после базовой скидки — столько можно дать за кол-во людей
  const remainingCap = maxTotalDiscount - baseDiscount

  // Скидка по минимальной прибыли (фактические участники)
  let profitDiscount = 0
  if (canUseMinProfit) {
    const actualParticipants = await getActualParticipants(trip)
    if (actualParticipants > 0) {
      const clearProfit = computeClearProfit(calc, actualParticipants, pricePerPerson)
      if (clearProfit > Number(minProfit)) {
        const rawDiscount = Math.max(0, Math.round((clearProfit - Number(minProfit)) / actualParticipants))
        profitDiscount = Math.min(rawDiscount, remainingCap)
      }
    }
  }

  const fixedDiscountPerPerson = profitDiscount + baseDiscount

  await TripModel.findByIdAndUpdate(trip._id, {
    'loyalty.discount.fixedDiscountPerPerson': fixedDiscountPerPerson
  })
  trip.loyalty.discount.fixedDiscountPerPerson = fixedDiscountPerPerson

  return fixedDiscountPerPerson
}

// Динамический перерасчёт скидки (формула как в виджете calculateDiscount)
async function computeDiscountEstimates(trip) {
  if (!trip?.loyalty?.enabled || trip.loyalty.type !== 'discount') return
  if (!trip.loyalty.discount) trip.loyalty.discount = {}

  if (trip.loyalty.discount.isFixed) {
    const fixed = trip.loyalty.discount.fixedDiscountPerPerson || 0
    trip.loyalty.discount.currentDiscountPerPerson = fixed
    trip.loyalty.discount.maxDiscountPerPerson = fixed
    return
  }

  trip.loyalty.discount.currentDiscountPerPerson = 0
  trip.loyalty.discount.maxDiscountPerPerson = 0

  const minProfit = trip.loyalty.discount.minProfit
  const baseDiscountPercent = trip.loyalty.discount.baseDiscountPercent
  const hasMinProfit = minProfit !== null && minProfit !== undefined && Number.isFinite(Number(minProfit))
  const hasBaseDiscount = baseDiscountPercent && baseDiscountPercent > 0
  if (!hasMinProfit && !hasBaseDiscount) return

  let calc = null
  if (trip.calculator) {
    const calcId = trip.calculator?._id || trip.calculator
    if (calcId) {
      calc = await TripCalcModel.findById(calcId)
    }
  }
  const canUseMinProfit = hasMinProfit && Boolean(calc)

  const paymentOrder = trip.loyalty.discount.paymentOrder || '50/50'
  const [firstPart] = paymentOrder.split('/').map(Number)
  const secondPaymentFraction = (100 - firstPart) / 100
  const pricePerPerson = resolvePricePerPersonForDiscount(trip, calc)

  // Лимит: суммарная скидка не более secondPaymentFraction от цены
  const maxTotalDiscount = Math.round(pricePerPerson * secondPaymentFraction)

  // Базовая скидка — процент от цены, но не более лимита
  const baseDiscount = hasBaseDiscount
    ? Math.min(computeBaseDiscountPerPerson(pricePerPerson, baseDiscountPercent), maxTotalDiscount)
    : 0

  // Остаток лимита после базовой скидки — столько можно дать за кол-во людей
  const remainingCap = maxTotalDiscount - baseDiscount

  // Скидка за кол-во людей: излишек прибыли, но не более остатка лимита
  const actualParticipants = await getActualParticipants(trip)
  let profitDiscount = 0

  if (canUseMinProfit && actualParticipants > 0) {
    const clearProfit = computeClearProfit(calc, actualParticipants, pricePerPerson)
    if (clearProfit > Number(minProfit)) {
      const rawDiscount = Math.max(0, Math.round((clearProfit - Number(minProfit)) / actualParticipants))
      profitDiscount = Math.min(rawDiscount, remainingCap)
    }
  }

  trip.loyalty.discount.currentDiscountPerPerson = profitDiscount + baseDiscount

  // Максимальная скидка
  let realisticMax = maxTotalDiscount
  const maxPeople = Number(trip.maxPeople || 0)
  if (canUseMinProfit && maxPeople > 0) {
    const maxClearProfit = computeClearProfit(calc, maxPeople, pricePerPerson)
    let maxProfitDiscount = 0
    if (maxClearProfit > Number(minProfit)) {
      maxProfitDiscount = Math.max(0, Math.round((maxClearProfit - Number(minProfit)) / maxPeople))
    }
    realisticMax = Math.min(maxProfitDiscount + baseDiscount, maxTotalDiscount)
  }
  trip.loyalty.discount.maxDiscountPerPerson = realisticMax
}

async function applyLoyaltyDiscountFixation(trip) {
  if (!trip || !trip.loyalty) {
    return
  }
  if (!trip.loyalty.discount) {
    trip.loyalty.discount = {}
  }
  if (!trip.loyalty.enabled || trip.loyalty.type !== 'discount') {
    trip.loyalty.discount.isFixed = false
    return
  }
  const fixationDay = Number(trip.loyalty.discount.fixationDay)
  const startTimestamp = Number(trip.start)
  if (!Number.isFinite(fixationDay) || !Number.isFinite(startTimestamp)) {
    trip.loyalty.discount.isFixed = false
    await computeDiscountEstimates(trip)
    return
  }
  const startDate = new Date(startTimestamp)
  startDate.setHours(0, 0, 0, 0)
  const fixationAt = startDate.getTime() - fixationDay * 86400000
  const newIsFixed = Date.now() >= fixationAt

  const wasFixed = trip.loyalty.discount.isFixed
  if (wasFixed !== newIsFixed) {
    trip.loyalty.discount.isFixed = newIsFixed
    await TripModel.findByIdAndUpdate(trip._id, {
      'loyalty.discount.isFixed': newIsFixed
    })
  }
  // Считаем фиксированную скидку только один раз — в момент перехода в isFixed
  if (newIsFixed && !wasFixed) {
    await calculateFixedDiscount(trip)
  }
  await computeDiscountEstimates(trip)
}

module.exports = {
  async createManyByDates({ dates, parentId }) {
    for (let d of dates) {
      assertValidTripDates(d.start, d.end);
    }
    let parent = await TripModel.findById(parentId);

    let createdIds = [];
    for (let d of dates) {
      let r = await TripModel.create({
        start: d.start,
        end: d.end,
        parent: parentId,
        author: d.author,
        isModerated: parent.isModerated,
        // Акцию в выезд не копируем: при оплате она читается у основного тура
        // (см. yookassa-trip-payment-service). Копия устаревала бы при каждом
        // новом решении модератора.
        slug: await generateUniqueSlug(parent.name),
      });
      parent.children.push({ _id: r._id, start: d.start, end: d.end });
      createdIds.push(r._id);
    }

    await parent.save();

    return createdIds;
  },
  async deletePayment(_id) {
    let bill = await BillModel.findById(_id);

    await TripModel.findOneAndUpdate(
      { _id: bill.tripId },
      { $pull: { billsList: { $eq: bill._id } } }
    );

    await bill.deleteOne();
    return
  },
  async setPayment(bill) {
    return await BillModel.findByIdAndUpdate(bill.bill._id, {
      $inc: { 'payment.amount': bill.bill.payment.amount },
      $push: { 'payment.documents': bill.doc }
    })
  },
  // Для информации о туре в кабинете
  async getFullTripById(_id, token) {

    const userData = tokenService.validateAccessToken(token);
    if (!userData) {
      throw ApiError.UnauthorizedError();
    }
    let trip = await TripModel.findById(_id)
      .populate('author', { fullinfo: 1 }).populate('parent')
      .populate({
        path: 'children._id',
        populate: {
          path: 'billsList',
          select: {
            cart: 1,
            payment: 1,
            userInfo: 1,
            touristsList: 1,
            tinkoff: 1,
            selectedStartLocation: 1,
            userComment: 1,
            additionalServices: 1,
          }
        },
        select: { start: 1, end: 1, billsList: 1, touristsList: 1, selectedStartLocation: 1 },
      }).populate('places')
    if (trip.author._id.toString() != userData._id) {
      throw ApiError.NotAccess();
    }

    if (trip.parent) {
      let originalId = trip._id
      let parentId = trip.parent._id
      let { start, end, billsList } = trip
      let isModerated = trip.parent.isModerated
      let rejected = trip.parent.rejected

      Object.assign(trip, trip.parent)
      trip.parent = parentId
      trip.children = []
      trip._id = originalId
      trip.start = start
      trip.end = end
      trip.isModerated = isModerated
      trip.rejected = rejected
      trip.billsList = billsList
    }

    await trip.populate("billsList", {
      cart: 1,
      additionalServices: 1,
      payment: 1,
      userInfo: 1,
      touristsList: 1,
      selectedStartLocation: 1,
      tinkoff: 1,
      userComment: 1,
      seats: 1,
      date: 1,
    });
    await applyLoyaltyDiscountFixation(trip)

    return trip;
  },
  // Для информации о туре для клиентов
  async getTripById(_id) {
    let trip = await TripModel.findById(_id)
      .populate('author', { fullinfo: 1 }).populate('parent')
      .populate({
        path: 'children._id',
        populate: {
          path: 'billsList',
          select: {
            cart: 1,
            // payment: 1,
            // userInfo: 1,
            // touristsList: 1,
            // tinkoff: 1,
            // selectedStartLocation: 1,
            // userComment: 1,
            // additionalServices: 1,
          }
        },
        select: { start: 1, end: 1, billsList: 1, touristsList: 1, selectedStartLocation: 1 },
      }).populate('places')
    if (trip.parent) {
      let originalId = trip._id
      let parentId = trip.parent._id
      let { start, end, billsList } = trip
      let isModerated = trip.parent.isModerated
      let rejected = trip.parent.rejected

      Object.assign(trip, trip.parent)
      trip.parent = parentId
      trip.children = []
      trip._id = originalId
      trip.start = start
      trip.end = end
      trip.isModerated = isModerated
      trip.rejected = rejected
      trip.billsList = billsList
    }

    await trip.populate("billsList", {
      cart: 1,
      // additionalServices: 1,
      // payment: 1,
      // userInfo: 1,
      // touristsList: 1,
      // selectedStartLocation: 1,
      // tinkoff: 1,
      // userComment: 1,
      // seats: 1,
      // date: 1,
    });
    await applyLoyaltyDiscountFixation(trip)

    return trip;
  },
  async getCustomers(customersIds) {
    let query = [];

    for (let cid of customersIds) {
      query.push({ _id: cid });
    }

    let customersFromDB = await UserModel.find({ $or: query });

    let usersToSend = [];
    for (let user of customersFromDB) {
      usersToSend.push({
        fullname: user.fullinfo.fullname,
        type: user.fullinfo.type,
        phone: user.fullinfo.phone,
      });
    }

    return usersToSend;
  },
  async buyTrip(req) {
    let tripId = req.query._id;
    let bill = req.body.bill;

    if (bill.seats) {
      let bill_same_seats = await BillModel.find({
        tripId,
        seats: { $in: bill.seats },
      });
      let same_seats = bill_same_seats.map((bill) => bill.seats).flat();
      same_seats = Array.from(new Set(same_seats));
      if (same_seats.length)
        throw ApiError.BadRequest(
          `Мест${same_seats.length === 1 ? "о" : "а"} ${same_seats.join(
            ", "
          )} уже куплен${same_seats.length === 1 ? "о" : "ы"}`
        );
    }

    let billFromDb = await BillModel.create(bill);

    await TripModel.findOneAndUpdate(
      { _id: tripId },
      { $push: { billsList: billFromDb._id } }
    );

    let userId = bill.userInfo._id;
    return {
      billId: billFromDb._id,
      userCallback: await UserModel.findOneAndUpdate(
        { _id: userId },
        {
          $push: { boughtTrips: billFromDb._id },
          $set: {
            "fullinfo.phone": bill.userInfo.phone,
            "fullinfo.fullname": bill.userInfo.fullname,
          },
        }
      ),
    };
  },
  async payTinkoffBill({ billId, tinkoffData, confirmedPreviousAmount }) {
    if (confirmedPreviousAmount && confirmedPreviousAmount > 0) {
      await BillModel.findByIdAndUpdate(billId, {
        $inc: { 'payment.amount': confirmedPreviousAmount }
      });
    }
    return BillModel.findByIdAndUpdate(billId, { tinkoff: tinkoffData });
  },
  async insertOne(trip) {
    assertValidTripDates(trip.start, trip.end);
    trip.slug = await generateUniqueSlug(trip.name);
    if (trip.calculatorData) {
      const calc = await TripCalcModel.create(trip.calculatorData)
      trip.calculator = calc._id
      delete trip.calculatorData
    }
    return TripModel.create(trip);
  },
  async updateOne(trip) {
    assertValidTripDates(trip.start, trip.end);
    let _id = trip._id;
    delete trip._id;

    let oldTrip = await TripModel.findById(_id);

    // slug перегенерируется при смене названия, иначе сохраняем прежний
    if (trip.name && trip.name !== oldTrip.name) {
      trip.slug = await generateUniqueSlug(trip.name, _id);
    } else {
      trip.slug = oldTrip.slug;
    }
    // Сохраняем дополнительные адреса при перезаписи тура из формы редактирования.
    trip.slugAliases = oldTrip.slugAliases;

    if (trip.calculatorData) {
      if (oldTrip.calculator) {
        const calcId = oldTrip.calculator._id || oldTrip.calculator
        await TripCalcModel.findByIdAndUpdate(calcId, trip.calculatorData)
        trip.calculator = calcId
      } else {
        const calc = await TripCalcModel.create(trip.calculatorData)
        trip.calculator = calc._id
      }
      delete trip.calculatorData
    }

    if (trip.startLocation && trip.startLocation != "") {
      trip.startLocation = await LocationService.createLocation(
        trip.startLocation
      );
      trip.locationNames[0] = trip.startLocation;
      trip.includedLocations.coordinates[0] = trip.startLocation.coordinates;
    }
    else {
      trip.startLocation = null
      trip.includedLocations = null
      trip.locationNames = null
    }

    trip.description = sanitize(trip.description)

    let imagesToDelete = [];
    for (let oldImg of oldTrip.images) {
      let isOldImg = true;
      for (let newImg of trip.images) {
        if (newImg == oldImg) {
          isOldImg = false;
        }
      }
      if (isOldImg) {
        imagesToDelete.push(oldImg);
      }
    }
    multer.deleteImages(imagesToDelete);

    // Синхронизируем счётчики использования фотобанка: добавленные/удалённые фото
    await syncPhotobankUsageDiff(oldTrip.images || [], trip.images || []);

    oldTrip.overwrite(trip);

    const savedTrip = await oldTrip.save();
    await applyLoyaltyDiscountFixation(savedTrip)
    return savedTrip;
  },
  async updateTripImagesUrls(_id, filenames) {
    const trip = await TripModel.findById(_id);
    for (let f of filenames) {
      let isUnique = true;
      for (let i = 0; i < trip.images.length; i++) {
        if (trip.images[i] == f) {
          isUnique = false;
          break;
        }
      }
      if (isUnique) {
        trip.images.push(f);
      }
    }
    return trip.save();
  },

  /**
   * Добавить к туру готовые URL из фотобанка (должны существовать в коллекции photobankphotos
   * и быть опубликованы). Проверяется автор тура.
   * @param {string} tripId
   * @param {string[]} urls
   * @param {string} userId
   */
  async pushPhotobankImageUrlsIfOwned(tripId, urls, userId) {
    // Нормализуем и дедуплицируем входящие URL
    const uniq = [
      ...new Set(
        (urls || [])
          .filter((u) => typeof u === "string")
          .map((u) => u.trim())
          .filter(Boolean)
      ),
    ];
    if (!uniq.length) {
      return { count: 0 };
    }

    // Все переданные URL должны быть опубликованными фото из фотобанка
    const n = await PhotobankPhoto.countDocuments({
      $and: [PUBLIC_PHOTOBANK_FILTER, { url: { $in: uniq } }],
    });
    if (n !== uniq.length) {
      const err = new Error(
        "Можно использовать только опубликованные фото из фотобанка"
      );
      err.statusCode = 400;
      throw err;
    }

    // Проверяем существование тура и права автора
    const trip = await TripModel.findById(tripId).select("author").lean();
    if (!trip) {
      const err = new Error("Тур не найден");
      err.statusCode = 404;
      throw err;
    }
    if (String(trip.author) !== String(userId)) {
      const err = new Error("Нет прав на редактирование");
      err.statusCode = 403;
      throw err;
    }

    // Вычисляем реально новые URL (которых ещё нет в изображениях тура)
    const tripBefore = await TripModel.findById(tripId).select("images").lean();
    const existing = new Set((tripBefore?.images || []).map(String));
    const newUrls = uniq.filter((u) => !existing.has(u));

    // updateTripImagesUrls уже дедуплицирует при добавлении
    await this.updateTripImagesUrls(tripId, uniq);
    if (newUrls.length) {
      await incrementPhotobankUsage(newUrls);
    }
    return { count: uniq.length };
  },

  /**
   * Отмечает фото из фотобанка как использованные в туре (usageCount++), НЕ добавляя
   * сам URL в images (в тур попадает обрезанная копия как обычное изображение).
   * Оригинальные URL сохраняются в trip.usedPhotobankUrls, чтобы при удалении тура
   * можно было корректно уменьшить usageCount.
   */
  async markPhotobankUsedIfOwned(tripId, urls, userId) {
    const uniq = [
      ...new Set(
        (urls || [])
          .filter((u) => typeof u === "string")
          .map((u) => u.trim())
          .filter(Boolean)
      ),
    ];
    if (!uniq.length) {
      return { count: 0 };
    }

    // Все переданные URL должны быть опубликованными фото из фотобанка
    const n = await PhotobankPhoto.countDocuments({
      $and: [PUBLIC_PHOTOBANK_FILTER, { url: { $in: uniq } }],
    });
    if (n !== uniq.length) {
      const err = new Error(
        "Можно использовать только опубликованные фото из фотобанка"
      );
      err.statusCode = 400;
      throw err;
    }

    // Проверяем существование тура и права автора
    const trip = await TripModel.findById(tripId)
      .select("author usedPhotobankUrls")
      .lean();
    if (!trip) {
      const err = new Error("Тур не найден");
      err.statusCode = 404;
      throw err;
    }
    if (String(trip.author) !== String(userId)) {
      const err = new Error("Нет прав на редактирование");
      err.statusCode = 403;
      throw err;
    }

    const existing = new Set((trip.usedPhotobankUrls || []).map(String));
    const newUrls = uniq.filter((u) => !existing.has(u));
    if (newUrls.length) {
      await TripModel.findByIdAndUpdate(tripId, {
        $addToSet: { usedPhotobankUrls: { $each: newUrls } },
      });
      await incrementPhotobankUsage(newUrls);
    }
    return { count: newUrls.length };
  },

    /**
     * Обновляет seats у счета по billId
     * @param {{ billId: string, seats: string[] }} param0
     */
    async updateBillSeats({ billId, seats }) {
      return await BillModel.findByIdAndUpdate(billId, { $set: { seats: seats } }, { new: true });
    },
  async deleteMany() {
    return
    return TripModel.deleteMany({});
  },
 async deleteOne(_id, s3) {
  try {
    let tripToDelete = await TripModel.findById(_id);

    if (!tripToDelete) {
      throw ApiError.NotFound("Trip not found");
    }

    // if bought by user
    if (tripToDelete.billsList.length > 0) {
      throw ApiError.BadRequest("Нельзя удалять купленные туры");
    }

    let childrenIds = [];
    for (let ch of tripToDelete.children) {
      await TripModel.findByIdAndDelete(ch); // Deletes the child trip
      childrenIds.push(ch.toString());
    }

    await UserModel.findByIdAndUpdate(tripToDelete.author, {
      $pull: { trips: { $in: [_id, ...childrenIds] } },
    });

    if (tripToDelete.parent) {
      await TripModel.findByIdAndUpdate(tripToDelete.parent, {
        $pull: { children: { _id: tripToDelete._id } },
      });
    }

    // Уменьшаем счётчики использования фотобанка: и для прямых ссылок в images,
    // и для использованных (обрезанных) фото из фотобанка
    await decrementPhotobankUsage([
      ...(tripToDelete.images || []),
      ...(tripToDelete.usedPhotobankUrls || []),
    ]);

    let images = tripToDelete.images;
    for (let image of images) {
      let s = image.split("/");
      let filename = s[s.length - 1];
      await s3.Remove("/iwat/" + filename);
    }
    const deletedMainTrip = await TripModel.findByIdAndDelete(_id);
    return  { message: "Trip successfully deleted" };; 

  } catch (error) {
    console.error("Error in deleteOne:", error);
    throw error;
  }
},

  async findMany(
    sitePage,
    lon,
    lat,
    strQuery,
    start,
    end,
    tripType,
    tripRegion,
    locationRadius,
    location
  ) {
    const limit = 20;
    const page = sitePage || 1;
    const skip = (page - 1) * limit;
    //baseQuery = baseQuery =)
    let baseQuery = {};
    // geo $near must be top-level expr
    baseQuery = {
      $and: [
        { isHidden: false, isModerated: true, rejected: false },
        { parent: { $exists: false } },
      ],
    };
    if (start && end) {
      baseQuery.$and.push({
        $or: [
          {
            // всё, что относится к родителю
            $and: [{ start: { $gte: start } }, { end: { $lte: end } }],
          },
          // все, что относится к children
          {
            children: {
              $elemMatch: {
                $and: [{ start: { $gte: start } }, { end: { $lte: end } }],
              },
            },
          },
        ],
      });
    } else {
      baseQuery.$and.push({
        $or: [
          {
            // всё, что относится к родителю
            $and: [{ start: { $gte: Date.now() } }],
          },
          // все, что относится к children
          {
            children: {
              $elemMatch: {
                start: { $gte: Date.now() },
              },
            },
          },
        ],
      });
    }

    // когда есть регион - используем (да, региона может не быть,
    // так как мы не только в одном месте этот метод используем)
    if (tripRegion && strQuery) {
      baseQuery.$and.push({
        $or: [
          { tripRegion: { $eq: tripRegion } },
          { name: { $regex: strQuery, $options: "i" } },
          { tripRoute: { $regex: strQuery, $options: "i" } },
          // { offer: { $regex: strQuery, $options: 'i' } },
          // { description: { $regex: strQuery, $options: 'i' } },
        ],
      });
    }
    // вдруг мы каким-то образом посеяли strQuery
    else if (tripRegion && !strQuery) {
      baseQuery.$and.push({
        tripRegion: { $eq: tripRegion }, // важно
      });
    }
    // Региона может не быть, так как мы не только в одном месте этот метод используем)
    else if (!tripRegion && strQuery) {
      baseQuery.$and.push({
        $or: [
          // важно
          { name: { $regex: strQuery, $options: "i" } },
          { tripRoute: { $regex: strQuery, $options: "i" } },
          { offer: { $regex: strQuery, $options: "i" } },
          { description: { $regex: strQuery, $options: "i" } },
        ],
      });
    }

    if (tripType) {
      baseQuery.$and.push({
        tripType: { $regex: tripType, $options: "i" },
      });
    }

    locationQuery = null;
    radiusQuery = null;
    if (location && lat && lon) {
      locationQuery = {
        $and: [
          ...baseQuery.$and,
          {
            "locationNames.name": {
              $regex: location,
              $options: "i",
            },
          },
        ],
      };
    }

    if (lat && lon && locationRadius) {
      radiusQuery = {
        $and: [
          ...baseQuery.$and,
          {
            includedLocations: {
              $near: {
                $geometry: {
                  type: "Point",
                  coordinates: [Number(lon), Number(lat)],
                },
                // in meters
                $maxDistance: locationRadius,
              },
            },
          },
        ],
      };
    }

    // console.log(baseQuery);
    // console.log(locationQuery);
    // console.log(radiusQuery);

    const cursorBase = TripModel.find(baseQuery, null, { sort: "start" })
      .skip(skip)
      .limit(limit)
      .cursor();
    const cursorLocation = locationQuery
      ? TripModel.find(locationQuery, null, { sort: "start" })
        .skip(skip)
        .limit(limit)
        .cursor()
      : null;
    const cursorRadius = radiusQuery
      ? TripModel.find(radiusQuery, null, { sort: "start" })
        .skip(skip)
        .limit(limit)
        .cursor()
      : null;

    const results = [];
    const seenDocs = new Set(); // To prevent duplicates
    if (location == "null") {
      for (
        let doc = await cursorBase.next();
        doc != null;
        doc = await cursorBase.next()
      ) {
        if (!seenDocs.has(doc._id.toString())) {
          results.push(doc);
          seenDocs.add(doc._id.toString());
        }
      }
    }

    // Collect results from locationQuery (if defined)
    if (location != "" && lat && lon) {
      for (
        let doc = await cursorLocation.next();
        doc != null;
        doc = await cursorLocation.next()
      ) {
        if (!seenDocs.has(doc._id.toString())) {
          results.push(doc);
          seenDocs.add(doc._id.toString());
        }
      }
    }

    // Collect results from radiusQuery (if defined)
    if (lat && lon && locationRadius != 0 && locationRadius != "") {
      for (
        let doc = await cursorRadius.next();
        doc != null;
        doc = await cursorRadius.next()
      ) {
        if (!seenDocs.has(doc._id.toString())) {
          results.push(doc);
          seenDocs.add(doc._id.toString());
        }
      }
    }

    let sortedByDateResults = _.sortBy(results, function (trip) {
      if (trip.children.length > 0 && trip.start < Date.now()) {
        for (let ch of trip.children) {
          if (ch.start >= Date.now()) return ch.start;
        }
      }
      return trip.start;
    });

    return sortedByDateResults;
  },
  async findForSearch(s, cursor) {
    const { query, when } = s;

    // если пустой фильтр
    if (!query && !when.start) {
      return await TripModel.find({
        isHidden: false,
        isModerated: true,
        rejected: false,
      });
    }
    let filter = {
      $and: [
        {
          $or: [
            { name: { $regex: query, $options: "i" } },
            { description: { $regex: query, $options: "i" } },
          ],
        },

        {
          isHidden: false,
          isModerated: true,
          rejected: false,
        },
      ],
    };
    if (when.start && when.end) {
      filter.$and.push({
        $and: [{ start: { $gte: when.start } }, { end: { $lte: when.end } }],
      });
    }

    filter.$and.push({ start: { $gt: Date.now() } })
    return await TripModel.find(filter, null, { sort: 'start' }).skip(cursor ? cursor : 0).limit(20)
  },
  async hide(_id, v) {
    return TripModel.findByIdAndUpdate(_id, { isHidden: v })
  },
  async findForModeration() {
    return TripModel.find({
      $and: [{ isModerated: false },
      { rejected: false },
      { "parent": { $exists: false } }]
    }).populate('author', { 'fullinfo.fullname': 1 }).sort({ 'createdDay': -1 })
  },
  async findRejectedTrips() {
    return TripModel.find({
      $and: [{ rejected: true },
      { "parent": { $exists: false } }]
    }).populate('author', { 'fullinfo.fullname': 1 })
  },
  async moderate(_id, t) {
    return TripModel.findByIdAndUpdate(_id, { isModerated: t, rejected: false })
  },
  async sendModerationMessage(tripId, msg) {
    return TripModel.findByIdAndUpdate(tripId, { isModerated: false, moderationMessage: msg, rejected: true })
  },
  /**
   * Решение модератора по акции «оплата по СБП».
   * Отдельно от moderate: тур может быть одобрен к публикации, но без акции —
   * это независимые решения, и отказ в акции не должен снимать тур с публикации.
   */
  async decidePrivetMirYookassa({ tripId, approved, comment, decidedBy }) {
    return TripModel.findByIdAndUpdate(tripId, {
      privetMirYookassaEnabled: !!approved,
      privetMirYookassaDecision: {
        decidedAt: new Date(),
        decidedBy: decidedBy ? String(decidedBy) : undefined,
        comment: comment || undefined,
      },
    }, { new: true })
  },
  async findById(_id) {
      const trip = await TripModel.findById(_id).populate('author').populate('places', { name: 1 }).populate('calculator')
    await applyLoyaltyDiscountFixation(trip)
    return trip
  },
  // slug -> _id, дальше та же богатая загрузка, что и у getTripById
  async getTripBySlug(slug) {
    let found = await TripModel.findOne({ slug }, { _id: 1 });
    if (!found) found = await TripModel.findOne({ slugAliases: slug }, { _id: 1 });
    if (!found) return null;
    return module.exports.getTripById(found._id);
  },
  async createdTripsInfo(_id, query = {}, search = '', page = 1) {
    const limit = 15;
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger((page - 1) * limit)) {
      throw ApiError.BadRequest('Некорректная страница');
    }
    if (!query || typeof query !== 'object' || Array.isArray(query) || typeof search !== 'string') {
      throw ApiError.BadRequest('Некорректные параметры поиска');
    }

    const user = await UserModel.findById(_id, { trips: 1 });
    if (!user) return { result: [], currentPage: page, hasMore: false };
    const tripsIdArray = user.trips || [];

    // Creation persists author before the separate legacy User.trips update.
    // Retain explicit links (including trips authored by someone else), while
    // recovering the author's trips when that second update never completed.
    // Keep this boundary outside query so client filters can only narrow it.
    const filter = { $and: [
      { $or: [{ author: user._id }, { _id: { $in: tripsIdArray } }] },
      query,
    ] };
    const skip = (page - 1) * limit;
    let rows;
    let hasMore;
    const searchText = search.trim();
    if (searchText) {
      const regex = new RegExp(searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      // Aggregations do not cast query values. Reuse Mongoose's normal query
      // casting for ObjectIds, timestamps and the existing cabinet tab filters.
      const castFilter = TripModel.find(filter).cast(TripModel);
      const matches = await TripModel.aggregate([
        { $match: castFilter },
        { $lookup: {
          from: TripModel.collection.name,
          localField: 'parent',
          foreignField: '_id',
          pipeline: [{ $project: { name: 1 } }],
          as: 'visibleParent',
        } },
        { $match: { $expr: { $regexMatch: {
          input: { $cond: [
            { $gt: [{ $size: '$visibleParent' }, 0] },
            { $ifNull: [{ $arrayElemAt: ['$visibleParent.name', 0] }, ''] },
            { $ifNull: ['$name', ''] },
          ] },
          regex,
        } } } },
        { $sort: { start: 1, _id: 1 } },
        { $skip: skip },
        { $limit: limit + 1 },
        { $project: { _id: 1 } },
      ]);
      // Only hydrate the visible page, retaining the usual document response
      // and batched parent/calculator population instead of per-trip queries.
      rows = matches.length ? await TripModel.find({
        $and: [filter, { _id: { $in: matches.slice(0, limit).map(trip => trip._id) } }],
      }).sort({ start: 1, _id: 1 }).populate('parent').populate('calculator') : [];
      hasMore = matches.length > limit;
    } else {
      rows = await TripModel.find(filter).sort({ start: 1, _id: 1 })
        .skip(skip).limit(limit + 1).populate('parent').populate('calculator');
      hasMore = rows.length > limit;
    }
    const result = rows.slice(0, limit);
    for (const trip of result) {
      if (trip.parent) {
        for (const field of ['name', 'description', 'tripRoute', 'tripType', 'startLocation', 'partner', 'offer']) {
          trip[field] = trip.parent[field];
        }
      }
    }
    return { result, currentPage: page, hasMore };
  },

  async updateBillsTourists({ _id, touristsList }) {
    // console.log(_id, touristsList)
    let bill = await BillModel.findById(_id)
    bill.touristsList = touristsList
    return bill.save()
  },
  async updatePartner({ partner, _id, canSellPartnerTour }) {
    return TripModel.findByIdAndUpdate(_id, { partner: partner, canSellPartnerTour: canSellPartnerTour })
  },
  async updateIncludedLocations({ newLocation, locationsToDelete, tripId }) {
    if (newLocation) {
      let locFromDb = await LocationService.createLocation(newLocation)
      let trip = await TripModel.findByIdAndUpdate(tripId, { $push: { 'includedLocations.coordinates': locFromDb.coordinates, 'locationNames': locFromDb } })
    }
    if (locationsToDelete) {
      let trip = await TripModel.findById(tripId)
      for (let i = 0; i < trip.locationNames.length; i++) {
        for (let _id of locationsToDelete) {
          if (trip.locationNames[i]._id == _id) {
            let indexToDelete;
            for (let j = 0; j < trip.includedLocations.coordinates.length; j++) {
              if (trip.includedLocations.coordinates[j][0] == trip.locationNames[i].coordinates[0] && trip.includedLocations.coordinates[j][1] == trip.locationNames[i].coordinates[1])
                indexToDelete = j
            }
            if (indexToDelete) {
              trip.includedLocations.coordinates.splice(indexToDelete, 1)
              trip.locationNames.splice(i, 1)
            }
          }
        }
      }
      trip.markModified('includedLocations.coordinates')
      trip.markModified('locationNames')
      await trip.save()

      let de = await LocationModel.deleteMany({ _id: { $in: locationsToDelete } })
    }
    return 'ok'
  },
  async updateTransports({ tripId, newTransport, transportToDelete }) {
    let tripFromDb = await TripModel.findById(tripId)
    for (let i = 0; i < tripFromDb.transports.length; i++) {
      for (let nameToDelete of transportToDelete) {
        if (tripFromDb.transports[i].transportType.name == nameToDelete) {
          tripFromDb.transports.splice(i, 1)
        }
      }
    }
    if (newTransport) {
      for (let tr of tripFromDb.transports) {
        tr.price = newTransport.price
      }
      tripFromDb.transports.push(newTransport)
      tripFromDb.markModified('transports.capacity')
    }
    return await tripFromDb.save()
  },
  async findTripsByName({ name: name, userId: userId }) {

    let tempTrips = await BillModel.find({ 'touristsList.fullname': { $regex: name, $options: 'i' } }, { tripId: 1 })
    let clearTrips = tempTrips.map((trip) => { return trip.tripId })
    let trips = await TripModel.find({ _id: clearTrips, author: userId }, { name: 1, start: 1, end: 1, author: 1 })
    return trips
  },
  async setUserComment({ tripId, comment }) {
    return await TripModel.findByIdAndUpdate(tripId, { $set: { userComment: comment } })
  },
  async editBillUserComment({ billId, comment }) {
    return await BillModel.findByIdAndUpdate(billId, { $set: { userComment: comment } })
  },
  async getBoughtTrips(userId) {
    let userFromDb = await UserModel.findById(userId).populate('boughtTrips').populate({
      path: 'boughtTrips',
      populate: {
        path: 'tripId',
        model: 'Trip'
      },

    })
    if (Array.isArray(userFromDb.boughtTrips)) {
      for (let bill of userFromDb.boughtTrips) {
        if (bill?.tripId) {
          await applyLoyaltyDiscountFixation(bill.tripId)
        }
      }
    }
    return userFromDb.boughtTrips
  },
  async findAuthorTrips({ query, _id }) {
    // 1. Находим все туры автора без фильтрации по start
    let allTrips = await TripModel.find(
      { author: _id, name: { $regex: query, $options: 'i' } },
      { name: 1, timezoneOffset: 1, end: 1, start: 1, children: 1 }
    );

    let validTrips = [];
    let childTripIds = [];
    let parentTripMap = new Map();

    // 2. Обрабатываем родительские туры
    allTrips.forEach(trip => {
      if (trip.start >= Date.now()) {
        validTrips.push(trip); // Сохраняем тур, если он удовлетворяет условию start
      }

      if (Array.isArray(trip.children)) {
        trip.children.forEach(child => {
          if (child._id) {
            childTripIds.push(child._id);
            parentTripMap.set(String(child._id), trip); // Запоминаем родителя
          }
        });
      }
    });

    let childTrips = [];
    if (childTripIds.length) {
      let rawChildTrips = await TripModel.find(
        { _id: { $in: childTripIds }, start: { $gte: Date.now() } }, // Фильтруем по start
        { end: 1, start: 1 }
      );

      // 3. Дополняем дочерние туры свойствами родителя
      childTrips = rawChildTrips.map(childTrip => {
        let parentTrip = parentTripMap.get(String(childTrip._id)) || {};
        return {
          _id: childTrip._id,
          start: childTrip.start,
          end: childTrip.end,
          name: parentTrip.name || "Без названия",
          timezoneOffset: parentTrip.timezoneOffset ?? 0
        };
      });
    }

    return [...validTrips, ...childTrips];
  },
  async getVisibleTripIds() {
    const now = Date.now();
    const baseQuery = {
      $and: [
        { isHidden: false, isModerated: true, rejected: false },
        { parent: { $exists: false } },
      ],
    };
    baseQuery.$and.push({
      $or: [
        {
          $and: [{ start: { $gte: now } }],
        },
        {
          children: {
            $elemMatch: {
              start: { $gte: now },
            },
          },
        },
      ],
    })

    const trips = await TripModel.find(baseQuery, { _id: 1, slug: 1 }).lean();
    return trips.map(trip => ({ _id: trip._id.toString(), slug: trip.slug }));
  },
}
