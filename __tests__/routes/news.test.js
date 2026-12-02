/**
 * Tests for routes/news.js
 */

const request = require("supertest");
const express = require("express");

// routes/*.js now resolve the caller's *live* group membership before building
// a visibility filter, rather than trusting the `groups` claim baked into the
// token at login. That resolution is a database round trip through
// lib/utils/groupAccess, so it is stubbed here.
// Nothing hidden unless a test says so; see __tests__/setup/siteVisibilityMock.js.
jest.mock("../../lib/site-visibility", () =>
  require("../setup/siteVisibilityMock")(),
);
jest.mock("../../lib/utils/groupAccess", () => ({
  groupsICanRead: jest.fn().mockResolvedValue([{ _id: "g1" }]),
}));

jest.mock("../../models/NewsItem", () => ({ iCanSee: jest.fn() }));

jest.mock("../../routes/middleware", () => ({
  isAuthenticated: (req, res, next) => {
    req.user = { username: "testuser", groups: ["g1"] };
    next();
  },
  isAdmin: (req, res, next) => next(),
}));

const NewsItem = require("../../models/NewsItem");
const newsRouter = require("../../routes/news");
const { formatDateCalendar, NEWS_TIME_ZONE } = require("../../routes/news");

const app = express();
app.use(express.json());
app.use("/", newsRouter);

