import { query } from '../database/connection';
import { syncAdminUserType } from './adminUserType';

/**
 * Member Management Service
 * Handles CRUD operations for facility memberships
 */

export interface MemberWithProfile {
  userId: string;
  email: string;
  fullName: string;
  firstName?: string | null;
  lastName?: string | null;
  membershipId: string;
  membershipType: string;
  status: 'active' | 'pending' | 'expired' | 'suspended';
  isFacilityAdmin: boolean;
  isSubAdmin: boolean;
  isViewOnly: boolean;
  isPaymentLocked: boolean;
  paymentLockedAt?: string;
  lockoutAmountCents?: number | null;
  lockoutDescription?: string | null;
  startDate: string;
  endDate?: string;
  suspendedUntil?: string;
  skillLevel?: string;
  phone?: string;
  streetAddress?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  memberNumber?: string | null;
  createdAt: string;
}

export interface MemberUpdateData {
  membershipType?: string;
  status?: 'active' | 'pending' | 'expired' | 'suspended';
  isFacilityAdmin?: boolean;
  isSubAdmin?: boolean;
  isViewOnly?: boolean;
  isPaymentLocked?: boolean;
  lockoutAmountCents?: number | null;
  lockoutDescription?: string | null;
  endDate?: string;
  suspendedUntil?: string | null;
  memberNumber?: string | null;
}

/**
 * The member's name for admin screens. first_name/last_name are what the
 * profile editor keeps current; users.full_name can lag behind them (e.g. it
 * was saved as "Erum " with the last name dropped), so prefer the two parts
 * and fall back to full_name only when both are empty.
 */
const MEMBER_NAME_SQL = `COALESCE(
          NULLIF(TRIM(CONCAT_WS(' ', NULLIF(TRIM(u.first_name), ''), NULLIF(TRIM(u.last_name), ''))), ''),
          TRIM(u.full_name)
        )`;

/**
 * Get all members for a facility with their profiles
 */
export async function getFacilityMembers(facilityId: string, searchTerm?: string): Promise<MemberWithProfile[]> {
  try {
    // Auto-reactivate expired suspensions
    await query(
      `UPDATE facility_memberships
       SET status = 'active', suspended_until = NULL
       WHERE status = 'suspended'
         AND suspended_until IS NOT NULL
         AND suspended_until <= NOW()
         AND facility_id = $1`,
      [facilityId]
    );

    let queryText = `SELECT
        u.id as "userId",
        u.email,
        ${MEMBER_NAME_SQL} as "fullName",
        NULLIF(TRIM(u.first_name), '') as "firstName",
        NULLIF(TRIM(u.last_name), '') as "lastName",
        u.phone,
        u.street_address as "streetAddress",
        u.city,
        u.state,
        u.zip_code as "zipCode",
        fm.id as "membershipId",
        fm.membership_type as "membershipType",
        fm.status,
        CASE WHEN fa.id IS NOT NULL THEN true ELSE false END as "isFacilityAdmin",
        COALESCE(fm.is_sub_admin, false) as "isSubAdmin",
        COALESCE(fm.is_view_only, false) as "isViewOnly",
        COALESCE(fm.is_payment_locked, false) as "isPaymentLocked",
        fm.payment_locked_at as "paymentLockedAt",
        fm.lockout_amount_cents as "lockoutAmountCents",
        fm.lockout_description as "lockoutDescription",
        TO_CHAR(fm.start_date, 'YYYY-MM-DD') as "startDate",
        TO_CHAR(fm.end_date, 'YYYY-MM-DD') as "endDate",
        TO_CHAR(fm.suspended_until, 'YYYY-MM-DD"T"HH24:MI:SS') as "suspendedUntil",
        fm.created_at as "createdAt",
        fm.member_number as "memberNumber",
        pp.skill_level as "skillLevel"
       FROM facility_memberships fm
       JOIN users u ON fm.user_id = u.id
       LEFT JOIN player_profiles pp ON u.id = pp.user_id
       LEFT JOIN facility_admins fa ON fa.user_id = fm.user_id AND fa.facility_id = fm.facility_id AND fa.status = 'active'
       WHERE fm.facility_id = $1`;

    const params: any[] = [facilityId];

    if (searchTerm) {
      queryText += ` AND (
        LOWER(u.full_name) LIKE LOWER($2)
        OR LOWER(${MEMBER_NAME_SQL}) LIKE LOWER($2)
        OR LOWER(u.email) LIKE LOWER($2)
        OR LOWER(u.street_address) LIKE LOWER($2)
      )`;
      params.push(`%${searchTerm}%`);
    }

    queryText += ` ORDER BY fm.created_at DESC`;

    const result = await query(queryText, params);

    return result.rows;
  } catch (error) {
    console.error('Get facility members error:', error);
    throw new Error('Failed to fetch facility members');
  }
}

/**
 * Get a specific member's details
 */
