import { Router } from 'express';
import { validate } from '../../middleware/validate.js';
import { otpLimiter } from '../../middleware/rateLimit.js';
import { requestOtpSchema, requestEmailOtpSchema, verifyEmailOtpSchema, verifyOtpSchema, refreshSchema, socialSchema, socialPhoneSchema, socialCompleteSchema } from './auth.schema.js';
import adminAuthRouter from '../adminauth/adminauth.routes.js';
import { publicAppealRouter } from '../adminops/appeals.js';
import { requestOtp, requestEmailOtp, verifyEmailOtp, verifyOtp, refresh, logout, social, socialPhone, socialComplete } from './auth.controller.js';

const router = Router();
router.use('/admin', adminAuthRouter);
router.use('/appeal', publicAppealRouter);
router.post('/request-otp', otpLimiter, validate(requestOtpSchema), requestOtp);
router.post('/request-email-otp', otpLimiter, validate(requestEmailOtpSchema), requestEmailOtp);
router.post('/verify-email-otp', otpLimiter, validate(verifyEmailOtpSchema), verifyEmailOtp);
router.post('/verify-otp', otpLimiter, validate(verifyOtpSchema), verifyOtp);
router.post('/social', otpLimiter, validate(socialSchema), social);
router.post('/social/complete', otpLimiter, validate(socialCompleteSchema), socialComplete);
router.post('/social/phone', otpLimiter, validate(socialPhoneSchema), socialPhone);
router.post('/refresh', validate(refreshSchema), refresh);
router.post('/logout', validate(refreshSchema), logout);

export default router;
