const { isAuthenticated } = require("./middleware");
const express = require("express");
let router = express.Router();
const NewsItem = require("../models/NewsItem");
const { handleError } = require("./_utils");
const { websiteScope } = require("../lib/site-visibility");

// News dates are labelled in the lab's timezone, Europe/London, whatever
// timezone this host runs in. "Today" and "Yesterday" are calendar days there,
// not rolling 24-hour windows: 6:29 PM on 1 December is "Yesterday" at 9:49 AM
// on 2 December, although only 15 hours have passed. The time of day uses the
// same zone. komondor-web's utils/newsDate.js applies the same rules.
const NEWS_TIME_ZONE = "Europe/London";
const DAY_MS = 24 * 60 * 60 * 1000;

const ymdFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: NEWS_TIME_ZONE,
  year: "numeric",
  month: "numeric",
  day: "numeric",
});

// The London calendar date as whole days since 1970-01-01. Built from the
// date's fields, not elapsed milliseconds, so 23- and 25-hour DST days still
// count as one day.
function calendarDayNumber(date) {
  const parts = {};
  for (const { type, value } of ymdFormatter.formatToParts(date)) {
    parts[type] = Number(value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day) / DAY_MS;
}

// Native replacement for moment().calendar(): "Today at 6:29 PM",
// "Yesterday at …", "Last Monday at …" (2–6 days), then "Dec 1, 2026 at …".
function formatDateCalendar(date, now = new Date()) {
  const dateObj = new Date(date);

  if (date == null || Number.isNaN(dateObj.getTime())) {
    return "Unknown date";
  }

  // Clamped at 0: clock skew can put a new item on tomorrow's date.
  const daysAgo = Math.max(
    0,
    calendarDayNumber(now) - calendarDayNumber(dateObj),
  );

  // ICU puts a narrow no-break space before AM/PM in newer versions and a
  // plain space in older ones; settle on the plain space.
  const timeStr = dateObj
    .toLocaleTimeString("en-US", {
      timeZone: NEWS_TIME_ZONE,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
    .replace(/\u202f/g, " ");

  if (daysAgo === 0) {
    return `Today at ${timeStr}`;
  } else if (daysAgo === 1) {
    return `Yesterday at ${timeStr}`;
  } else if (daysAgo < 7) {
    const dayName = dateObj.toLocaleDateString("en-US", {
      timeZone: NEWS_TIME_ZONE,
      weekday: "long",
    });
    return `Last ${dayName} at ${timeStr}`;
  } else {
    return (
      dateObj.toLocaleDateString("en-US", {
        timeZone: NEWS_TIME_ZONE,
        month: "short",
        day: "numeric",
        year: "numeric",
      }) + ` at ${timeStr}`
    );
  }
}

router
  .route("/news")
  .all(isAuthenticated)
  .get(async (req, res) => {
    try {
      // Live group ids, not the token's claim — see routes/projects.js. News
      // about a hidden project, or its samples and runs, is left out.
      const { groupIds, hidden } = await websiteScope(req.user);
      const newsItems = await NewsItem.iCanSee(req.user, groupIds, hidden)
        .sort("-createdAt")
        .limit(20);

      const news = newsItems.map((ni) => ({
        type: ni.type,
        user: ni.owner,
        name: ni.name,
        body: ni.body,
        date: ni.createdAt,
        dateHuman: formatDateCalendar(ni.createdAt),
        link: { name: ni.type, query: { id: ni.typeId } },
      }));

      res.status(200).send({ news });
    } catch (err) {
      handleError(res, err, 500, "could not get news");
    }
  });

module.exports = router;
module.exports.formatDateCalendar = formatDateCalendar;
module.exports.NEWS_TIME_ZONE = NEWS_TIME_ZONE;