export async function getMemberDetails(facilityId: string, userId: string): Promise<MemberWithProfile | null> {
  try {
    const result = await query(
      `SELECT
        u.id as "userId",
        u.email,
        ${MEMBER_NAME_SQL} as "fullName",
        NULLIF(TRIM(u.first_name), '') as "firstName",
        NULLIF(TRIM(u.last_name), '') as "lastName",
        u.phone,
        u.street_address as "streetAddress",
        u.city,
        u.state,
        u.zip_code as "zipCode",
        fm.id as "membershipId",
        fm.membership_type as "membershipType",
        fm.status,
        CASE WHEN fa.id IS NOT NULL THEN true ELSE false END as "isFacilityAdmin",
        COALESCE(fm.is_sub_admin, false) as "isSubAdmin",
        COALESCE(fm.is_view_only, false) as "isViewOnly",
        COALESCE(fm.is_payment_locked, false) as "isPaymentLocked",
        fm.payment_locked_at as "paymentLockedAt",
        fm.lockout_amount_cents as "lockoutAmountCents",
        fm.lockout_description as "lockoutDescription",
        TO_CHAR(fm.start_date, 'YYYY-MM-DD') as "startDate",
        TO_CHAR(fm.end_date, 'YYYY-MM-DD') as "endDate",
        TO_CHAR(fm.suspended_until, 'YYYY-MM-DD"T"HH24:MI:SS') as "suspendedUntil",
        fm.created_at as "createdAt",
        fm.member_number as "memberNumber",
        pp.skill_level as "skillLevel"
       FROM facility_memberships fm
       JOIN users u ON fm.user_id = u.id
       LEFT JOIN player_profiles pp ON u.id = pp.user_id
       LEFT JOIN facility_admins fa ON fa.user_id = fm.user_id AND fa.facility_id = fm.facility_id AND fa.status = 'active'
       WHERE fm.facility_id = $1 AND u.id = $2`,
      [facilityId, userId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return result.rows[0];
  } catch (error) {
    console.error('Get member details error:', error);
    throw new Error('Failed to fetch member details');
  }
}

export interface PaymentLockoutStatus {
  facilityId: string;
  facilityName: string;
  lockedAt?: string;
  amountCents?: number | null;
  description?: string | null;
}

/**
 * Get payment lockout status for a user (first locked membership if any).
 */
export async function getUserPaymentLockout(userId: string): Promise<PaymentLockoutStatus | null> {
  try {
    const result = await query(
      `SELECT fm.facility_id as "facilityId",
              f.name as "facilityName",
              fm.payment_locked_at as "lockedAt",
              fm.lockout_amount_cents as "amountCents",
              fm.lockout_description as "description"
       FROM facility_memberships fm
       JOIN facilities f ON f.id = fm.facility_id
       WHERE fm.user_id = $1 AND fm.is_payment_locked = true
       ORDER BY fm.payment_locked_at DESC NULLS LAST
       LIMIT 1`,
      [userId]
    );

    if (result.rows.length === 0) return null;
    return result.rows[0];
  } catch (error) {
    console.error('Get user payment lockout error:', error);
    throw new Error('Failed to fetch payment lockout status');
  }
}

/**
 * Update a member's facility membership
 */
export async function updateMemberMembership(
  facilityId: string,
  userId: string,
  updates: MemberUpdateData
): Promise<boolean> {
  try {
    const fields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (updates.membershipType !== undefined) {
      fields.push(`membership_type = $${paramIndex++}`);
      values.push(updates.membershipType);
    }

    if (updates.status !== undefined) {
      if (updates.status === 'active') {
        const { checkMaxAccountsPerAddressAllowed } = await import('./maxAccountsPerAddressService');
        const addressLimitCheck = await checkMaxAccountsPerAddressAllowed(facilityId, userId);
        if (!addressLimitCheck.allowed) {
          throw new Error(
            addressLimitCheck.message ||
              "You've hit the max number of accounts under this address."
          );
        }
      }
      fields.push(`status = $${paramIndex++}`);
      values.push(updates.status);
    }

    if (updates.isFacilityAdmin !== undefined) {
      fields.push(`is_facility_admin = $${paramIndex++}`);
      values.push(updates.isFacilityAdmin);
    }

    if (updates.isSubAdmin !== undefined) {
      fields.push(`is_sub_admin = $${paramIndex++}`);
      values.push(updates.isSubAdmin);
    }

    if (updates.isViewOnly !== undefined) {
      fields.push(`is_view_only = $${paramIndex++}`);
      values.push(updates.isViewOnly);
    }

    if (updates.isPaymentLocked !== undefined) {
      fields.push(`is_payment_locked = $${paramIndex++}`);
      values.push(updates.isPaymentLocked);
      fields.push(`payment_locked_at = $${paramIndex++}`);
      values.push(updates.isPaymentLocked ? new Date().toISOString() : null);
      if (!updates.isPaymentLocked) {
        // Clearing lockout — also wipe payment details
        fields.push(`lockout_amount_cents = $${paramIndex++}`);
        values.push(null);
        fields.push(`lockout_description = $${paramIndex++}`);
        values.push(null);
      }
    }

    if (updates.lockoutAmountCents !== undefined) {
      fields.push(`lockout_amount_cents = $${paramIndex++}`);
      values.push(updates.lockoutAmountCents);
    }

    if (updates.lockoutDescription !== undefined) {
      fields.push(`lockout_description = $${paramIndex++}`);
      values.push(updates.lockoutDescription);
    }

    if (updates.endDate !== undefined) {
      fields.push(`end_date = $${paramIndex++}`);
      values.push(updates.endDate);
    }

    if (updates.suspendedUntil !== undefined) {
      fields.push(`suspended_until = $${paramIndex++}`);
      values.push(updates.suspendedUntil);
    }

    if (updates.memberNumber !== undefined) {
      fields.push(`member_number = $${paramIndex++}`);
      values.push(updates.memberNumber);
    }

    if (fields.length === 0) {
      return false;
    }

    values.push(facilityId, userId);

    const result = await query(
      `UPDATE facility_memberships
       SET ${fields.join(', ')}
       WHERE facility_id = $${paramIndex++} AND user_id = $${paramIndex}`,
      values
    );

    return result.rowCount > 0;
  } catch (error) {
    console.error('Update member membership error:', error);
    if (error instanceof Error && error.message.includes('max number of accounts')) {
      throw error;
    }
    throw new Error('Failed to update member membership');
  }
}

/**
 * Remove a member from a facility (does NOT delete the user account)
 */
export async function removeMemberFromFacility(facilityId: string, userId: string): Promise<boolean> {
  try {
    const result = await query(
      `DELETE FROM facility_memberships
       WHERE facility_id = $1 AND user_id = $2`,
      [facilityId, userId]
    );

    return result.rowCount > 0;
  } catch (error) {
    console.error('Remove member from facility error:', error);
    throw new Error('Failed to remove member from facility');
  }
}

/**
 * Add a new member to a facility
 */
export async function addMemberToFacility(
  facilityId: string,
  userId: string,
  membershipType: string = 'Full',
  isFacilityAdmin: boolean = false
): Promise<boolean> {
  try {
    await query(
      `INSERT INTO facility_memberships (user_id, facility_id, membership_type, is_facility_admin, status, start_date)
       VALUES ($1, $2, $3, $4, 'active', CURRENT_DATE)
       ON CONFLICT (user_id, facility_id)
       DO UPDATE SET
         membership_type = $3,
         is_facility_admin = $4,
         status = 'active'`,
      [userId, facilityId, membershipType, isFacilityAdmin]
    );

    return true;
  } catch (error) {
    console.error('Add member to facility error:', error);
    throw new Error('Failed to add member to facility');
  }
}

/**
 * Set a member as facility admin
 */
export async function setMemberAsAdmin(
  facilityId: string,
  userId: string,
  isAdmin: boolean
): Promise<boolean> {
  try {
    // Update facility_memberships flag
    const result = await query(
      `UPDATE facility_memberships
       SET is_facility_admin = $1
       WHERE facility_id = $2 AND user_id = $3`,
      [isAdmin, facilityId, userId]
    );

    if (result.rowCount === 0) return false;

    // Sync facility_admins table (source of truth)
    if (isAdmin) {
      await query(
        `INSERT INTO facility_admins (user_id, facility_id, status, permissions)
         VALUES ($1, $2, 'active', '{"manage_courts": true, "manage_bookings": true, "manage_admins": true, "manage_bulletin": true, "manage_rules": true}'::jsonb)
         ON CONFLICT (user_id, facility_id) DO UPDATE SET status = 'active'`,
        [userId, facilityId]
      );
    } else {
      await query(
        `DELETE FROM facility_admins WHERE user_id = $1 AND facility_id = $2`,
        [userId, facilityId]
      );
    }
    await syncAdminUserType(userId);

    return true;
  } catch (error) {
    console.error('Set member as admin error:', error);
    throw new Error('Failed to update admin status');
  }
}


/**
 * Check if a user is a facility admin
 */
export async function isFacilityAdmin(facilityId: string, userId: string): Promise<boolean> {
  try {
    // Platform super admins administer every facility.
    const superAdmin = await query(
      `SELECT 1 FROM users WHERE id = $1 AND is_super_admin = true`,
      [userId]
    );
    if (superAdmin.rows.length > 0) return true;

    const result = await query(
      `SELECT is_facility_admin as "isFacilityAdmin"
       FROM facility_memberships
       WHERE facility_id = $1 AND user_id = $2 AND status = 'active'`,
      [facilityId, userId]
    );

    if (result.rows.length === 0) {
      return false;
    }

    return result.rows[0].isFacilityAdmin;
  } catch (error) {
    console.error('Check facility admin error:', error);
    return false;
  }
}
