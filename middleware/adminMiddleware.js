const jwt = require("jsonwebtoken");
const db = require("../config/db_settings");
const { jwtSecret } = require("../config/dotenvConfig");

const verifyAdminToken = async (token) => {
  const decoded = jwt.verify(token, jwtSecret);
  if (!decoded || !decoded.id) return null;

  const admin = await db.select(
    "tbl_admins",
    "id, name, email, session_token, created_at",
    "id = ?",
    [decoded.id]
  );

  if (!admin || !admin.session_token || admin.session_token !== token) {
    return null;
  }
  return admin;
};

const adminAuthMiddleware = async (req, res, next) => {
  try {
    const token = req.header("Authorization")?.split(" ")[1];
    if (!token) {
      return res.status(401).json({ message: "No token, authorization denied" });
    }

    const admin = await verifyAdminToken(token);
    if (!admin) {
      return res.status(401).json({ message: "Session expired. Please log in again." });
    }

    req.admin = admin;
    next();
  } catch (err) {
    return res.status(401).json({ message: "Token is not valid" });
  }
};

const optionalAdminAuthMiddleware = async (req, _res, next) => {
  try {
    const token = req.header("Authorization")?.split(" ")[1];
    if (token) {
      const admin = await verifyAdminToken(token);
      if (admin) req.admin = admin;
    }
  } catch (_) {
    // Public fallback when token is absent or invalid
  }
  next();
};

module.exports = adminAuthMiddleware;
module.exports.optionalAdminAuthMiddleware = optionalAdminAuthMiddleware;
