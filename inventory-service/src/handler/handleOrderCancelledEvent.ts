import { QueryTypes } from "sequelize";
import sequelize from "../config/db";
import OrderReservation from "../model/orderReservation.model";
import { EventType } from "@edoms/shared-events";
import { subscribeEvent } from "../rabbitmq/subscriber";
import { publishToOutbox } from "../rabbitmq/outbox";
import { processOnce } from "../utils/idempotency";
import { lockOrder, markOrderCancelled } from "../utils/orderCancellation";
import type { EventMeta } from "../rabbitmq/subscriber";
import logger from "../utils/logger";

interface OrderCancelledEvent {
  orderId: number;
  reason?: string;
}

const CONSUMER = "inventory.order-cancelled";

/**
 * Handles an order the saga timed out.
 *
 * Two jobs, in one transaction under the order's lock:
 * - remember the cancellation, so a late `order.created` is refused
 *   (see handleOrderReservationEvent)
 * - give back any stock still held for the order
 *
 * Only `pending` reservations are released, with the same claim-then-restore
 * pattern as a payment failure, so a duplicate cannot credit stock twice. A
 * `confirmed` reservation means the customer has already paid, which the
 * timeout should never have cancelled; that is logged for a human rather than
 * undone here.
 */
export async function handleOrderCancelledEvent(
  event: OrderCancelledEvent,
  meta?: EventMeta
): Promise<void> {
  const orderId = Number(event?.orderId);
  const correlationId = meta?.correlationId;
  const causationId = meta?.causationId;
  if (!Number.isInteger(orderId) || orderId <= 0) {
    logger.error(`order.cancelled with an invalid orderId: ${event?.orderId}`);
    return;
  }

  let released = 0;

  await processOnce(CONSUMER, EventType.ORDER_CANCELLED, meta, async (transaction) => {
    released = 0;

    await lockOrder(orderId, transaction);
    await markOrderCancelled(orderId, event.reason, transaction);

    const reservations = await OrderReservation.findAll({
      where: { orderId },
      transaction,
    });

    for (const reservation of reservations) {
      const { id, productId, reservedQuantity, status } = reservation;

      const claimed = await sequelize.query<{ id: number }>(
        `UPDATE "order_reservations"
            SET status = 'canceled', updated_at = NOW()
          WHERE id = :id
            AND status = 'pending'
      RETURNING id`,
        { replacements: { id }, type: QueryTypes.SELECT, transaction }
      );

      if (claimed.length === 0) {
        const message =
          `Order ${orderId} was cancelled but reservation ${id} is '${status}', ` +
          `not releasing stock`;
        if (status === "confirmed") logger.error(`${message}; it was paid for and needs a human`);
        else logger.warn(message);
        continue;
      }

      await sequelize.query(
        `UPDATE "Stocks"
            SET stock = stock + :quantity
          WHERE "productId" = :productId`,
        {
          replacements: { quantity: reservedQuantity, productId },
          type: QueryTypes.UPDATE,
          transaction,
        }
      );

      // product-service refreshes its cache from this. order-service ignores
      // it: the order is already cancelled, which is not an in-flight state.
      await publishToOutbox(
        EventType.RESERVATION_RELEASED,
        {
          orderId,
          productId,
          rolledBackQuantity: reservedQuantity,
          failedAt: new Date().toISOString(),
        },
        transaction,
        { correlationId, causationId }
      );

      released++;
    }
  });

  logger.info(
    `Order ${orderId} cancelled (${event.reason ?? "no reason"}); ` +
      `released ${released} reservation(s)`
  );
}

export async function startOrderCancelledEventService() {
  await subscribeEvent<OrderCancelledEvent>(
    EventType.ORDER_CANCELLED,
    async (payload, meta) => {
      logger.info(`Received ${EventType.ORDER_CANCELLED}`, {
        correlationId: meta.correlationId,
      });
      await handleOrderCancelledEvent(payload, meta);
    },
    { queue: "inventory-service.order-cancelled" }
  );

  logger.info("Inventory service started for order cancelled event");
}
