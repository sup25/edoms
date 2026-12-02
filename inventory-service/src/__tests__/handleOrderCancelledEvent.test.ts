import { EventType } from "@edoms/shared-events";
import { handleOrderCancelledEvent } from "../handler/handleOrderCancelledEvent";
import { publishToOutbox } from "../rabbitmq/outbox";
import { processOnce } from "../utils/idempotency";
import { lockOrder, markOrderCancelled } from "../utils/orderCancellation";
import OrderReservation from "../model/orderReservation.model";
import sequelize from "../config/db";
import logger from "../utils/logger";

jest.mock("../config/db", () => ({
  __esModule: true,
  default: { query: jest.fn(), transaction: jest.fn() },
}));
jest.mock("../model/orderReservation.model", () => ({
  __esModule: true,
  default: { findAll: jest.fn() },
}));
jest.mock("../model/processedEvent.model", () => ({
  __esModule: true,
  default: { create: jest.fn() },
}));
jest.mock("../model/outbox.model", () => ({
  __esModule: true,
  default: { create: jest.fn() },
}));
jest.mock("../rabbitmq/outbox", () => ({
  publishToOutbox: jest.fn().mockResolvedValue("evt-1"),
}));
jest.mock("../rabbitmq/subscriber", () => ({ subscribeEvent: jest.fn() }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../utils/idempotency", () => ({ processOnce: jest.fn() }));
jest.mock("../utils/orderCancellation", () => ({
  lockOrder: jest.fn().mockResolvedValue(undefined),
  markOrderCancelled: jest.fn().mockResolvedValue(undefined),
}));

const mockedPublish = publishToOutbox as jest.Mock;
const mockedProcessOnce = processOnce as jest.Mock;
const mockedQuery = sequelize.query as jest.Mock;
const mockedFindAll = OrderReservation.findAll as unknown as jest.Mock;
const mockedLock = lockOrder as jest.Mock;
const mockedMark = markOrderCancelled as jest.Mock;

const TX = { tx: "cancel" } as any;
const META = { messageId: "msg-9", correlationId: "corr-9", causationId: "cause-9", attempt: 1, queue: "q" };

beforeEach(() => {
  jest.clearAllMocks();
  mockedProcessOnce.mockImplementation(async (_c, _e, _m, work) => {
    await work(TX);
    return true;
  });
});

describe("handleOrderCancelledEvent", () => {
  it("records the cancellation under the order's lock before anything else", async () => {
    mockedFindAll.mockResolvedValue([]);

    await handleOrderCancelledEvent({ orderId: 55, reason: "saga_timeout" }, META);

    expect(mockedLock).toHaveBeenCalledWith(55, TX);
    expect(mockedMark).toHaveBeenCalledWith(55, "saga_timeout", TX);
    expect(mockedLock.mock.invocationCallOrder[0]).toBeLessThan(
      mockedMark.mock.invocationCallOrder[0]
    );
    // Nothing was reserved yet, so nothing to give back.
    expect(mockedPublish).not.toHaveBeenCalled();
  });

  it("gives back stock held by a pending reservation", async () => {
    mockedFindAll.mockResolvedValue([
      { id: 1, productId: 7, reservedQuantity: 2, status: "pending" },
    ]);
    // the status claim matches, then the stock restore runs
    mockedQuery.mockResolvedValueOnce([{ id: 1 }]).mockResolvedValueOnce([]);

    await handleOrderCancelledEvent({ orderId: 55 }, META);

    expect(mockedQuery.mock.calls[1][0]).toMatch(/stock = stock \+ :quantity/);
    expect(mockedQuery.mock.calls[1][1].replacements).toEqual({ quantity: 2, productId: 7 });

    const released = mockedPublish.mock.calls.filter(
      (c) => c[0] === EventType.RESERVATION_RELEASED
    );
    expect(released).toHaveLength(1);
    expect(released[0][1]).toMatchObject({ orderId: 55, productId: 7, rolledBackQuantity: 2 });
    // Same transaction as the restore: the outbox guarantee.
    expect(released[0][2]).toBe(TX);
    expect(released[0][3]).toEqual({ correlationId: "corr-9", causationId: "cause-9" });
  });

  it("does not release a reservation that was already paid for, and flags it", async () => {
    mockedFindAll.mockResolvedValue([
      { id: 1, productId: 7, reservedQuantity: 2, status: "confirmed" },
    ]);
    mockedQuery.mockResolvedValueOnce([]); // the 'pending' claim matches nothing

    await handleOrderCancelledEvent({ orderId: 55 }, META);

    expect(mockedQuery).toHaveBeenCalledTimes(1); // no stock restore
    expect(mockedPublish).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("needs a human"));
  });

  it("ignores an event without a valid orderId", async () => {
    await handleOrderCancelledEvent({ orderId: 0 } as any, META);
    expect(mockedProcessOnce).not.toHaveBeenCalled();
  });
});
