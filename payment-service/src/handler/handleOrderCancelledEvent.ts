import { EventType } from "@edoms/shared-events";
import connectdb from "../config/db";
import { subscribeEvent } from "../rabbitmq/subscriber";
import Payment from "../model/payment.model";
import { lockOrder, markOrderCancelled } from "../utils/orderCancellation";
import logger from "../utils/logger";

interface OrderCancelledEvent {
  orderId: number;
  reason?: string;
}

/**
 * Records that the saga gave up on an order, so a late
 * `inventory.order.reserved` is not charged (see handleOrderReservedEvent).
 *
 * If the order was already charged, the cancellation came too late to stop
 * it: the customer has paid for an order they were told is cancelled. That is
 * not something to reverse automatically - it is logged as an error for a
 * human to refund, the same rule as the timeout never expiring a `paid` order.
 */
export async function handleOrderCancelledEvent(event: OrderCancelledEvent): Promise<void> {
  const orderId = Number(event?.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    logger.error(`order.cancelled with an invalid orderId: ${event?.orderId}`);
    return;
  }

  await connectdb.transaction(async (transaction) => {
    await lockOrder(orderId, transaction);
    await markOrderCancelled(orderId, event.reason, transaction);

    const charged = await Payment.findOne({
      where: { orderId: String(orderId), status: "success" },
      transaction,
    });
    if (charged) {
      logger.error(
        `Order ${orderId} was cancelled after payment ${charged.paymentId} succeeded; ` +
          `needs a human to refund`
      );
    }
  });

  logger.info(`Order ${orderId} recorded as cancelled (${event.reason ?? "no reason"})`);
}

export async function startOrderCancelledEventService() {
  await subscribeEvent<OrderCancelledEvent>(
    EventType.ORDER_CANCELLED,
    async (payload, meta) => {
      logger.info(`Received ${EventType.ORDER_CANCELLED}`, {
        correlationId: meta.correlationId,
      });
      await handleOrderCancelledEvent(payload);
    },
    { queue: "payment-service.order-cancelled" }
  );

  logger.info("Payment service started for order cancelled event");
}
