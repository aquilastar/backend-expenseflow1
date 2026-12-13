// backend/src/utils/emailTemplates.js
//
// Every template returns { subject, html, text }. Anything user-controlled
// (names, descriptions, reasons, company names) is escaped with `esc()` before it
// goes into HTML, and the plain-text part carries the same content with no markup.
import { FilterXSS } from 'xss';

// Empty allowlist: every tag is escaped into inert text (`<b>` → `&lt;b&gt;`).
// Use only in text nodes between tags, never inside HTML attributes.
const plainContent = new FilterXSS({ whiteList: {} });
const esc = (value) => plainContent.process(String(value ?? ''));

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
const APP_NAME = process.env.APP_NAME || 'ExpenseFlow';

const COLORS = {
  primary: '#3B82F6',
  success: '#10B981',
  warning: '#F59E0B',
  danger: '#EF4444',
  text: '#1F2937',
  textLight: '#6B7280',
  border: '#E5E7EB',
  background: '#F9FAFB'
};

// Helper functions
const formatCurrency = (amount) => {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'DZD'
  }).format(amount);
};

const formatDate = (date) => {
  return new Date(date).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
};

const formatPercentage = (value) => {
  return `${Math.round(value)}%`;
};

// Base email wrapper
const emailWrapper = (content, title) => {
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title}</title>
      <style>
        body {
          font-family: Arial, Helvetica, sans-serif;
          line-height: 1.6;
          color: ${COLORS.text};
          margin: 0;
          padding: 0;
          background-color: ${COLORS.background};
        }
        .container {
          max-width: 600px;
          margin: 0 auto;
          background-color: #ffffff;
        }
        .header {
          background: linear-gradient(135deg, ${COLORS.primary} 0%, #2563EB 100%);
          padding: 30px;
          text-align: center;
        }
        .header h1 {
          color: #ffffff;
          margin: 0;
          font-size: 24px;
        }
        .content {
          padding: 40px 30px;
        }
        .button {
          display: inline-block;
          background-color: ${COLORS.primary};
          color: #ffffff;
          padding: 14px 28px;
          text-decoration: none;
          border-radius: 6px;
          margin: 20px 0;
          font-weight: 600;
        }
        .footer {
          background-color: ${COLORS.background};
          padding: 20px 30px;
          text-align: center;
          color: ${COLORS.textLight};
          font-size: 14px;
        }
        table {
          width: 100%;
          border-collapse: collapse;
          margin: 20px 0;
        }
        td {
          padding: 12px;
          border-bottom: 1px solid ${COLORS.border};
        }
        .label {
          font-weight: 600;
          color: ${COLORS.textLight};
        }
        @media only screen and (max-width: 480px) {
          .content {
            padding: 20px;
          }
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>${APP_NAME}</h1>
        </div>
        <div class="content">
          ${content}
        </div>
        <div class="footer">
          <p>© ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
          <p>You're receiving this email because you're a member of ${APP_NAME}.</p>
        </div>
      </div>
    </body>
    </html>
  `;
};

// Expense Approved Email
export const expenseApprovedEmail = (expense, approver) => {
  const content = `
    <div style="background-color: ${COLORS.success}; color: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
      <h2 style="margin: 0; font-size: 20px;">✅ Expense Approved</h2>
    </div>
    
    <p>Good news! Your expense has been approved by <strong>${esc(approver.firstName)} ${esc(approver.lastName)}</strong>.</p>
    
    <table>
      <tr>
        <td class="label">Amount</td>
        <td><strong>${formatCurrency(expense.amount)}</strong></td>
      </tr>
      <tr>
        <td class="label">Category</td>
        <td>${esc(expense.category)}</td>
      </tr>
      <tr>
        <td class="label">Description</td>
        <td>${esc(expense.description)}</td>
      </tr>
      <tr>
        <td class="label">Date</td>
        <td>${formatDate(expense.date)}</td>
      </tr>
    </table>
    
    <center>
      <a href="${FRONTEND_URL}/expenses" class="button">View Expenses</a>
    </center>
  `;
  
  return {
    subject: `✅ Expense Approved - ${expense.description}`,
    html: emailWrapper(content, 'Expense Approved'),
    text: [
      `Good news! Your expense has been approved by ${approver.firstName} ${approver.lastName}.`,
      '',
      `Amount: ${formatCurrency(expense.amount)}`,
      `Category: ${expense.category}`,
      `Description: ${expense.description}`,
      `Date: ${formatDate(expense.date)}`,
      '',
      `View expenses: ${FRONTEND_URL}/expenses`
    ].join('\n')
  };
};

// Expense Rejected Email
export const expenseRejectedEmail = (expense, reason) => {
  const content = `
    <div style="background-color: ${COLORS.danger}; color: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
      <h2 style="margin: 0; font-size: 20px;">❌ Expense Rejected</h2>
    </div>
    
    <p>Your expense has been rejected and will not be reimbursed.</p>
    
    ${reason ? `
      <div style="background-color: #FEF3C7; border-left: 4px solid ${COLORS.warning}; padding: 15px; margin: 20px 0;">
        <p style="margin: 0; font-weight: 600;">Rejection Reason:</p>
        <p style="margin: 5px 0 0 0;">${esc(reason)}</p>
      </div>
    ` : ''}
    
    <table>
      <tr>
        <td class="label">Amount</td>
        <td><strong>${formatCurrency(expense.amount)}</strong></td>
      </tr>
      <tr>
        <td class="label">Category</td>
        <td>${esc(expense.category)}</td>
      </tr>
      <tr>
        <td class="label">Description</td>
        <td>${esc(expense.description)}</td>
      </tr>
    </table>
    
    <center>
      <a href="${FRONTEND_URL}/expenses" class="button" style="background-color: ${COLORS.danger};">Review Expense</a>
    </center>
  `;
  
  return {
    subject: `❌ Expense Rejected - ${expense.description}`,
    html: emailWrapper(content, 'Expense Rejected'),
    text: [
      'Your expense has been rejected and will not be reimbursed.',
      ...(reason ? ['', `Rejection reason: ${reason}`] : []),
      '',
      `Amount: ${formatCurrency(expense.amount)}`,
      `Category: ${expense.category}`,
      `Description: ${expense.description}`,
      '',
      `Review expense: ${FRONTEND_URL}/expenses`
    ].join('\n')
  };
};

// Budget Alert Email
export const budgetAlertEmail = (budget, percentage, type) => {
  const isExceeded = type === 'exceeded';
  const color = isExceeded ? COLORS.danger : COLORS.warning;
  const icon = isExceeded ? '🚨' : '⚠️';
  const title = isExceeded ? 'Budget Exceeded' : 'Budget Warning';
  
  const content = `
    <div style="background-color: ${color}; color: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
      <h2 style="margin: 0; font-size: 20px;">${icon} ${title}</h2>
    </div>
    
    <p>Your <strong>${esc(budget.category)}</strong> budget has reached <strong>${formatPercentage(percentage)}</strong> of its limit.</p>
    
    <div style="background-color: ${COLORS.background}; border-radius: 8px; padding: 4px; margin: 20px 0;">
      <div style="background-color: ${color}; height: 30px; border-radius: 4px; width: ${Math.min(percentage, 100)}%; display: flex; align-items: center; justify-content: center; color: white; font-weight: 600;">
        ${formatPercentage(percentage)}
      </div>
    </div>
    
    <table>
      <tr>
        <td class="label">Budget Limit</td>
        <td><strong>${formatCurrency(budget.amount)}</strong></td>
      </tr>
      <tr>
        <td class="label">Current Spending</td>
        <td><strong>${formatCurrency(budget.currentSpending)}</strong></td>
      </tr>
      <tr>
        <td class="label">Remaining</td>
        <td style="color: ${isExceeded ? COLORS.danger : COLORS.success};">
          <strong>${formatCurrency(Math.max(0, budget.amount - budget.currentSpending))}</strong>
        </td>
      </tr>
    </table>
    
    <center>
      <a href="${FRONTEND_URL}/budgets" class="button" style="background-color: ${color};">View Budget Details</a>
    </center>
  `;
  
  return {
    subject: `${icon} ${title} - ${budget.category} (${formatPercentage(percentage)})`,
    html: emailWrapper(content, title),
    text: [
      `Your ${budget.category} budget has reached ${formatPercentage(percentage)} of its limit.`,
      '',
      `Budget limit: ${formatCurrency(budget.amount)}`,
      `Current spending: ${formatCurrency(budget.currentSpending)}`,
      `Remaining: ${formatCurrency(Math.max(0, budget.amount - budget.currentSpending))}`,
      '',
      `View budget details: ${FRONTEND_URL}/budgets`
    ].join('\n')
  };
};

// Invitation Email
export const invitationEmail = (invitation, companyName) => {
  const content = `
    <div style="background: linear-gradient(135deg, ${COLORS.primary} 0%, #7C3AED 100%); color: white; padding: 30px; border-radius: 8px; margin-bottom: 20px; text-align: center;">
      <h2 style="margin: 0; font-size: 24px;">📧 You're Invited!</h2>
    </div>
    
    <p>Hello!</p>
    
    <p><strong>${esc(invitation.inviterName)}</strong> has invited you to join <strong>${esc(companyName)}</strong> on ${APP_NAME}.</p>
    
    <div style="background-color: ${COLORS.background}; padding: 20px; border-radius: 8px; margin: 20px 0;">
      <h3 style="margin-top: 0; color: ${COLORS.primary};">What is ${APP_NAME}?</h3>
      <p style="margin-bottom: 0;">A modern expense management platform that helps teams track, approve, and manage expenses efficiently.</p>
    </div>
    
    <center>
      <a href="${FRONTEND_URL}/register?token=${encodeURIComponent(invitation.token)}" class="button" style="font-size: 16px; padding: 16px 32px;">Accept Invitation</a>
    </center>
    
    <p style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 30px;">
      <strong>Note:</strong> This invitation expires in 7 days. If you didn't expect this invitation, you can safely ignore this email.
    </p>
  `;
  
  return {
    subject: `📧 You're invited to join ${companyName} on ${APP_NAME}`,
    html: emailWrapper(content, 'Invitation'),
    text: [
      `${invitation.inviterName} has invited you to join ${companyName} on ${APP_NAME}.`,
      '',
      `Accept the invitation: ${FRONTEND_URL}/register?token=${encodeURIComponent(invitation.token)}`,
      '',
      "This invitation expires in 7 days. If you didn't expect it, you can ignore this email."
    ].join('\n')
  };
};

