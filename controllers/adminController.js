const crypto = require("crypto");
const db = require("../config/db_settings");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { body, validationResult } = require("express-validator");
const { jwtSecret } = require("../config/dotenvConfig");
const { format, addDays, addMonths } = require("date-fns");
const { sendCredentialsEmail } = require("../services/emailService");
const {
  stripSensitive,
  USER_SAFE_COLUMNS,
  ADMIN_SAFE_COLUMNS,
} = require("../utils/sanitize");
const { parsePagination, paginatedResponse } = require("../utils/pagination");

const JWT_SECRET = jwtSecret;

const adminSignup = async (req, res) => {
  try {
    await body("email").isEmail().withMessage("Please enter a valid email address").run(req);
    await body("password").isLength({ min: 8 }).withMessage("Password must be at least 8 characters long").run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { name, email, password, confirmPassword } = req.body;
    const normalizedEmail = email.trim().toLowerCase();

    if (password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match" });
    }

    const existingAdmin = await db.select("tbl_admins", "id", "email = ?", [normalizedEmail]);
    if (existingAdmin) {
      return res.status(400).json({ message: "Email already exists" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await db.insert("tbl_admins", { name: name?.trim(), email: normalizedEmail, password: hashedPassword });

    res.status(201).json({ message: "Admin registered successfully" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const adminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const admin = await db.select(
      "tbl_admins",
      "id, name, email, password, created_at",
      "email = ?",
      [email.trim().toLowerCase()]
    );
    if (!admin) {
      return res.status(400).json({ message: "Invalid email or password" });
    }

    const isPasswordValid = await bcrypt.compare(password, admin.password);
    if (!isPasswordValid) {
      return res.status(400).json({ message: "Invalid email or password" });
    }

    const sessionToken = jwt.sign(
      { id: admin.id, email: admin.email },
      JWT_SECRET,
      { expiresIn: "8h" }
    );

    await db.update("tbl_admins", { session_token: sessionToken }, "id = ?", [admin.id]);

    res.json({
      message: "Login successful",
      token: sessionToken,
      admin: stripSensitive(admin),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getAdminProfile = async (req, res) => {
  try {
    const admin = await db.select("tbl_admins", ADMIN_SAFE_COLUMNS, "id = ?", [req.admin.id]);
    if (!admin) {
      return res.status(404).json({ message: "Admin not found" });
    }
    res.json({ admin });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const updateAdminProfile = async (req, res) => {
  try {
    const adminId = req.admin.id;
    const { name, email, currentPassword, newPassword } = req.body;

    const admin = await db.select("tbl_admins", "id, email, password", "id = ?", [adminId]);
    if (!admin) {
      return res.status(404).json({ message: "Admin not found" });
    }

    const updateData = {};
    if (name && name.trim()) updateData.name = name.trim();

    if (email && email.trim().toLowerCase() !== admin.email) {
      const normalizedEmail = email.trim().toLowerCase();
      const emailExists = await db.select("tbl_admins", "id", "email = ? AND id != ?", [
        normalizedEmail,
        adminId,
      ]);
      if (emailExists) {
        return res.status(400).json({ message: "Email already in use" });
      }
      updateData.email = normalizedEmail;
    }

    if (currentPassword && newPassword) {
      const isPasswordValid = await bcrypt.compare(currentPassword, admin.password);
      if (!isPasswordValid) {
        return res.status(400).json({ message: "Current password is incorrect" });
      }
      updateData.password = await bcrypt.hash(newPassword, 10);
    }

    if (Object.keys(updateData).length > 0) {
      await db.update("tbl_admins", updateData, "id = ?", [adminId]);
      res.json({ message: "Profile updated successfully" });
    } else {
      res.status(400).json({ message: "No data provided for update" });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getAllUsers = async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, {
      defaultLimit: 25,
      maxLimit: 200,
    });

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = req.query.status;

    const conditions = [];
    const params = [];

    if (search) {
      conditions.push("(name LIKE ? OR email LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like);
    }

    if (status === "active") {
      conditions.push("is_active = 1");
    } else if (status === "inactive") {
      conditions.push("is_active = 0");
    }

    const whereSQL = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [countRow, users] = await Promise.all([
      db.queryOne(`SELECT COUNT(*) AS count FROM tbl_users ${whereSQL}`, params),
      db.queryAll(
        `SELECT ${USER_SAFE_COLUMNS} FROM tbl_users ${whereSQL} ORDER BY id DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      ),
    ]);

    const total = countRow?.count || 0;

    res.json({
      users,
      pagination: paginatedResponse(users, total, page, limit).pagination,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const toggleUserActiveStatus = async (req, res) => {
  try {
    const { userId } = req.params;
    const { is_active } = req.body;

    if (is_active !== 0 && is_active !== 1) {
      return res
        .status(400)
        .json({ message: "Invalid value for is_active. It must be 0 or 1." });
    }

    const updatedFields =
      is_active === 0
        ? {
            is_active,
            subscription_type: null,
            subscription_status: null,
            subscription_start_date: null,
            subscription_end_date: null,
          }
        : { is_active };

    const result = await db.update("tbl_users", updatedFields, "id = ?", [userId]);
    if (result.affected_rows === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ message: "User active status updated successfully" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const createUserAndSendCredentials = async (req, res) => {
  try {
    const { email, name, subscription_type, start_date } = req.body;

    if (!email || !name || !subscription_type || !start_date) {
      return res.status(400).json({
        message: "Email, Name, Subscription Type, and Start Date are required",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const validTypes = ["monthly", "6-months"];
    if (!validTypes.includes(subscription_type)) {
      return res.status(400).json({ message: "Invalid subscription type" });
    }

    const existingUser = await db.select("tbl_users", "id", "email = ?", [normalizedEmail]);
    if (existingUser) {
      return res.status(400).json({ message: "Email already exists" });
    }

    const charset =
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-_=+";
    let password = "";
    for (let i = 0; i < 12; i++) {
      password += charset[crypto.randomInt(charset.length)];
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const startDate = new Date(start_date);
    startDate.setHours(0, 0, 0, 0);

    const trialEndDate = addDays(startDate, 7);
    const subscriptionStartDate = addDays(trialEndDate, 1);
    const subscriptionEndDate =
      subscription_type === "monthly"
        ? addMonths(subscriptionStartDate, 1)
        : addMonths(subscriptionStartDate, 6);

    await db.insert("tbl_users", {
      email: normalizedEmail,
      name: name.trim(),
      password: hashedPassword,
      subscription_type,
      subscription_status: "trial",
      subscription_start_date: format(subscriptionStartDate, "yyyy-MM-dd"),
      subscription_end_date: format(subscriptionEndDate, "yyyy-MM-dd"),
      trial_end_date: format(trialEndDate, "yyyy-MM-dd"),
      is_active: 1,
      created_at: new Date(),
      updated_at: new Date(),
    });

    await sendCredentialsEmail(name.trim(), normalizedEmail, password);

    res.status(201).json({
      message: "User created and credentials sent successfully",
      subscription_details: {
        trial_end_date: format(trialEndDate, "yyyy-MM-dd"),
        subscription_start_date: format(subscriptionStartDate, "yyyy-MM-dd"),
        subscription_end_date: format(subscriptionEndDate, "yyyy-MM-dd"),
        subscription_status: "trial",
        is_active: 1,
      },
    });
  } catch (err) {
    console.error("Error in createUserAndSendCredentials:", err);
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Email already exists" });
    }
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const checkTrialExpirations = async () => {
  try {
    const today = format(new Date(), "yyyy-MM-dd");

    await db.queryAll(
      `UPDATE tbl_users
       SET is_active = 0, subscription_status = 'expired', updated_at = NOW()
       WHERE trial_end_date <= ? AND subscription_status = 'trial'`,
      [today]
    );
  } catch (err) {
    console.error("Error in checkTrialExpirations:", err);
  }
};

const updateUser = async (req, res) => {
  try {
    const { email, subscription_type, start_date } = req.body;

    if (!email || !subscription_type) {
      return res
        .status(400)
        .json({ message: "Email and subscription type are required" });
    }

    const validTypes = ["monthly", "6-months"];
    if (!validTypes.includes(subscription_type)) {
      return res.status(400).json({ message: "Invalid subscription type" });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await db.select("tbl_users", "id, is_active", "email = ?", [normalizedEmail]);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const startDate = start_date ? new Date(start_date) : new Date();
    startDate.setHours(0, 0, 0, 0);

    const trialEndDate = addDays(startDate, 7);
    const subscriptionStartDate = addDays(trialEndDate, 1);
    const subscriptionEndDate =
      subscription_type === "monthly"
        ? addMonths(subscriptionStartDate, 1)
        : addMonths(subscriptionStartDate, 6);

    const subscriptionStatus = user.is_active === 0 ? "active" : "trial";

    await db.update(
      "tbl_users",
      {
        subscription_type,
        subscription_status: subscriptionStatus,
        subscription_start_date: format(subscriptionStartDate, "yyyy-MM-dd"),
        subscription_end_date: format(subscriptionEndDate, "yyyy-MM-dd"),
        trial_end_date: format(trialEndDate, "yyyy-MM-dd"),
        is_active: 1,
        updated_at: new Date(),
      },
      "id = ?",
      [user.id]
    );

    return res.status(200).json({
      message: "Subscription updated successfully",
      subscription_details: {
        subscription_type,
        subscription_start_date: format(subscriptionStartDate, "yyyy-MM-dd"),
        subscription_end_date: format(subscriptionEndDate, "yyyy-MM-dd"),
        trial_end_date: format(trialEndDate, "yyyy-MM-dd"),
        subscription_status: subscriptionStatus,
        is_active: 1,
      },
    });
  } catch (error) {
    console.error("Error updating subscription:", error);
    return res.status(500).json({ message: "Internal Server Error" });
  }
};

const getFreeUserCount = async (req, res) => {
  try {
    const result = await db.queryOne(
      "SELECT COUNT(*) AS count FROM tbl_users WHERE is_free_user = 1"
    );
    const freeUserCount = result?.count || 0;
    const remainingSlots = Math.max(0, 2000 - freeUserCount);

    res.json({
      message: "Free user count retrieved",
      free_user_count: freeUserCount,
      total_slots: 2000,
      remaining_slots: remainingSlots,
      percentage_filled: ((freeUserCount / 2000) * 100).toFixed(2),
    });
  } catch (error) {
    console.error("Error fetching free user count:", error.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getUserLoginStats = async (req, res) => {
  try {
    const userId = req.params.userId;
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 50 });

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    const [countRow, stats] = await Promise.all([
      db.queryOne("SELECT COUNT(*) AS count FROM tbl_login_activity WHERE user_id = ?", [userId]),
      db.queryAll(
        `SELECT id, user_id, ip_address, login_time, logout_time, login_date
         FROM tbl_login_activity
         WHERE user_id = ?
         ORDER BY login_time DESC
         LIMIT ? OFFSET ?`,
        [userId, limit, offset]
      ),
    ]);

    const total = countRow?.count || 0;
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
      message: "User login statistics retrieved",
      user_id: userId,
      total_sessions: total,
      stats: statsWithDuration,
      pagination: paginatedResponse(statsWithDuration, total, page, limit).pagination,
    });
  } catch (err) {
    console.error("Error fetching user login stats:", err.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Optimized: parallel aggregate CRM queries (users, activity, 7-day trend, support, feedback, newsletter, blogs)
const getOverallStats = async (req, res) => {
  try {
    const today = new Date().toISOString().split("T")[0];

    const [
      userAgg,
      activityAgg,
      dailyTrend,
      supportAgg,
      feedbackAgg,
      newsletterAgg,
      blogAgg,
      recentUsers,
      recentTickets,
    ] = await Promise.all([
      db.queryOne(
        `SELECT
           COUNT(*) AS total_users,
           COALESCE(SUM(CASE WHEN is_free_user = 1 THEN 1 ELSE 0 END), 0) AS free_users,
           COALESCE(SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END), 0) AS active_users
         FROM tbl_users`
      ),
      db.queryOne(
        `SELECT
           COALESCE(SUM(CASE WHEN login_date = ? THEN 1 ELSE 0 END), 0) AS today_logins,
           AVG(CASE WHEN logout_time IS NOT NULL THEN TIMESTAMPDIFF(MINUTE, login_time, logout_time) ELSE NULL END) AS avg_duration
         FROM tbl_login_activity`,
        [today]
      ),
      db.queryAll(
        `SELECT DATE_FORMAT(login_date, '%Y-%m-%d') AS date, COUNT(*) AS logins
         FROM tbl_login_activity
         WHERE login_date >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
         GROUP BY login_date
         ORDER BY login_date ASC`
      ),
      db.queryOne(
        `SELECT
           COUNT(*) AS total_tickets,
           COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_tickets
         FROM tbl_support_tickets`
      ).catch(() => ({ total_tickets: 0, open_tickets: 0 })),
      db.queryOne(
        `SELECT
           COUNT(*) AS total_feedback,
           COALESCE(ROUND(AVG(rating), 2), 0) AS avg_rating
         FROM tbl_feedback`
      ).catch(() => ({ total_feedback: 0, avg_rating: 0 })),
      db.queryOne(
        `SELECT
           COUNT(*) AS total_subscribers,
           COALESCE(SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END), 0) AS active_subscribers
         FROM tbl_newsletter_subscribers`
      ).catch(() => ({ total_subscribers: 0, active_subscribers: 0 })),
      db.queryOne(
        `SELECT
           COUNT(*) AS total_blogs,
           COALESCE(SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END), 0) AS published_blogs
         FROM tbl_blogs`
      ).catch(() => ({ total_blogs: 0, published_blogs: 0 })),
      db.queryAll(
        `SELECT id, name, email, is_active, is_free_user, subscription_type, subscription_status, created_at
         FROM tbl_users
         ORDER BY id DESC
         LIMIT 5`
      ),
      db.queryAll(
        `SELECT id, name, email, subject, status, created_at
         FROM tbl_support_tickets
         ORDER BY created_at DESC
         LIMIT 5`
      ).catch(() => []),
    ]);

    const total = Number(userAgg?.total_users || 0);
    const freeCount = Number(userAgg?.free_users || 0);
    const activeCount = Number(userAgg?.active_users || 0);
    const inactiveCount = Math.max(0, total - activeCount);
    const paidCount = Math.max(0, total - freeCount);
    const todayLoginCount = Number(activityAgg?.today_logins || 0);
    const avgDuration = activityAgg?.avg_duration ? Math.round(activityAgg.avg_duration) : 0;

    res.json({
      message: "Overall statistics retrieved",
      statistics: {
        total_users: total,
        active_users: activeCount,
        inactive_users: inactiveCount,
        free_users: freeCount,
        paid_users: paidCount,
        free_user_slots_remaining: Math.max(0, 2000 - freeCount),
        today_logins: todayLoginCount,
        average_session_duration_minutes: avgDuration,
        free_user_percentage: ((freeCount / 2000) * 100).toFixed(2),
        total_tickets: Number(supportAgg?.total_tickets || 0),
        open_tickets: Number(supportAgg?.open_tickets || 0),
        total_feedback: Number(feedbackAgg?.total_feedback || 0),
        avg_feedback_rating: Number(feedbackAgg?.avg_rating || 0),
        total_subscribers: Number(newsletterAgg?.total_subscribers || 0),
        active_subscribers: Number(newsletterAgg?.active_subscribers || 0),
        total_blogs: Number(blogAgg?.total_blogs || 0),
        published_blogs: Number(blogAgg?.published_blogs || 0),
      },
      daily_activity: dailyTrend || [],
      recent_users: recentUsers || [],
      recent_tickets: recentTickets || [],
    });
  } catch (error) {
    console.error("Error fetching overall stats:", error.stack);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getSupportTickets = async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25 });
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = req.query.status;

    const conditions = [];
    const params = [];

    if (status && ["open", "in_progress", "resolved", "closed"].includes(status)) {
      conditions.push("status = ?");
      params.push(status);
    }

    if (search) {
      const like = `%${search}%`;
      conditions.push("(name LIKE ? OR email LIKE ? OR subject LIKE ?)");
      params.push(like, like, like);
    }

    const whereSQL = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [countRow, tickets] = await Promise.all([
      db.queryOne(`SELECT COUNT(*) AS count FROM tbl_support_tickets ${whereSQL}`, params),
      db.queryAll(
        `SELECT id, name, email, subject, message, status, created_at
         FROM tbl_support_tickets
         ${whereSQL}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      ),
    ]);

    const total = countRow?.count || 0;

    res.json({
      tickets,
      pagination: paginatedResponse(tickets, total, page, limit).pagination,
    });
  } catch (error) {
    console.error("Error fetching support tickets:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const updateSupportTicketStatus = async (req, res) => {
  try {
    const { ticketId } = req.params;
    const { status } = req.body;
    const allowed = ["open", "in_progress", "resolved", "closed"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const result = await db.update("tbl_support_tickets", { status }, "id = ?", [ticketId]);
    if (result.affected_rows === 0) {
      return res.status(404).json({ message: "Ticket not found" });
    }

    res.json({ message: "Ticket status updated", status });
  } catch (error) {
    console.error("Error updating support ticket:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const getFeedback = async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25 });

    const [countRow, feedback] = await Promise.all([
      db.queryOne("SELECT COUNT(*) AS count FROM tbl_feedback"),
      db.queryAll(
        `SELECT id, name, email, rating, message, created_at
         FROM tbl_feedback
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
        [limit, offset]
      ),
    ]);

    const total = countRow?.count || 0;

    res.json({
      feedback,
      pagination: paginatedResponse(feedback, total, page, limit).pagination,
    });
  } catch (error) {
    console.error("Error fetching feedback:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

module.exports = {
  adminSignup,
  adminLogin,
  getAdminProfile,
  updateAdminProfile,
  getAllUsers,
  toggleUserActiveStatus,
  updateUser,
  createUserAndSendCredentials,
  checkTrialExpirations,
  getFreeUserCount,
  getUserLoginStats,
  getOverallStats,
  getSupportTickets,
  updateSupportTicketStatus,
  getFeedback,
};
