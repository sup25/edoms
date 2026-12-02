import { EventType } from "@edoms/shared-events";
import { handleOrderReservedEvent } from "../handler/handleOrderReservedEvent";
import { handleOrderCancelledEvent } from "../handler/handleOrderCancelledEvent";
import { processPaymentAndStoreDetailsService } from "../service";
import { publishToOutbox } from "../rabbitmq/outbox";
import { isOrderCancelled, lockOrder, markOrderCancelled } from "../utils/orderCancellation";
import Payment from "../model/payment.model";
import connectdb from "../config/db";
import logger from "../utils/logger";

jest.mock("../config/db", () => ({
  __esModule: true,
  default: { transaction: jest.fn() },
}));
jest.mock("../model/payment.model", () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));
jest.mock("../service", () => ({ processPaymentAndStoreDetailsService: jest.fn() }));
jest.mock("../rabbitmq/outbox", () => ({
  publishToOutbox: jest.fn().mockResolvedValue("evt-1"),
}));
jest.mock("../rabbitmq/subscriber", () => ({ subscribeEvent: jest.fn() }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../utils/orderCancellation", () => ({
  lockOrder: jest.fn().mockResolvedValue(undefined),
  isOrderCancelled: jest.fn().mockResolvedValue(false),
  markOrderCancelled: jest.fn().mockResolvedValue(undefined),
}));

const TX = { tx: "payment" } as any;
const mockedTransaction = connectdb.transaction as unknown as jest.Mock;
const mockedFindOne = Payment.findOne as unknown as jest.Mock;
const mockedCharge = processPaymentAndStoreDetailsService as jest.Mock;
const mockedPublish = publishToOutbox as jest.Mock;
const mockedIsCancelled = isOrderCancelled as jest.Mock;
const mockedLock = lockOrder as jest.Mock;
const mockedMark = markOrderCancelled as jest.Mock;

const RESERVED = {
  orderId: 55,
  userId: 3,
  items: [{ productId: 7, quantity: 2, price: 10 }],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedTransaction.mockImplementation(async (cb: any) => cb(TX));
  mockedIsCancelled.mockResolvedValue(false);
  mockedFindOne.mockResolvedValue(null);
  mockedCharge.mockResolvedValue({ status: "success" });
});

describe("handleOrderReservedEvent and cancellation", () => {
  it("charges a live order, under the order's lock, and publishes the result", async () => {
    await handleOrderReservedEvent(RESERVED, { correlationId: "c-1" });

    expect(mockedLock).toHaveBeenCalledWith(55, TX);
    expect(mockedLock.mock.invocationCallOrder[0]).toBeLessThan(
      mockedCharge.mock.invocationCallOrder[0]
    );
    expect(mockedCharge).toHaveBeenCalledTimes(1);
    expect(mockedPublish.mock.calls[0][0]).toBe(EventType.PAYMENT_SUCCEEDED);
  });

  it("does NOT charge an order that was cancelled while the event waited", async () => {
    mockedIsCancelled.mockResolvedValue(true);

    await handleOrderReservedEvent(RESERVED, { correlationId: "c-1" });

    expect(mockedCharge).not.toHaveBeenCalled();
    expect(mockedPublish).not.toHaveBeenCalled();
  });

  it("still refuses to charge an order that already has a payment", async () => {
    mockedFindOne.mockResolvedValue({ paymentId: "pi_1", status: "success" });

    await handleOrderReservedEvent(RESERVED, { correlationId: "c-1" });

    expect(mockedCharge).not.toHaveBeenCalled();
    expect(mockedPublish).not.toHaveBeenCalled();
  });
});

describe("handleOrderCancelledEvent", () => {
  it("records the cancellation under the order's lock", async () => {
    await handleOrderCancelledEvent({ orderId: 55, reason: "saga_timeout" });

    expect(mockedLock).toHaveBeenCalledWith(55, TX);
    expect(mockedMark).toHaveBeenCalledWith(55, "saga_timeout", TX);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("flags an order that was charged before the cancellation arrived", async () => {
    mockedFindOne.mockResolvedValue({ paymentId: "pi_1", status: "success" });

    await handleOrderCancelledEvent({ orderId: 55 });

    expect(mockedFindOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orderId: "55", status: "success" } })
    );
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("refund"));
  });
});
