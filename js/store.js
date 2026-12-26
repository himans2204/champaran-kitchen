(function (global) {
  "use strict";

  /* ========================================================================
     Champaran Kitchen — Shared Data Model & Scheduling Engine
     ------------------------------------------------------------------------
     Single source of truth used by both index.html (customer website) and
     owner.html (owner management dashboard prototype).

     NOTE: This project currently has no backend or database. Changes saved
     by the owner dashboard are stored in THIS browser's localStorage only
     and are NOT synced across devices or protected by authentication.
     ======================================================================== */

  const STORAGE_KEY = "champaran_kitchen_state_v1";
  const TIMEZONE = "Asia/Kolkata";
  const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

  function createDefaultState() {
    return {
      meta: {
        timezone: TIMEZONE,
        updatedAt: null,
        source: "default",
      },
      thalis: [
        {
          id: "veg-thali",
          category: "veg",
          name: "Veg Thali",
          description: "",
          hasSeparateServiceContents: true,
          contentsByService: {
            lunch: [],
            dinner: [],
          },
          price: null,
          imageSrc: null,
          imagePlaceholderPath: "images/thali-veg.jpg",
          availability: {
            lunch: "available",
            dinner: "available",
          },
        },
        {
          id: "egg-thali",
          category: "egg",
          name: "Egg Thali",
          description: "",
          hasSeparateServiceContents: false,
          sharedContents: [],
          price: null,
          imageSrc: null,
          imagePlaceholderPath: "images/thali-egg.jpg",
          availability: {
            lunch: "available",
            dinner: "available",
          },
        },
        {
          id: "chicken-thali",
          category: "chicken",
          name: "Chicken Thali",
          description: "",
          hasSeparateServiceContents: false,
          sharedContents: [],
          price: null,
          imageSrc: null,
          imagePlaceholderPath: "images/thali-chicken.jpg",
          availability: {
            lunch: "available",
            dinner: "available",
          },
        },
        {
          id: "mutton-thali",
          category: "mutton",
          name: "Mutton Thali",
          description: "",
          hasSeparateServiceContents: false,
          sharedContents: [],
          price: null,
          imageSrc: null,
          imagePlaceholderPath: "images/thali-mutton.jpg",
          availability: {
            lunch: "available",
            dinner: "available",
          },
        },
      ],
      schedule: {
        lunch: {
          id: "lunch",
          label: "Lunch",
          enabled: false,
          manualStatus: "auto", // "auto" | "closed"
          openTime: "",
          closeTime: "",
        },
        dinner: {
          id: "dinner",
          label: "Dinner",
          enabled: false,
          manualStatus: "auto", // "auto" | "closed"
          openTime: "",
          closeTime: "",
        },
      },
    };
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function sanitizeText(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function sanitizeItems(list) {
    if (!Array.isArray(list)) return [];
    return list
      .map(function (item) {
        return sanitizeText(item);
      })
      .filter(Boolean);
  }

  function normalizeState(raw) {
    const base = createDefaultState();
    if (!raw || typeof raw !== "object") return base;

    if (raw.meta && typeof raw.meta === "object") {
      base.meta.timezone = TIMEZONE;
      base.meta.updatedAt =
        typeof raw.meta.updatedAt === "string" ? raw.meta.updatedAt : null;
      base.meta.source =
        typeof raw.meta.source === "string" ? raw.meta.source : "localStorage";
    }

    if (Array.isArray(raw.thalis)) {
      base.thalis = base.thalis.map(function (def) {
        const incoming = raw.thalis.find(function (t) {
          return t && t.id === def.id;
        });
        if (!incoming) return def;

        const priceNum =
          incoming.price === null || incoming.price === "" || incoming.price === undefined
            ? null
            : Number(incoming.price);
        const validPrice =
          priceNum !== null && Number.isFinite(priceNum) && priceNum >= 0
            ? Math.round(priceNum * 100) / 100
            : null;

        let availability = { lunch: "available", dinner: "available" };
        if (
          incoming.availability &&
          typeof incoming.availability === "object"
        ) {
          availability = {
            lunch:
              incoming.availability.lunch === "sold_out"
                ? "sold_out"
                : "available",
            dinner:
              incoming.availability.dinner === "sold_out"
                ? "sold_out"
                : "available",
          };
        } else if (incoming.availability === "sold_out") {
          // Graceful migration from legacy single availability field
          availability = { lunch: "sold_out", dinner: "sold_out" };
        }

        const normalized = {
          id: def.id,
          category: def.category,
          name: sanitizeText(incoming.name) || def.name,
          description: sanitizeText(incoming.description),
          hasSeparateServiceContents: def.hasSeparateServiceContents,
          price: validPrice,
          imageSrc:
            typeof incoming.imageSrc === "string" && incoming.imageSrc.trim()
              ? incoming.imageSrc.trim()
              : null,
          imagePlaceholderPath: def.imagePlaceholderPath,
          availability: availability,
        };

        if (def.hasSeparateServiceContents) {
          const cbs =
            incoming.contentsByService &&
            typeof incoming.contentsByService === "object"
              ? incoming.contentsByService
              : {};
          normalized.contentsByService = {
            lunch: sanitizeItems(cbs.lunch),
            dinner: sanitizeItems(cbs.dinner),
          };
        } else {
          normalized.sharedContents = sanitizeItems(incoming.sharedContents);
        }

        return normalized;
      });
    }

    if (raw.schedule && typeof raw.schedule === "object") {
      ["lunch", "dinner"].forEach(function (serviceId) {
        const inc = raw.schedule[serviceId];
        if (!inc || typeof inc !== "object") return;
        const manual = inc.manualStatus === "closed" ? "closed" : "auto";

        base.schedule[serviceId] = {
          id: serviceId,
          label: serviceId === "lunch" ? "Lunch" : "Dinner",
          enabled: Boolean(inc.enabled),
          manualStatus: manual,
          openTime: typeof inc.openTime === "string" ? inc.openTime.trim() : "",
          closeTime:
            typeof inc.closeTime === "string" ? inc.closeTime.trim() : "",
        };
      });
    }

    return base;
  }

  function loadState() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return createDefaultState();
      return normalizeState(JSON.parse(raw));
    } catch (_err) {
      return createDefaultState();
    }
  }

  function saveState(nextState) {
    const normalized = normalizeState(nextState);
    normalized.meta.updatedAt = new Date().toISOString();
    normalized.meta.source = "localStorage";
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
      return { ok: true, state: normalized };
    } catch (err) {
      return {
        ok: false,
        error:
          "Could not save changes in browser storage (it may be full or restricted). " +
          (err && err.message ? err.message : ""),
      };
    }
  }

  function resetState() {
    try {
      global.localStorage.removeItem(STORAGE_KEY);
    } catch (_err) {
      // Ignore storage errors on clear
    }
    return createDefaultState();
  }

  /* ------------------------------------------------------------------------
     Time & Schedule Utilities (strictly Asia/Kolkata)
     ------------------------------------------------------------------------ */
  function isValidTime(str) {
    return typeof str === "string" && TIME_RE.test(str.trim());
  }

  function toMinutes(timeStr) {
    if (!isValidTime(timeStr)) return null;
    const parts = timeStr.trim().split(":");
    return Number(parts[0]) * 60 + Number(parts[1]);
  }

  function formatTime12h(timeStr) {
    if (!isValidTime(timeStr)) return "";
    const parts = timeStr.trim().split(":");
    let hour = Number(parts[0]);
    const min = parts[1];
    const suffix = hour >= 12 ? "PM" : "AM";
    hour = hour % 12;
    if (hour === 0) hour = 12;
    return hour + ":" + min + " " + suffix;
  }

  function formatPriceINR(price) {
    if (price === null || price === undefined || !Number.isFinite(Number(price))) {
      return null;
    }
    const num = Number(price);
    const hasFraction = Math.abs(num - Math.round(num)) > 0.001;
    try {
      return new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: "INR",
        minimumFractionDigits: hasFraction ? 2 : 0,
        maximumFractionDigits: hasFraction ? 2 : 0,
      }).format(num);
    } catch (_err) {
      return "₹" + (hasFraction ? num.toFixed(2) : String(Math.round(num)));
    }
  }

  function getNowInKolkata(dateInput) {
    const date = dateInput instanceof Date ? dateInput : new Date();
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = formatter.formatToParts(date);
    const map = {};
    parts.forEach(function (part) {
      if (part.type !== "literal") map[part.type] = part.value;
    });

    let hour = Number(map.hour);
    if (hour === 24) hour = 0;
    const minute = Number(map.minute);
    const second = Number(map.second);
    const hh = String(hour).padStart(2, "0");
    const mm = String(minute).padStart(2, "0");
    const ss = String(second).padStart(2, "0");

    return {
      date: map.year + "-" + map.month + "-" + map.day,
      hour: hour,
      minute: minute,
      second: second,
      timeHHMM: hh + ":" + mm,
      timeHHMMSS: hh + ":" + mm + ":" + ss,
      minutesOfDay: hour * 60 + minute,
      secondsOfDay: hour * 3600 + minute * 60 + second,
      displayTime: formatTime12h(hh + ":" + mm),
    };
  }

  function validateMenu(thalis) {
    const errors = [];
    if (!Array.isArray(thalis) || thalis.length !== 4) {
      errors.push("Exactly four thali categories must be present.");
      return { valid: false, errors: errors };
    }

    thalis.forEach(function (thali) {
      if (!sanitizeText(thali.name)) {
        errors.push("Thali name cannot be empty (" + thali.id + ").");
      }
      if (
        thali.price !== null &&
        thali.price !== "" &&
        thali.price !== undefined
      ) {
        const num = Number(thali.price);
        if (!Number.isFinite(num) || num < 0) {
          errors.push(
            (thali.name || thali.id) + ": price must be a valid non-negative number."
          );
        }
      }
    });

    return { valid: errors.length === 0, errors: errors };
  }

  function validateSchedule(schedule) {
    const errors = [];
    const lunch = schedule && schedule.lunch;
    const dinner = schedule && schedule.dinner;

    if (!lunch || !dinner) {
      return { valid: false, errors: ["Schedule configuration is missing."] };
    }

    function checkService(svc) {
      if (!svc.enabled) return null;
      if (!isValidTime(svc.openTime) || !isValidTime(svc.closeTime)) {
        errors.push(
          svc.label + " is enabled, so both opening and closing times are required."
        );
        return null;
      }
      const openMin = toMinutes(svc.openTime);
      const closeMin = toMinutes(svc.closeTime);
      if (closeMin <= openMin) {
        errors.push(
          svc.label + " closing time must be after its opening time."
        );
        return null;
      }
      return { openMin: openMin, closeMin: closeMin };
    }

    const lunchRange = checkService(lunch);
    const dinnerRange = checkService(dinner);

    // Half-open interval overlap check: [open, close)
    // Adjacent boundary (e.g. 11:00–15:00 and 15:00–22:00) is permitted.
    if (lunchRange && dinnerRange) {
      const overlaps =
        lunchRange.openMin < dinnerRange.closeMin &&
        dinnerRange.openMin < lunchRange.closeMin;
      if (overlaps) {
        errors.push(
          "Lunch (" +
            lunch.openTime +
            "–" +
            lunch.closeTime +
            ") and Dinner (" +
            dinner.openTime +
            "–" +
            dinner.closeTime +
            ") ordering windows overlap. Please adjust the timings so they do not overlap."
        );
      }
    }

    return { valid: errors.length === 0, errors: errors };
  }

  function evaluateService(svc, nowInfo) {
    if (!svc || !svc.enabled) {
      return { isOpen: false, reason: "disabled" };
    }
    if (svc.manualStatus === "closed") {
      return { isOpen: false, reason: "manually_closed" };
    }
    if (!isValidTime(svc.openTime) || !isValidTime(svc.closeTime)) {
      return { isOpen: false, reason: "not_configured" };
    }
    const openMin = toMinutes(svc.openTime);
    const closeMin = toMinutes(svc.closeTime);
    if (closeMin <= openMin) {
      return { isOpen: false, reason: "invalid_window" };
    }
    const nowSec = nowInfo.secondsOfDay;
    const openSec = openMin * 60;
    const closeSec = closeMin * 60;
    if (nowSec >= openSec && nowSec < closeSec) {
      return {
        isOpen: true,
        reason: "in_window",
        openTime: svc.openTime,
        closeTime: svc.closeTime,
      };
    }
    return {
      isOpen: false,
      reason: "outside_window",
      openTime: svc.openTime,
      closeTime: svc.closeTime,
    };
  }

  /**
   * Computes current active service strictly using Asia/Kolkata time.
   * Half-open boundary rule: open at openTime:00, closed at closeTime:00.
   * If both windows overlap (e.g., corrupted data), refuses to open either.
   */
  function getServiceStatus(schedule, dateInput) {
    const nowInfo = getNowInKolkata(dateInput);
    const validation = validateSchedule(schedule);

    const lunchEval = evaluateService(schedule.lunch, nowInfo);
    const dinnerEval = evaluateService(schedule.dinner, nowInfo);

    // Guard against conflicting/overlapping schedules in stored data
    if (
      schedule.lunch &&
      schedule.dinner &&
      schedule.lunch.enabled &&
      schedule.dinner.enabled &&
      !validation.valid
    ) {
      return {
        activeService: null,
        isOpen: false,
        reason: "schedule_conflict",
        timezone: TIMEZONE,
        now: nowInfo,
        lunch: lunchEval,
        dinner: dinnerEval,
        validationErrors: validation.errors,
        nextWindow: null,
      };
    }

    if (lunchEval.isOpen && !dinnerEval.isOpen) {
      return {
        activeService: "lunch",
        activeLabel: "Lunch",
        isOpen: true,
        reason: lunchEval.reason,
        openTime: lunchEval.openTime,
        closeTime: lunchEval.closeTime,
        timezone: TIMEZONE,
        now: nowInfo,
        lunch: lunchEval,
        dinner: dinnerEval,
        validationErrors: [],
        nextWindow: null,
      };
    }

    if (dinnerEval.isOpen && !lunchEval.isOpen) {
      return {
        activeService: "dinner",
        activeLabel: "Dinner",
        isOpen: true,
        reason: dinnerEval.reason,
        openTime: dinnerEval.openTime,
        closeTime: dinnerEval.closeTime,
        timezone: TIMEZONE,
        now: nowInfo,
        lunch: lunchEval,
        dinner: dinnerEval,
        validationErrors: [],
        nextWindow: null,
      };
    }

    // Determine next upcoming configured window later today (informational only; no advance booking)
    const upcoming = [];
    ["lunch", "dinner"].forEach(function (serviceId) {
      const svc = schedule[serviceId];
      if (
        svc &&
        svc.enabled &&
        svc.manualStatus !== "closed" &&
        isValidTime(svc.openTime) &&
        isValidTime(svc.closeTime)
      ) {
        const openMin = toMinutes(svc.openTime);
        const closeMin = toMinutes(svc.closeTime);
        if (closeMin > openMin && nowInfo.secondsOfDay < openMin * 60) {
          upcoming.push({
            serviceId: serviceId,
            label: svc.label,
            openTime: svc.openTime,
            closeTime: svc.closeTime,
            openMin: openMin,
          });
        }
      }
    });
    upcoming.sort(function (a, b) {
      return a.openMin - b.openMin;
    });

    const anyConfigured =
      (schedule.lunch && schedule.lunch.enabled && isValidTime(schedule.lunch.openTime) && isValidTime(schedule.lunch.closeTime)) ||
      (schedule.dinner && schedule.dinner.enabled && isValidTime(schedule.dinner.openTime) && isValidTime(schedule.dinner.closeTime));

    let closedReason = "outside_window";
    const lunchWindowPaused =
      schedule.lunch &&
      schedule.lunch.enabled &&
      schedule.lunch.manualStatus === "closed" &&
      isValidTime(schedule.lunch.openTime) &&
      isValidTime(schedule.lunch.closeTime) &&
      nowInfo.secondsOfDay >= toMinutes(schedule.lunch.openTime) * 60 &&
      nowInfo.secondsOfDay < toMinutes(schedule.lunch.closeTime) * 60;
    const dinnerWindowPaused =
      schedule.dinner &&
      schedule.dinner.enabled &&
      schedule.dinner.manualStatus === "closed" &&
      isValidTime(schedule.dinner.openTime) &&
      isValidTime(schedule.dinner.closeTime) &&
      nowInfo.secondsOfDay >= toMinutes(schedule.dinner.openTime) * 60 &&
      nowInfo.secondsOfDay < toMinutes(schedule.dinner.closeTime) * 60;

    if (!anyConfigured) {
      closedReason = "not_configured";
    } else if (lunchWindowPaused || dinnerWindowPaused) {
      closedReason = "manually_closed";
    }

    return {
      activeService: null,
      activeLabel: null,
      isOpen: false,
      reason: closedReason,
      timezone: TIMEZONE,
      now: nowInfo,
      lunch: lunchEval,
      dinner: dinnerEval,
      validationErrors: validation.errors,
      nextWindow: upcoming.length > 0 ? upcoming[0] : null,
    };
  }

  /**
   * Returns availability for the given active service ("lunch" | "dinner").
   * Returns null when no service is currently active.
   */
  function getThaliAvailability(thali, activeService) {
    if (activeService !== "lunch" && activeService !== "dinner") {
      return null;
    }
    const avail = thali && thali.availability;
    if (avail && typeof avail === "object") {
      return avail[activeService] === "sold_out" ? "sold_out" : "available";
    }
    return avail === "sold_out" ? "sold_out" : "available";
  }

  /**
   * Returns the contents array to display for a thali under the current service.
   * - Veg Thali: lunch contents during lunch, dinner contents during dinner,
   *   and empty array with `mode: "service_specific_closed"` when closed.
   * - Egg / Chicken / Mutton: always shared contents.
   */
  function getThaliDisplayContents(thali, activeService) {
    if (thali.hasSeparateServiceContents) {
      const cbs = thali.contentsByService || { lunch: [], dinner: [] };
      if (activeService === "lunch") {
        return { mode: "lunch", items: sanitizeItems(cbs.lunch) };
      }
      if (activeService === "dinner") {
        return { mode: "dinner", items: sanitizeItems(cbs.dinner) };
      }
      return { mode: "service_specific_closed", items: [] };
    }
    return { mode: "shared", items: sanitizeItems(thali.sharedContents) };
  }

  global.ChamparanStore = {
    STORAGE_KEY: STORAGE_KEY,
    TIMEZONE: TIMEZONE,
    createDefaultState: createDefaultState,
    clone: clone,
    loadState: loadState,
    saveState: saveState,
    resetState: resetState,
    normalizeState: normalizeState,
    validateMenu: validateMenu,
    validateSchedule: validateSchedule,
    getNowInKolkata: getNowInKolkata,
    getServiceStatus: getServiceStatus,
    getThaliAvailability: getThaliAvailability,
    getThaliDisplayContents: getThaliDisplayContents,
    formatTime12h: formatTime12h,
    formatPriceINR: formatPriceINR,
    isValidTime: isValidTime,
    toMinutes: toMinutes,
  };
})(window);
