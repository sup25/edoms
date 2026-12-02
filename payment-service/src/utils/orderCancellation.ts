import { QueryTypes, Transaction } from "sequelize";
import sequelize from "../config/db";

/*
 * Arbitrary namespace for this service's per-order advisory locks, so they
 * cannot collide with an advisory lock taken for some other purpose.
 */
const ORDER_LOCK_NAMESPACE = 4204;

/**
 * Serialises everything payment does for one order.
 *
 * `inventory.order.reserved` and `order.cancelled` arrive on different queues
 * and can be handled at the same moment. The charge holds this lock for the
 * whole Stripe call, so a cancellation either lands first (and the charge is
 * refused) or waits until the charge is recorded (and is flagged for a
 * refund). Without it, a cancellation arriving mid-charge would slip through
 * both checks.
 *
 * A transaction-scoped advisory lock is released on commit or rollback, so
 * there is nothing to clean up.
 */
export async function lockOrder(orderId: number, transaction: Transaction): Promise<void> {
  await sequelize.query("SELECT pg_advisory_xact_lock(:ns, :orderId)", {
    replacements: { ns: ORDER_LOCK_NAMESPACE, orderId },
    type: QueryTypes.SELECT,
    transaction,
  });
}

export async function isOrderCancelled(
  orderId: number,
  transaction: Transaction
): Promise<boolean> {
  const rows = await sequelize.query<{ order_id: number }>(
    "SELECT order_id FROM cancelled_orders WHERE order_id = :orderId",
    { replacements: { orderId }, type: QueryTypes.SELECT, transaction }
  );
  return rows.length > 0;
}

/** Idempotent: recording the same cancellation twice is a no-op. */
export async function markOrderCancelled(
  orderId: number,
  reason: string | undefined,
  transaction: Transaction
): Promise<void> {
  await sequelize.query(
    `INSERT INTO cancelled_orders (order_id, reason)
     VALUES (:orderId, :reason)
     ON CONFLICT (order_id) DO NOTHING`,
    {
      replacements: { orderId, reason: reason ?? null },
      type: QueryTypes.INSERT,
      transaction,
    }
  );
}
