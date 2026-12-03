const db = require("../config/db_settings");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const transporter = require("../services/mailer");
const {
  sendPasswordChangeNotification,
  sendWelcomeEmail,
  sendContactUsNotification,
} = require("../services/emailService");
const { jwtSecret } = require("../config/dotenvConfig");
require("dotenv").config();

const JWT_SECRET = jwtSecret;
const FRONTEND_URL = process.env.FRONTEND_URL || "https://arbilo.com";

const googleClient = new OAuth2Client({
  clientId: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  redirectUri:
    process.env.NODE_ENV === "production"
      ? process.env.GOOGLE_REDIRECT_URI_PROD
      : process.env.GOOGLE_REDIRECT_URI_DEV,
});

const formatMySQLDateTime = (d = new Date()) =>
  d.toISOString().slice(0, 19).replace("T", " ");

// User Signup (Regular Email/Password) - FREE FOR ALL
const signup = async (req, res) => {
  try {
    const { name, email, password, confirmPassword } = req.body;

    if (typeof name !== "string" || !name.trim() || typeof email !== "string" || !email.trim() || typeof password !== "string") {
      return res.status(400).json({ message: "Name, email, and password are required" });
    }
    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters long" });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const trimmedName = name.trim();

    const existingUser = await db.select("tbl_users", "id", "email = ?", [normalizedEmail]);
    if (existingUser) {
      return res.status(400).json({ message: "Email is already registered. Please log in." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await db.insert("tbl_users", {
      name: trimmedName,
      email: normalizedEmail,
      password: hashedPassword,
      is_active: 1,
      is_verified: 1,
      is_free_user: 1,
      created_at: formatMySQLDateTime(),
    });

    // Non-blocking welcome email so SMTP latency doesn't stall signup
    sendWelcomeEmail(trimmedName, normalizedEmail).catch((err) =>
      console.warn("Welcome email failed:", err.message)
    );

    res.status(201).json({
      message: "User registered successfully! Welcome to Arbilo - Enjoy free access to all features.",
      is_free_user: true,
    });
  } catch (err) {
    console.error("Signup error:", err.stack);
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Email is already registered. Please log in." });
    }
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// User Login (Email/Password)
const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const normalizedEmail = email.trim().toLowerCase();

    const user = await db.select(
      "tbl_users",
      "id, name, email, password, google_id, is_active, is_verified, is_free_user",
      "email = ?",
      [normalizedEmail]
    );

    if (!user) {
      return res.status(400).json({ message: "User not registered" });
    }

    if (user.is_active === 0) {
      return res.status(403).json({ message: "Account is inactive. Please contact support." });
    }

    // Only force Google login when no local password exists
    if (!user.password) {
      return res.status(400).json({
        message: "Please use Google login for this account",
      });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      return res.status(400).json({ message: "Password incorrect" });
    }

    const sessionToken = jwt.sign(
      { id: user.id, email: user.email },
      JWT_SECRET,
      { expiresIn: "2d" }
    );

    const ipAddress =
      req.headers["x-forwarded-for"] || req.connection?.remoteAddress || req.ip || "";
    const now = new Date();

    await Promise.all([
      db.update("tbl_users", { session_token: sessionToken }, "id = ?", [user.id]),
      db.insert("tbl_login_activity", {
        user_id: user.id,
        ip_address: ipAddress,
        login_time: formatMySQLDateTime(now),
        login_date: now.toISOString().split("T")[0],
      }),
    ]);

    res.json({
      message: "Login successful",
      token: sessionToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        is_active: user.is_active,
        is_verified: user.is_verified,
        is_free_user: user.is_free_user || 0,
      },
    });
  } catch (err) {
    console.error("Login error:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Google OAuth Login
const googleLogin = async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ message: "Token is required" });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });

    const payload = ticket.getPayload();
    const { email, name, sub: googleId } = payload;

    if (!email || !name) {
      return res.status(400).json({ message: "Invalid Google token payload" });
    }

    const normalizedEmail = email.trim().toLowerCase();

    let user = await db.select(
      "tbl_users",
      "id, name, email, google_id, is_active, is_verified, is_free_user",
      "email = ?",
      [normalizedEmail]
    );

    if (!user) {
      const newUserData = {
        name,
        email: normalizedEmail,
        is_active: 1,
        is_verified: 1,
        created_at: formatMySQLDateTime(),
        google_id: googleId,
        is_free_user: 1,
      };

      try {
        await db.insert("tbl_users", newUserData);
      } catch (insertErr) {
        if (insertErr.code === "ER_BAD_FIELD_ERROR" && insertErr.message?.includes("google_id")) {
          delete newUserData.google_id;
        }
        if (insertErr.code === "ER_BAD_FIELD_ERROR" && insertErr.message?.includes("is_free_user")) {
          delete newUserData.is_free_user;
        }
        if (insertErr.code === "ER_BAD_NULL_ERROR" || insertErr.message?.includes("password")) {
          newUserData.password = "";
        }
        await db.insert("tbl_users", newUserData);
      }

      user = await db.select(
        "tbl_users",
        "id, name, email, google_id, is_active, is_verified, is_free_user",
        "email = ?",
        [normalizedEmail]
      );
      if (!user) {
        throw new Error("Failed to create new user");
      }

      sendWelcomeEmail(name, normalizedEmail).catch((err) =>
        console.warn("Welcome email failed:", err.message)
      );
    } else if (!user.google_id) {
      db.update("tbl_users", { google_id: googleId }, "id = ?", [user.id]).catch((err) => {
        if (err.code !== "ER_BAD_FIELD_ERROR") {
          console.warn("Could not update google_id:", err.message);
        }
      });
    }

    const sessionToken = jwt.sign(
      { id: user.id, email: user.email },
      JWT_SECRET,
      { expiresIn: "2d" }
    );

    const ipAddress =
      req.headers["x-forwarded-for"] || req.connection?.remoteAddress || req.ip || "";
    const now = new Date();

    await Promise.all([
      db.update("tbl_users", { session_token: sessionToken }, "id = ?", [user.id]),
      db.insert("tbl_login_activity", {
        user_id: user.id,
        ip_address: ipAddress,
        login_time: formatMySQLDateTime(now),
        login_date: now.toISOString().split("T")[0],
      }),
    ]);

    res.json({
      message: "Google login successful",
      token: sessionToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        is_active: user.is_active,
        is_verified: user.is_verified,
        is_free_user: user.is_free_user || 1,
      },
    });
  } catch (err) {
    console.error("Google login error:", err.message);

    if (err.code === "ER_BAD_NULL_ERROR") {
      return res.status(500).json({
        message: "Database error: Password column cannot be null. Please run the database migration to fix this.",
      });
    }
    if (err.code === "ER_BAD_FIELD_ERROR" || err.message?.includes("Unknown column")) {
      return res.status(500).json({
        message: "Database schema error: Missing required column. Please run the database migration.",
      });
    }
    if (err.message?.includes("Token used too late") || err.message?.includes("Token used too early")) {
      return res.status(400).json({ message: "Google token has expired. Please try again." });
    }
    if (err.message?.includes("Invalid token signature") || err.message?.includes("Wrong recipient")) {
      return res.status(400).json({ message: "Invalid Google token. Please try again." });
    }

    res.status(500).json({
      message: "Failed to process Google login",
      error: process.env.NODE_ENV !== "production" ? err.message : undefined,
    });
  }
};

