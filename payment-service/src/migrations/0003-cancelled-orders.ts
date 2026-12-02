import type { Migration } from "../config/migrator";

/**
 * Orders the saga has given up on.
 *
 * When order-service's timeout cancels an order it publishes `order.cancelled`.
 * Payment records the id here so that an `inventory.order.reserved` for the
 * same order which is still sitting in the queue - the usual reason the order
 * timed out is that payment was down - is refused when it finally arrives,
 * instead of charging a customer who was told the order was cancelled.
 */
export const up: Migration = async ({ context: sequelize }) => {
  await sequelize.query(`CREATE TABLE IF NOT EXISTS cancelled_orders (
  order_id INTEGER NOT NULL PRIMARY KEY,
  reason VARCHAR(64),
  cancelled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`);
};

export const down: Migration = async ({ context: sequelize }) => {
  await sequelize.query(`DROP TABLE IF EXISTS cancelled_orders;`);
};
