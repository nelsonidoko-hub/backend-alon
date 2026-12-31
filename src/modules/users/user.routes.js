import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { updateMeSchema, pushSubscriptionSchema, fcmTokenSchema, phoneRequestSchema, phoneConfirmSchema, emailRequestSchema, emailConfirmSchema } from './user.schema.js';
import {
  getMe,
  becomeDriver,
  setPhoto,
  removePhoto,
  updateMe,
  getPushKey,
  testPush, // PUSH_TEST_IMPORT
  savePushSubscription,
  saveFcmToken,
  removeFcmToken,
  removePushSubscription,
  requestPhoneChange,
  confirmPhoneChange,
  requestEmailChangeCtl,
  confirmEmailChangeCtl,
} from './user.controller.js';

const router = Router();
router.use(authenticate);
router.get('/', getMe);
router.patch('/', validate(updateMeSchema), updateMe);
router.post('/become-driver', becomeDriver);
router.put('/photo', setPhoto);
router.delete('/photo', removePhoto);
router.post('/phone/request', validate(phoneRequestSchema), requestPhoneChange);
router.post('/phone/confirm', validate(phoneConfirmSchema), confirmPhoneChange);
router.post('/email/request', validate(emailRequestSchema), requestEmailChangeCtl);
router.post('/email/confirm', validate(emailConfirmSchema), confirmEmailChangeCtl);
router.get('/push-key', getPushKey);
router.post('/push-test', testPush); // PUSH_TEST_ROUTE
router.post('/push-subscription', validate(pushSubscriptionSchema), savePushSubscription);
router.post('/fcm-token', validate(fcmTokenSchema), saveFcmToken);
router.delete('/fcm-token', validate(fcmTokenSchema.pick({ token: true })), removeFcmToken);
router.delete('/push-subscription', validate(pushSubscriptionSchema.pick({ endpoint: true })), removePushSubscription);

export default router;