// Links are built from FRONTEND_URL (env), never from request headers
const tokenLink = (path, token) => `${FRONTEND_URL}${path}?token=${encodeURIComponent(token)}`;

// Password Reset Email
export const passwordResetEmail = (user, token, expiresIn) => {
  const link = tokenLink('/reset-password', token);
  const content = `
    <h2>Reset your password</h2>

    <p>Hi ${esc(user.firstName)},</p>

    <p>We received a request to reset the password for your ${APP_NAME} account. This link works once and expires in ${esc(expiresIn)}.</p>

    <center>
      <a href="${link}" class="button">Reset Password</a>
    </center>

    <p style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 30px;">
      If you didn't request a password reset, you can safely ignore this email — your password won't change.
      Resetting your password signs you out of every device.
    </p>
  `;

  return {
    subject: `Reset your ${APP_NAME} password`,
    html: emailWrapper(content, 'Reset your password'),
    text: [
      `Hi ${user.firstName},`,
      '',
      `We received a request to reset the password for your ${APP_NAME} account.`,
      `Reset it here (works once, expires in ${expiresIn}): ${link}`,
      '',
      "If you didn't request a password reset, you can ignore this email — your password won't change.",
      'Resetting your password signs you out of every device.'
    ].join('\n')
  };
};

// Email Verification Email
export const emailVerificationEmail = (user, token, expiresIn) => {
  const link = tokenLink('/verify-email', token);
  const content = `
    <h2>Confirm your email address</h2>

    <p>Hi ${esc(user.firstName)},</p>

    <p>Please confirm that this is the email address for your ${APP_NAME} account. This link expires in ${esc(expiresIn)}.</p>

    <center>
      <a href="${link}" class="button">Verify Email</a>
    </center>

    <p style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 30px;">
      If you didn't create a ${APP_NAME} account, you can safely ignore this email.
    </p>
  `;

  return {
    subject: `Confirm your email for ${APP_NAME}`,
    html: emailWrapper(content, 'Confirm your email'),
    text: [
      `Hi ${user.firstName},`,
      '',
      `Please confirm that this is the email address for your ${APP_NAME} account.`,
      `Verify it here (expires in ${expiresIn}): ${link}`,
      '',
      `If you didn't create a ${APP_NAME} account, you can ignore this email.`
    ].join('\n')
  };
};

