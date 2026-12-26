import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { objectId, idParams } from '../../utils/schemas.js';
import * as s from './monitor.service.js';

export const adminMonitorRouter = Router();

adminMonitorRouter.get('/overview', asyncHandler(async (_req, res) => res.json(await s.overview())));
adminMonitorRouter.get('/live', asyncHandler(async (_req, res) => res.json(await s.live())));
adminMonitorRouter.get('/activity', asyncHandler(async (req, res) => res.json(await s.activity({ hours: req.query.hours, type: ['trip', 'cancel', 'safety', 'warning', 'people'].includes(req.query.type) ? req.query.type : 'all', limit: req.query.limit }))));
adminMonitorRouter.get('/watchlist', asyncHandler(async (req, res) => res.json(await s.watchlist({ days: req.query.days }))));
adminMonitorRouter.get('/users/:id', validate(idParams, 'params'), asyncHandler(async (req, res) => res.json(await s.userTrace(req.params.id, req.user, { days: req.query.days }))));
adminMonitorRouter.post('/users/:id/notice', validate(idParams, 'params'), validate(z.object({ message: z.string().trim().min(3).max(300) })), asyncHandler(async (req, res) => res.json(await s.sendNotice(req.params.id, req.body.message))));
adminMonitorRouter.get('/trips/:kind/:id', validate(z.object({ kind: z.enum(['booking', 'drop']), id: objectId }), 'params'), asyncHandler(async (req, res) => res.json(await s.tripTrace(req.params.kind, req.params.id))));
adminMonitorRouter.get('/drops', asyncHandler(async (req, res) => res.json(await s.listDrops({ status: String(req.query.status || ''), page: req.query.page, limit: req.query.limit }))));
adminMonitorRouter.post('/drops/:id/cancel', validate(idParams, 'params'), validate(z.object({ reason: z.string().trim().max(200).optional() })), asyncHandler(async (req, res) => res.json(await s.cancelDrop(req.params.id, req.body.reason, req.user))));
