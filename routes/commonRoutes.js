const express = require('express');
const router = express.Router();
const commonController = require('../controllers/commonController');
const { publicApiLimiter } = require('../ratelimit/rateLimit');

router.post('/support', publicApiLimiter, commonController.createSupportTicket);
router.post('/feedback', publicApiLimiter, commonController.createFeedback);

module.exports = router;