// Weekly Digest Email (restored from git history; now escaped + plain-text part)
export const weeklyDigestEmail = (user, stats) => {
  const content = `
    <h2>Hi ${esc(user.firstName)},</h2>

    <p style="color: ${COLORS.textLight};">Here's your expense summary for the week of <strong>${formatDate(stats.weekStart)}</strong> to <strong>${formatDate(stats.weekEnd)}</strong>.</p>

    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px; margin: 30px 0;">
      <div style="background-color: ${COLORS.background}; padding: 20px; border-radius: 8px; text-align: center;">
        <div style="font-size: 32px; font-weight: 700; color: ${COLORS.primary};">${formatCurrency(stats.totalSpent)}</div>
        <div style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 5px;">Total Spent</div>
      </div>

      <div style="background-color: ${COLORS.background}; padding: 20px; border-radius: 8px; text-align: center;">
        <div style="font-size: 32px; font-weight: 700; color: ${COLORS.primary};">${stats.expenseCount}</div>
        <div style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 5px;">Expenses</div>
      </div>

      <div style="background-color: ${COLORS.background}; padding: 20px; border-radius: 8px; text-align: center;">
        <div style="font-size: 20px; font-weight: 700; color: ${COLORS.primary};">${esc(stats.topCategory)}</div>
        <div style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 5px;">Top Category</div>
      </div>

      <div style="background-color: ${COLORS.background}; padding: 20px; border-radius: 8px; text-align: center;">
        <div style="font-size: 32px; font-weight: 700; color: ${stats.pendingCount > 0 ? COLORS.warning : COLORS.success};">${stats.pendingCount}</div>
        <div style="color: ${COLORS.textLight}; font-size: 14px; margin-top: 5px;">Pending Approval</div>
      </div>
    </div>

    <center>
      <a href="${FRONTEND_URL}/analytics" class="button">View Full Report</a>
    </center>
  `;

  return {
    subject: `📊 Your Weekly Expense Summary - ${formatDate(stats.weekEnd)}`,
    html: emailWrapper(content, 'Weekly Summary'),
    text: [
      `Hi ${user.firstName},`,
      '',
      `Here's your expense summary for the week of ${formatDate(stats.weekStart)} to ${formatDate(stats.weekEnd)}.`,
      '',
      `Total spent: ${formatCurrency(stats.totalSpent)}`,
      `Expenses: ${stats.expenseCount}`,
      `Top category: ${stats.topCategory}`,
      `Pending approval: ${stats.pendingCount}`,
      '',
      `View the full report: ${FRONTEND_URL}/analytics`
    ].join('\n')
  };
};
