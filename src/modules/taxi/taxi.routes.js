import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { objectId, idParams, lat, lng } from '../../utils/schemas.js';
import { ratingSchema } from '../ratings/rating.schema.js';
import { normalizePhone } from '../../utils/phone.js';
import * as s from './taxi.service.js';

const point = z.object({ lat, lng, name: z.string().trim().min(2).max(160) });
const phone = z.string().trim().transform((v, ctx) => {
  const p = normalizePhone(v);
  if (!p) { ctx.addIssue({ code: 'custom', message: 'Invalid Nigerian phone number' }); return z.NEVER; }
  return p;
});

const quoteSchema = z.object({ pickup: point, dest: point });
const createSchema = z.object({
  pickup: point.extend({ note: z.string().trim().max(200).optional() }),
  dest: point,
  offerFare: z.number().int().min(50).max(1000000).optional(),
  scheduledFor: z.string().datetime().optional(), // booked ahead: the pickup time as an ISO date
  paymentMethod: z.enum(['cash', 'wallet']).default('cash'),
  rider: z.object({ name: z.string().trim().min(2).max(80), phone }).optional(), // booking for someone else
});
const offerParams = z.object({ id: objectId, offerId: objectId });
const fareSchema = z.object({ fare: z.number().int().min(50).max(1000000) });
const respondSchema = z.object({ accept: z.boolean() });
const cancelSchema = z.object({ reason: z.string().trim().max(200).optional() });
const presenceSchema = z.object({ online: z.boolean(), lat: lat.optional(), lng: lng.optional() });
const pingSchema = z.object({ lat, lng });
const codeSchema = z.object({ code: z.string().regex(/^\d{4}$/, 'Code must be 4 digits') });
const histQuery = z.object({ page: z.coerce.number().int().min(1).optional(), limit: z.coerce.number().int().min(1).max(50).optional() });

// ---- Rider: /api/v1/taxi/*
export const taxiRiderRouter = Router();
taxiRiderRouter.use(authenticate, requireRole('passenger'));
taxiRiderRouter.post('/quote', validate(quoteSchema), asyncHandler(async (req, res) => res.json(await s.taxiQuote(req.body.pickup, req.body.dest))));
taxiRiderRouter.post('/trips', validate(createSchema), asyncHandler(async (req, res) => res.status(201).json({ trip: await s.createTrip(req.user, req.body) })));
taxiRiderRouter.get('/trips/scheduled', asyncHandler(async (req, res) => res.json({ trips: await s.scheduledTrips(req.user) })));
taxiRiderRouter.get('/trips/active', asyncHandler(async (req, res) => res.json({ trip: await s.activeTripFor(req.user) })));
taxiRiderRouter.get('/trips', validate(histQuery, 'query'), asyncHandler(async (req, res) => {
  const limit = req.query.limit || 15;
  res.json({ trips: await s.listTrips(req.user, { skip: ((req.query.page || 1) - 1) * limit, limit }) });
}));
taxiRiderRouter.post('/trips/:id/rate', validate(idParams, 'params'), validate(ratingSchema), asyncHandler(async (req, res) => res.json(await s.rateDriver(req.user, req.params.id, req.body))));
taxiRiderRouter.get('/trips/:id/receipt', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json(await s.taxiReceipt(req.user._id, req.params.id, 'rider'))));
taxiRiderRouter.post('/trips/:id/offers/:offerId/accept', validate(offerParams, 'params'), asyncHandler(async (req, res) => res.json({ trip: await s.passengerAcceptOffer(req.user, req.params.id, req.params.offerId) })));
taxiRiderRouter.post('/trips/:id/offers/:offerId/decline', validate(offerParams, 'params'), asyncHandler(async (req, res) => res.json(await s.passengerDeclineOffer(req.user, req.params.id, req.params.offerId))));
taxiRiderRouter.post('/trips/:id/offers/:offerId/counter', validate(offerParams, 'params'), validate(fareSchema), asyncHandler(async (req, res) => res.json(await s.passengerCounter(req.user, req.params.id, req.params.offerId, req.body.fare))));
taxiRiderRouter.post('/trips/:id/cancel', validate(idParams, 'params'), validate(cancelSchema), asyncHandler(async (req, res) => res.json(await s.cancelByPassenger(req.user, req.params.id, req.body.reason))));

// ---- Driver: /api/v1/driver/taxi/*  (mounted after requireApprovedDriver, so req.driver exists)
export const taxiDriverRouter = Router();
taxiDriverRouter.get('/status', asyncHandler(async (req, res) => res.json(await s.presenceFor(req.driver))));
taxiDriverRouter.post('/presence', validate(presenceSchema), asyncHandler(async (req, res) => res.json(await s.setPresence(req.driver, req.body))));
taxiDriverRouter.post('/ping', validate(pingSchema), asyncHandler(async (req, res) => res.json(await s.ping(req.driver, req.body))));
taxiDriverRouter.get('/requests', asyncHandler(async (req, res) => res.json({ requests: await s.openRequests(req.driver) })));
taxiDriverRouter.post('/trips/:id/accept', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json({ trip: await s.acceptTrip(req.driver, req.params.id) })));
taxiDriverRouter.post('/trips/:id/offer', validate(idParams, 'params'), validate(fareSchema), asyncHandler(async (req, res) => res.json(await s.driverOffer(req.driver, req.params.id, req.body.fare))));
taxiDriverRouter.post('/trips/:id/offer/respond', validate(idParams, 'params'), validate(respondSchema), asyncHandler(async (req, res) => res.json(await s.driverRespond(req.driver, req.params.id, req.body.accept))));
taxiDriverRouter.post('/trips/:id/rate-rider', validate(idParams, 'params'), validate(ratingSchema), asyncHandler(async (req, res) => res.json(await s.rateRiderForDrop(req.driver, req.params.id, req.body))));
taxiDriverRouter.get('/trips/:id/receipt', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json(await s.taxiReceipt(req.driver.userId, req.params.id, 'driver'))));
taxiDriverRouter.post('/trips/:id/arrived', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json({ trip: await s.markArrived(req.driver, req.params.id) })));
taxiDriverRouter.post('/trips/:id/start', validate(idParams, 'params'), validate(codeSchema), asyncHandler(async (req, res) => res.json({ trip: await s.startTrip(req.driver, req.params.id, req.body.code) })));
taxiDriverRouter.post('/trips/:id/complete', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json({ trip: await s.completeTrip(req.driver, req.params.id) })));
taxiDriverRouter.post('/trips/:id/cancel', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json(await s.driverCancel(req.driver, req.params.id))));
