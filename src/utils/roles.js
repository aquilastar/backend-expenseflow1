// backend/src/utils/roles.js - SIMPLIFIED 2-ROLE SYSTEM

export const ROLES = {
  ADMIN: "admin",
  MANAGER: "manager",
};

export const PERMISSIONS = {
  // Admin-only permissions
  CREATE_COMPANY: "create_company",
  DELETE_COMPANY: "delete_company",
  INVITE_MANAGERS: "invite_managers",
  REMOVE_MANAGERS: "remove_managers",
  SET_COMPANY_SETTINGS: "set_company_settings",
  MARK_EXPENSES_PAID: "mark_expenses_paid",

  // Shared permissions (both admin and manager)
  VIEW_BUDGETS: "view_budgets",
  SET_BUDGETS: "set_budgets",
  VIEW_ALL_EXPENSES: "view_all_expenses",
  SUBMIT_EXPENSES: "submit_expenses",
  EDIT_EXPENSES: "edit_expenses",
  DELETE_EXPENSES: "delete_expenses",
  GENERATE_REPORTS: "generate_reports",
  EXPORT_DATA: "export_data",
  VIEW_ANALYTICS: "view_analytics",
};

const ROLE_PERMISSIONS = {
  admin: [
    PERMISSIONS.CREATE_COMPANY,
    PERMISSIONS.DELETE_COMPANY,
    PERMISSIONS.INVITE_MANAGERS,
    PERMISSIONS.REMOVE_MANAGERS,
    PERMISSIONS.SET_COMPANY_SETTINGS,
    PERMISSIONS.MARK_EXPENSES_PAID,
    PERMISSIONS.SET_BUDGETS,
    PERMISSIONS.VIEW_BUDGETS,
    PERMISSIONS.VIEW_ALL_EXPENSES,
    PERMISSIONS.SUBMIT_EXPENSES,
    PERMISSIONS.EDIT_EXPENSES,
    PERMISSIONS.DELETE_EXPENSES,
    PERMISSIONS.GENERATE_REPORTS,
    PERMISSIONS.EXPORT_DATA,
    PERMISSIONS.VIEW_ANALYTICS,
  ],

  manager: [
    PERMISSIONS.VIEW_BUDGETS,
    PERMISSIONS.SET_BUDGETS,
    PERMISSIONS.VIEW_ALL_EXPENSES,
    PERMISSIONS.SUBMIT_EXPENSES,
    PERMISSIONS.EDIT_EXPENSES,
    PERMISSIONS.DELETE_EXPENSES,
    PERMISSIONS.GENERATE_REPORTS,
    PERMISSIONS.EXPORT_DATA,
    PERMISSIONS.VIEW_ANALYTICS,
  ],
};

export const hasPermission = (user, permission) => {
  if (!user || !user.globalRole) return false;
  if (!permission) return false;

  const rolePermissions = ROLE_PERMISSIONS[user.globalRole] || [];
  return rolePermissions.includes(permission);
};

export const isAdmin = (user) => {
  return user?.globalRole === ROLES.ADMIN;
};

export const requirePermission = (permission) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: "Authentication required",
      });
    }

    if (hasPermission(req.user, permission)) {
      return next();
    }

    return res.status(403).json({
      success: false,
      error: "Insufficient permissions",
      required: permission,
      userRole: req.user.globalRole,
    });
  };
};

export const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      error: "Authentication required",
    });
  }

  if (!isAdmin(req.user)) {
    return res.status(403).json({
      success: false,
      error: "Admin access required",
      userRole: req.user.globalRole,
    });
  }

  next();
};