/** Stubs the sort().limit() chain that the route uses. */
const makeChain = (result) => {
  const limit = jest.fn(() =>
    result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
  );
  const sort = jest.fn(() => ({ limit }));
  return { sort, limit };
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("GET /news", () => {
  test("returns mapped news items", async () => {
    const createdAt = new Date();
    NewsItem.iCanSee.mockReturnValue(
      makeChain([
        {
          type: "project",
          owner: "alice",
          name: "My Project",
          body: "a description",
          createdAt,
          typeId: "abc123",
        },
      ]),
    );

    const response = await request(app).get("/news");

    expect(response.status).toBe(200);
    expect(response.body.news).toHaveLength(1);
    expect(response.body.news[0]).toEqual(
      expect.objectContaining({
        type: "project",
        user: "alice",
        name: "My Project",
        body: "a description",
        link: { name: "project", query: { id: "abc123" } },
      }),
    );
  });

  test("scopes the query to the requesting user", async () => {
    NewsItem.iCanSee.mockReturnValue(makeChain([]));

    await request(app).get("/news");

    // Second argument: the live group ids, resolved from the database rather
    // than read off the token's claim.
    // Third: the hidden-project ids (none here), so news about a project with
    // displayOnSite:false is filtered in the same query.
    expect(NewsItem.iCanSee).toHaveBeenCalledWith(
      expect.objectContaining({ username: "testuser" }),
      ["g1"],
      { projectIds: [], sampleIds: [], runIds: [] },
    );
  });

  test("sorts newest first and caps the result count", async () => {
    const chain = makeChain([]);
    NewsItem.iCanSee.mockReturnValue(chain);

    await request(app).get("/news");

    expect(chain.sort).toHaveBeenCalledWith("-createdAt");
    expect(chain.limit).toHaveBeenCalledWith(20);
  });

  test("returns an empty list when there is no news", async () => {
    NewsItem.iCanSee.mockReturnValue(makeChain([]));

    const response = await request(app).get("/news");

    expect(response.status).toBe(200);
    expect(response.body.news).toEqual([]);
  });

  test("answers 500 with a readable message when the query fails", async () => {
    // The previous handler sent `new Error(...)` as the body, which serialises
    // to {} and told the client nothing.
    NewsItem.iCanSee.mockReturnValue(makeChain(new Error("db down")));

    const response = await request(app).get("/news");

    expect(response.status).toBe(500);
    expect(response.body.error).toBe("could not get news");
    expect(response.body.detail).toBe("db down");
  });

  test("sends exactly one response", async () => {
    // A stray res.status(500) used to run after the async chain was started.
    NewsItem.iCanSee.mockReturnValue(makeChain([]));

    const response = await request(app).get("/news");

    expect(response.status).toBe(200);
  });
});

describe("formatDateCalendar", () => {
  // Every case pins `now`, so none depends on the clock or the host timezone.
  const label = (date, now) => formatDateCalendar(date, new Date(now));

  test("shows dates in Europe/London", () => {
    expect(NEWS_TIME_ZONE).toBe("Europe/London");
  });

  describe("the 1–2 December 2026 regression", () => {
    // Run AcPd_A_L24_1_r1: news item created 2026-12-01T18:29:50.927Z, homepage
    // viewed at about 2026-12-02T09:49:04Z. Only 15 hours apart, so the old
    // rolling-24-hour check called it "Today".
    test("labels the previous evening Yesterday", () => {
      expect(label("2026-12-01T18:29:50.927Z", "2026-12-02T09:49:04Z")).toBe(
        "Yesterday at 6:29 PM",
      );
    });

    test("defaults now to the system clock", () => {
      jest.useFakeTimers().setSystemTime(new Date("2026-12-02T09:49:04Z"));
      try {
        expect(formatDateCalendar("2026-12-01T18:29:50.927Z")).toBe(
          "Yesterday at 6:29 PM",
        );
      } finally {
        jest.useRealTimers();
      }
    });

    test("the route sends the calendar-day label", async () => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
      jest.setSystemTime(new Date("2026-12-02T09:49:04Z"));
      try {
        NewsItem.iCanSee.mockReturnValue(
          makeChain([
            {
              type: "run",
              owner: "testuser",
              name: "AcPd_A_L24_1_r1",
              body: "",
              createdAt: new Date("2026-12-01T18:29:50.927Z"),
              typeId: "6b0f121edd8a2d1f24736526",
            },
          ]),
        );
        const response = await request(app).get("/news");
        expect(response.status).toBe(200);
        expect(response.body.news[0].dateHuman).toBe("Yesterday at 6:29 PM");
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("same and previous calendar day", () => {
    test.each([
      ["2026-12-02T00:00:00.000Z", "Today at 12:00 AM"],
      ["2026-12-02T09:49:03.000Z", "Today at 9:49 AM"],
    ])("%s is Today", (date, expected) => {
      expect(label(date, "2026-12-02T09:49:04Z")).toBe(expected);
    });

    test("is still Today almost 24 hours later", () => {
      expect(label("2026-12-02T00:00:01Z", "2026-12-02T23:59:59Z")).toBe(
        "Today at 12:00 AM",
      );
    });

    test("is Yesterday when less than 24 hours old", () => {
      expect(label("2026-12-01T23:30:00Z", "2026-12-02T00:30:00Z")).toBe(
        "Yesterday at 11:30 PM",
      );
    });

    test("is Yesterday when more than 24 hours old", () => {
      expect(label("2026-12-01T08:00:00Z", "2026-12-02T22:00:00Z")).toBe(
        "Yesterday at 8:00 AM",
      );
    });
  });

  describe("midnight and timezone boundaries", () => {
    test("a millisecond before midnight is Yesterday", () => {
      expect(
        label("2026-12-01T23:59:59.999Z", "2026-12-02T00:00:00.000Z"),
      ).toBe("Yesterday at 11:59 PM");
    });

    test("two calendar days back is not Yesterday, even under 48 hours", () => {
      expect(label("2026-12-01T23:30:00Z", "2026-12-03T00:30:00Z")).toBe(
        "Last Tuesday at 11:30 PM",
      );
    });

    test("uses the London date, not the UTC date, in BST", () => {
      expect(label("2026-07-01T23:30:00Z", "2026-07-02T08:00:00Z")).toBe(
        "Today at 12:30 AM",
      );
      expect(label("2026-07-01T22:59:00Z", "2026-07-02T08:00:00Z")).toBe(
        "Yesterday at 11:59 PM",
      );
    });

    describe.each(["UTC", "America/Los_Angeles", "Asia/Tokyo"])(
      "on a host set to %s",
      (zone) => {
        const original = process.env.TZ;
        afterEach(() => {
          process.env.TZ = original;
        });

        test("gives the same London label and time", () => {
          process.env.TZ = zone;
          expect(
            label("2026-12-01T18:29:50.927Z", "2026-12-02T09:49:04Z"),
          ).toBe("Yesterday at 6:29 PM");
          expect(label("2026-07-01T23:30:00Z", "2026-07-02T08:00:00Z")).toBe(
            "Today at 12:30 AM",
          );
        });
      },
    );
  });

  describe("DST transitions", () => {
    // Clocks went forward at 01:00 UTC on 29 March 2026: a 23-hour day.
    test("spring forward: Yesterday at the next London midnight, 22.5 hours on", () => {
      expect(label("2026-03-29T00:30:00Z", "2026-03-29T22:45:00Z")).toBe(
        "Today at 12:30 AM",
      );
      expect(label("2026-03-29T00:30:00Z", "2026-03-29T23:00:00Z")).toBe(
        "Yesterday at 12:30 AM",
      );
      expect(label("2026-03-29T01:00:00Z", "2026-03-29T12:00:00Z")).toBe(
        "Today at 2:00 AM",
      );
    });

    // Clocks went back at 01:00 UTC on 25 October 2026: a 25-hour day.
    test("fall back: still Today over 24 hours later on the long day", () => {
      expect(label("2026-10-24T23:30:00Z", "2026-10-25T23:59:00Z")).toBe(
        "Today at 12:30 AM",
      );
      expect(label("2026-10-24T23:30:00Z", "2026-10-26T00:15:00Z")).toBe(
        "Yesterday at 12:30 AM",
      );
      expect(label("2026-10-25T00:30:00Z", "2026-10-25T12:00:00Z")).toBe(
        "Today at 1:30 AM",
      );
      expect(label("2026-10-25T01:30:00Z", "2026-10-25T12:00:00Z")).toBe(
        "Today at 1:30 AM",
      );
    });
  });

  describe("older dates", () => {
    const now = "2026-12-02T09:49:04Z"; // Wednesday

    test.each([
      ["2026-11-30T18:29:00Z", "Last Monday at 6:29 PM"],
      ["2026-11-26T18:29:00Z", "Last Thursday at 6:29 PM"],
      ["2026-11-25T18:29:00Z", "Nov 25, 2026 at 6:29 PM"],
      ["2025-06-15T08:05:00Z", "Jun 15, 2025 at 9:05 AM"],
    ])("%s → %s", (date, expected) => {
      expect(label(date, now)).toBe(expected);
    });
  });

  describe("odd input", () => {
    test("labels a date in the future as today", () => {
      // Clock skew between hosts previously floored to -1 and rendered these as
      // "Last <weekday>".
      expect(label("2026-12-02T09:49:34Z", "2026-12-02T09:49:04Z")).toBe(
        "Today at 9:49 AM",
      );
    });

    test.each([undefined, null, "not a date"])(
      "returns Unknown date for %s without throwing",
      (value) => {
        expect(label(value, "2026-12-02T09:49:04Z")).toBe("Unknown date");
      },
    );
  });
});
