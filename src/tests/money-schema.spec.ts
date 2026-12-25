import { describe, it, expect } from "@jest/globals";
import request from "supertest";
import express, { Request, Response } from "express";
import { positiveDecimalSchema } from "../schemas/money.schema";
import { upDownBetSchema } from "../schemas/bets.schema";
import { submitPredictionSchema } from "../schemas/predictions.schema";
import { submitLegendsPredictionSchema } from "../schemas/rounds.schema";
import { createTournamentSchema } from "../schemas/tournament.schema";
import { validate } from "../middleware/validate.middleware";
import { errorHandler } from "../middleware/errorHandler.middleware";

const ADDRESS = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

const tournament = {
  name: "Weekly Showdown",
  description: "UP_DOWN tournament",
  mode: "UP_DOWN",
  entryFee: "10.00000000",
  prizePool: "500",
  maxParticipants: 10,
  startTime: "2026-12-20T10:00:00Z",
  endTime: "2026-12-21T10:00:00Z",
  rounds: 3,
};

describe("shared positive decimal schema", () => {
  const entryFee = positiveDecimalSchema("entryFee");

  it.each([0, -1, -0.5, "0", "0.00000000", "-10", "-0.00000001"])(
    "rejects non-positive entryFee %p",
    (value) => {
      expect(entryFee.safeParse(value).success).toBe(false);
    },
  );

  it.each([1, 0.5, 0.00000001, "10", "10.00000000", "0.00000001"])(
    "accepts positive decimal entryFee %p",
    (value) => {
      const result = entryFee.safeParse(value);
      expect(result.success).toBe(true);
      if (result.success) expect(result.data).toBe(value);
    },
  );

  it.each(["", "abc", "1e3", " 10", Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects malformed entryFee %p",
    (value) => {
      expect(entryFee.safeParse(value).success).toBe(false);
    },
  );

  it("rejects more than 8 decimal places", () => {
    expect(entryFee.safeParse("0.123456789").success).toBe(false);
    expect(entryFee.safeParse(0.123456789).success).toBe(false);
  });
});

describe("stake fields reject zero and negative amounts", () => {
  it.each([0, -5])("up/down bet amount %p", (amount) => {
    const result = upDownBetSchema.safeParse({ address: ADDRESS, side: "UP", amount });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0].path).toEqual(["amount"]);
  });

  it("accepts a positive decimal bet amount", () => {
    expect(
      upDownBetSchema.safeParse({ address: ADDRESS, side: "UP", amount: 0.5 }).success,
    ).toBe(true);
  });

  it.each([0, -2])("prediction amount %p", (amount) => {
    expect(
      submitPredictionSchema.safeParse({ roundId: "r1", side: "UP", amount }).success,
    ).toBe(false);
  });

  it.each([0, -2])("legends prediction amount %p", (amount) => {
    expect(
      submitLegendsPredictionSchema.safeParse({
        roundId: "3f0d4b1e-8a2c-4c39-9b7e-0c1d2e3f4a5b",
        priceRange: { min: 0.1, max: 0.2 },
        amount,
      }).success,
    ).toBe(false);
  });
});

describe("create tournament schema", () => {
  it("accepts a valid payload and keeps entryFee as sent", () => {
    const result = createTournamentSchema.safeParse(tournament);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.entryFee).toBe("10.00000000");
  });

  it.each([0, "0", -10, "-10"])("rejects entryFee %p", (entryFee) => {
    const result = createTournamentSchema.safeParse({ ...tournament, entryFee });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["entryFee"]);
    }
  });

  it.each([0, "0", -1])("rejects prizePool %p", (prizePool) => {
    const result = createTournamentSchema.safeParse({ ...tournament, prizePool });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["prizePool"]);
    }
  });
});

describe("validate middleware returns 400 for non-positive money", () => {
  function appWith(schema: Parameters<typeof validate>[0]) {
    const app = express();
    app.use(express.json());
    app.post("/test", validate(schema, "body"), (req: Request, res: Response) => {
      res.json(req.body);
    });
    app.use(errorHandler);
    return app;
  }

  it.each([0, -5])("stake amount %p is a 400", async (amount) => {
    const res = await request(appWith(upDownBetSchema))
      .post("/test")
      .send({ address: ADDRESS, side: "UP", amount });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
  });

  it.each([0, "0", -10])("entryFee %p is a 400", async (entryFee) => {
    const res = await request(appWith(createTournamentSchema))
      .post("/test")
      .send({ ...tournament, entryFee });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
  });

  it("positive entryFee passes through", async () => {
    const res = await request(appWith(createTournamentSchema))
      .post("/test")
      .send(tournament);
    expect(res.status).toBe(200);
    expect(res.body.entryFee).toBe("10.00000000");
  });
});