// Get User Profile
const getUserProfile = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(400).json({ error: "User not authenticated" });
    }

    const userData = await db.select(
      "tbl_users",
      "id, name, email, is_active, is_verified, is_free_user, subscription_type, subscription_status, subscription_start_date, subscription_end_date, trial_end_date, created_at, updated_at, google_id",
      "id = ?",
      [userId]
    );

    if (!userData) {
      return res.status(404).json({ error: "User not found" });
    }

    const { google_id, ...safeUser } = userData;
    return res.status(200).json({
      userData: {
        ...safeUser,
        has_google_login: !!google_id,
      },
    });
  } catch (error) {
    console.error("Error fetching user data:", error.stack);
    return res.status(500).json({ error: "Internal server error" });
  }
};

// Forgot Password
const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;
    if (typeof email !== "string" || !email.trim()) {
      return res.status(400).json({ message: "Please provide a valid email address" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await db.select(
      "tbl_users",
      "id, name, email, password, google_id",
      "email = ?",
      [normalizedEmail]
    );

    if (!user || (!user.password && user.google_id)) {
      return res.status(200).json({
        message: "If an account exists for that email, a reset link has been sent.",
      });
    }

    const resetToken = jwt.sign(
      { id: user.id, email: user.email },
      JWT_SECRET,
      { expiresIn: "5m" }
    );

    const resetLink = `${FRONTEND_URL}/reset-password/${resetToken}`;

    await transporter.sendMail({
      from: `"Arbilo Password Reset" <hello@arbilo.com>`,
      to: normalizedEmail,
      subject: "Password Reset",
      html: `
        <div style="font-family: Arial, sans-serif; background-color: #f7f7f7; padding: 20px;">
          <table align="center" width="600" style="background-color: #ffffff; border-radius: 8px; overflow: hidden;">
            <tr>
              <td align="center" style="background-color: #222222; padding: 20px;">
                <img src="https://res.cloudinary.com/dp50h8gbe/image/upload/v1738745363/gwkvk5vkbzvb5b7hosxj.png" alt="Arbilo Logo" width="120" style="display: block;">
              </td>
            </tr>
            <tr>
              <td style="padding: 30px;">
                <p style="font-size: 16px;">Dear ${user.name},</p>
                <p>Click the button below to reset your password. The link will expire in 5 minutes:</p>
                <p style="text-align: center;">
                  <a href="${resetLink}" style="background-color: #4CAF50; color: #ffffff; text-decoration: none; padding: 12px 25px; border-radius: 6px; font-weight: bold;">Reset Password</a>
                </p>
                <p>If you didn't request this, please ignore this email.</p>
                <p>Regards,<br>Arbilo</p>
              </td>
            </tr>
          </table>
        </div>
      `,
    });

    res.json({
      message: "If an account exists for that email, a reset link has been sent.",
    });
  } catch (err) {
    console.error("Error sending password reset email:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Reset Password
const resetPassword = async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || typeof newPassword !== "string") {
      return res.status(400).json({ message: "Token and new password are required" });
    }
    if (newPassword.length < 8) {
      return res
        .status(400)
        .json({ message: "Password must be at least 8 characters long" });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(400).json({
          message: "The reset link has expired. Please request a new one.",
        });
      }
      return res.status(400).json({ message: "Invalid or tampered token." });
    }

    const userId = decoded.id;
    const user = await db.select("tbl_users", "id, password, google_id", "id = ?", [userId]);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    if (!user.password && user.google_id) {
      return res
        .status(400)
        .json({ message: "This account uses Google login. Please use Google to sign in." });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const result = await db.update("tbl_users", { password: hashedPassword }, "id = ?", [userId]);

    if (result.affected_rows === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ message: "Password updated successfully" });
  } catch (err) {
    console.error("Reset password error:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Update User Name
const updateUserName = async (req, res) => {
  try {
    const userId = req.userId;
    const { newName } = req.body;

    if (!userId) {
      return res.status(401).json({ message: "User not authenticated" });
    }
    if (!newName || !newName.trim()) {
      return res.status(400).json({ message: "New name cannot be empty" });
    }

    const trimmedName = newName.trim();
    const result = await db.update("tbl_users", { name: trimmedName }, "id = ?", [userId]);

    if (result.affected_rows === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json({ message: "Name updated successfully", newName: trimmedName });
  } catch (err) {
    console.error("Error during name update:", err.stack);
    return res.status(500).json({ message: "Internal Server Error" });
  }
};

// Change Password
const changePassword = async (req, res) => {
  try {
    const userId = req.userId;
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (!userId) {
      return res.status(400).json({ message: "User not authenticated" });
    }
    if (!currentPassword || !newPassword || newPassword.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters long" });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: "New passwords do not match" });
    }

    const user = await db.select("tbl_users", "id, name, email, password, google_id", "id = ?", [userId]);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    if (!user.password) {
      return res.status(400).json({
        message: "No password set for this account. Please use Google login.",
      });
    }

    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const result = await db.update("tbl_users", { password: hashedPassword }, "id = ?", [userId]);

    if (result.affected_rows === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    sendPasswordChangeNotification(user.name, user.email).catch((err) =>
      console.warn("Password change notification failed:", err.message)
    );

    res.json({ message: "Password changed successfully" });
  } catch (err) {
    console.error("Error in changePassword:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Contact Us
const contactUs = async (req, res) => {
  try {
    const { name, email, message } = req.body;
    if (
      typeof name !== "string" || !name.trim() ||
      typeof email !== "string" || !email.trim() ||
      typeof message !== "string" || !message.trim()
    ) {
      return res.status(400).json({ message: "All fields are required" });
    }

    const normalizedEmail = email.trim().toLowerCase();

    await db.insert("tbl_contact_us", {
      name: name.trim(),
      email: normalizedEmail,
      message: message.trim(),
    });

    sendContactUsNotification(name.trim(), normalizedEmail, message.trim()).catch((err) =>
      console.warn("Contact us email failed:", err.message)
    );

    res.status(201).json({
      message: "Your message has been received. We'll get back to you shortly!",
    });
  } catch (err) {
    console.error("Contact us error:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// User Logout - Track session duration (works across midnight)
const logout = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(400).json({ message: "User not authenticated" });
    }

    const logoutTime = formatMySQLDateTime();
    const lastActivity = await db.queryOne(
      `SELECT id FROM tbl_login_activity
       WHERE user_id = ? AND logout_time IS NULL
       ORDER BY id DESC LIMIT 1`,
      [userId]
    );

    await Promise.all([
      lastActivity
        ? db.update("tbl_login_activity", { logout_time: logoutTime }, "id = ?", [lastActivity.id])
        : Promise.resolve(),
      db.update("tbl_users", { session_token: null }, "id = ?", [userId]),
    ]);

    res.json({ message: "Logged out successfully" });
  } catch (err) {
    console.error("Logout error:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Get user login statistics (fixed SQL syntax: ORDER BY keyword + LIMIT)
const getLoginStats = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(400).json({ message: "User not authenticated" });
    }

    const stats = await db.queryAll(
      `SELECT id, user_id, ip_address, login_time, logout_time, login_date
       FROM tbl_login_activity
       WHERE user_id = ?
       ORDER BY login_time DESC
       LIMIT 100`,
      [userId]
    );

    const statsWithDuration = stats.map((stat) => {
      let duration = null;
      if (stat.login_time && stat.logout_time) {
        duration = Math.round(
          (new Date(stat.logout_time) - new Date(stat.login_time)) / 60000
        );
      }
      return { ...stat, session_duration_minutes: duration };
    });

    res.json({
      message: "Login statistics retrieved",
      stats: statsWithDuration,
    });
  } catch (err) {
    console.error("Error fetching login stats:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

module.exports = {
  signup,
  login,
  googleLogin,
  logout,
  getLoginStats,
  forgotPassword,
  resetPassword,
  getUserProfile,
  updateUserName,
  changePassword,
  contactUs,
};
