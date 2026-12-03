-- Do not allow role changes or deactivation to remove the final active administrator.
CREATE TRIGGER IF NOT EXISTS prevent_last_active_admin_update
BEFORE UPDATE OF role, active ON staff_access
WHEN OLD.active = 1 AND OLD.role = 'administrator'
  AND (NEW.active != 1 OR NEW.role != 'administrator')
  AND (SELECT COUNT(*) FROM staff_access WHERE active = 1 AND role = 'administrator') <= 1
BEGIN
  SELECT RAISE(ABORT, 'last_active_administrator');
END;

CREATE TRIGGER IF NOT EXISTS prevent_last_active_admin_delete
BEFORE DELETE ON staff_access
WHEN OLD.active = 1 AND OLD.role = 'administrator'
  AND (SELECT COUNT(*) FROM staff_access WHERE active = 1 AND role = 'administrator') <= 1
BEGIN
  SELECT RAISE(ABORT, 'last_active_administrator');
END;
