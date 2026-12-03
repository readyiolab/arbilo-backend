const cron = require('node-cron');
const { format } = require('date-fns');
const db = require('../config/db_settings');
const transporter = require('../services/mailer');

const updateSubscriptionStatuses = async () => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const formattedDate = format(today, 'yyyy-MM-dd');

    await Promise.all([
      db.queryAll(
        `UPDATE tbl_users 
         SET is_active = 0, subscription_status = 'expired', updated_at = NOW()
         WHERE trial_end_date <= ? AND subscription_status = 'trial' AND is_active = 1`,
        [formattedDate]
      ),
      db.queryAll(
        `UPDATE tbl_users 
         SET is_active = 1, subscription_status = 'active', updated_at = NOW()
         WHERE subscription_start_date <= ? AND subscription_status = 'pending'`,
        [formattedDate]
      ),
      db.queryAll(
        `UPDATE tbl_users 
         SET is_active = 0, subscription_status = 'expired', updated_at = NOW()
         WHERE subscription_end_date < ? AND is_active = 1 AND subscription_status = 'active'`,
        [formattedDate]
      ),
    ]);

    console.log(`Subscription status check completed for ${formattedDate}`);
  } catch (error) {
    console.error('Error updating subscription statuses:', error);
  }
};

const sendTrialReminder = async () => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const reminderDate1 = new Date(today);
    reminderDate1.setDate(today.getDate() + 1);
    const reminderDate2 = new Date(today);
    reminderDate2.setDate(today.getDate() + 2);
    const formattedDate1 = format(reminderDate1, 'yyyy-MM-dd');
    const formattedDate2 = format(reminderDate2, 'yyyy-MM-dd');

    // Fixed: db.queryAll returns array (db.query returned only 1st row and crashed for..of)
    const users = await db.queryAll(
      `SELECT id, name, email, trial_end_date
       FROM tbl_users 
       WHERE trial_end_date IN (?, ?) 
         AND subscription_status = 'trial' 
         AND is_active = 1`,
      [formattedDate1, formattedDate2]
    );

    if (!Array.isArray(users) || users.length === 0) return;

    await Promise.allSettled(
      users.map((user) =>
        transporter.sendMail({
          from: 'hello@arbilo.com',
          to: user.email,
          subject: 'Your Arbilo Trial Ends Soon!',
          html: `
            <h2>Hi ${user.name},</h2>
            <p>Your 7-day free trial ends on ${format(new Date(user.trial_end_date), 'yyyy-MM-dd')}.</p>
            <p>Best regards,<br>Arbilo Team</p>
          `,
        })
      )
    );
    console.log(`Trial reminder emails processed for ${users.length} users`);
  } catch (error) {
    console.error('Error sending trial reminder emails:', error);
  }
};

cron.schedule('0 0 * * *', updateSubscriptionStatuses);
cron.schedule('0 9 * * *', sendTrialReminder);

module.exports = {
  sendTrialReminder,
  updateSubscriptionStatuses,
};
