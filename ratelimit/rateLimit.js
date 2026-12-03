const rateLimit = require("express-rate-limit");

// Rate limiter for signup (limits to 5 requests per hour)
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { message: "Too many signup attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for login (limits to 10 requests per 15 minutes)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { message: "Too many login attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for public endpoints (support, feedback, comments, newsletter, public feeds)
const publicApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { message: "Too many requests, please slow down and try again shortly." },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = { signupLimiter, loginLimiter, publicApiLimiter };
